// Read-only gate for model-written SQL.
//
// D1 has no read-only connection, so two independent layers stand between the
// agent and the database:
//   1. lexical: one statement, starts with SELECT/WITH, no write/DDL/pragma
//      keywords, no internal tables (sqlite_*, _cf_*, d1_*);
//   2. bytecode: SQLite's own EXPLAIN of the statement must contain no opcode
//      that can modify a real table or the schema (OpenWrite, write Transaction,
//      CreateBtree, ...). This catches anything the lexer misjudges, because it
//      is SQLite itself saying what the statement would do.

export class SqlRejected extends Error {}

type Tok = { kind: "word" | "ident" | "string" | "num" | "punct"; text: string };

function tokenize(sql: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && sql[i + 1] === "-") { while (i < n && sql[i] !== "\n") i++; continue; }
    if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) throw new SqlRejected("unterminated /* comment");
      i = end + 2; continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < n) { if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } break; } j++; }
      if (j >= n) throw new SqlRejected("unterminated string literal");
      toks.push({ kind: "string", text: sql.slice(i, j + 1) }); i = j + 1; continue;
    }
    if (c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      const j = sql.indexOf(close, i + 1);
      if (j < 0) throw new SqlRejected("unterminated quoted identifier");
      toks.push({ kind: "ident", text: sql.slice(i + 1, j) }); i = j + 1; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      toks.push({ kind: "word", text: sql.slice(i, j) }); i = j; continue;
    }
    if (/[0-9.]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9.eExX_a-fA-F]/.test(sql[j])) j++;
      toks.push({ kind: "num", text: sql.slice(i, j) }); i = j; continue;
    }
    toks.push({ kind: "punct", text: c }); i++;
  }
  return toks;
}

const FORBIDDEN = new Set([
  "INSERT", "UPDATE", "DELETE", "UPSERT", "CREATE", "DROP", "ALTER", "ATTACH", "DETACH",
  "PRAGMA", "VACUUM", "REINDEX", "ANALYZE", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT",
  "RELEASE", "TRIGGER", "LOAD_EXTENSION", "RETURNING",
]);
const INTERNAL = /^(sqlite_|_cf_|d1_)/i;

/** Lexical check; returns the statement with any trailing semicolon removed. */
export function checkReadOnlySql(sql: string): string {
  if (sql.length > 8000) throw new SqlRejected("query too long (max 8000 chars)");
  const toks = tokenize(sql);
  if (toks.length === 0) throw new SqlRejected("empty query");
  // Only a single trailing ';' is allowed.
  const semis = toks.map((t, i) => (t.kind === "punct" && t.text === ";" ? i : -1)).filter((i) => i >= 0);
  if (semis.length > 1 || (semis.length === 1 && semis[0] !== toks.length - 1))
    throw new SqlRejected("only a single SELECT statement is allowed");
  const first = toks[0].text.toUpperCase();
  if (toks[0].kind !== "word" || (first !== "SELECT" && first !== "WITH"))
    throw new SqlRejected("query must start with SELECT or WITH");
  toks.forEach((t, i) => {
    if (t.kind === "word") {
      const up = t.text.toUpperCase();
      // REPLACE is also a string function: only REPLACE( is allowed.
      if (up === "REPLACE" && toks[i + 1]?.text !== "(") throw new SqlRejected("REPLACE statements are not allowed");
      if (FORBIDDEN.has(up)) throw new SqlRejected(`${up} is not allowed (read-only access)`);
    }
    if ((t.kind === "word" || t.kind === "ident") && INTERNAL.test(t.text))
      throw new SqlRejected(`internal table ${t.text} is not accessible`);
  });
  return sql.trim().replace(/;\s*$/, "");
}

// Opcodes that touch persistent b-trees or the schema. Ephemeral tables used for
// ORDER BY / DISTINCT / CTEs open with OpenEphemeral/SorterOpen and are fine.
const WRITE_OPCODES = new Set([
  "OpenWrite", "CreateBtree", "Destroy", "Clear", "ParseSchema", "DropTable", "DropIndex",
  "DropTrigger", "Vacuum", "VUpdate", "VBegin", "VDestroy", "VCreate", "IncrVacuum",
  "JournalMode", "Expire", "SetCookie",
]);

type ExplainRow = { opcode: string; p2: number };

/**
 * Bytecode check. `explain` runs `EXPLAIN <sql>` and returns the rows. If the
 * database refuses EXPLAIN entirely we stay with the lexical gate (logged).
 */
export async function checkBytecode(sql: string, explain: (q: string) => Promise<ExplainRow[]>) {
  let rows: ExplainRow[];
  try {
    rows = await explain(`EXPLAIN ${sql}`);
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (/not authorized|EXPLAIN/i.test(msg) && !/syntax|no such/i.test(msg)) {
      console.warn("[sqlguard] EXPLAIN unavailable, lexical gate only:", msg);
      return;
    }
    throw new SqlRejected(cleanSqlError(msg));
  }
  for (const r of rows) {
    if (WRITE_OPCODES.has(r.opcode)) throw new SqlRejected(`statement would modify the database (${r.opcode})`);
    if (r.opcode === "Transaction" && Number(r.p2) !== 0) throw new SqlRejected("statement opens a write transaction");
  }
}

export function cleanSqlError(msg: string) {
  const m = msg.replace(/^D1_ERROR:\s*/, "").replace(/: SQLITE_\w+$/, "").slice(0, 400);
  if (/too many terms in compound SELECT/i.test(m))
    return `${m} (D1 allows at most 5 UNION terms — unpivot with json_each(json_object('label', col, ...)) instead)`;
  return m;
}
