import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { checkBytecode, checkReadOnlySql, cleanSqlError, SqlRejected } from "../sqlguard";
import type { Cell } from "../artifact";

export type Env = {
  DB: D1Database;
  CHAT_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> }; // wrangler ratelimits binding
  [k: string]: unknown;
};

export async function env(): Promise<Env> {
  const { env } = await getCloudflareContext({ async: true });
  return env as unknown as Env;
}

/** Secret lookup: Worker env first (wrangler secrets / .dev.vars), then process.env. */
export async function secret(name: string): Promise<string | undefined> {
  const e = await env();
  const v = (e[name] as string | undefined) ?? process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

export type QueryResult = { columns: string[]; rows: Cell[][]; truncated: boolean };

// Read cache, per Worker isolate. D1's free tier allows 5M rows read a day and the
// data only changes when collect/push_d1.py runs, yet every visitor's dashboard
// fires the same dozen queries and the agent re-asks the same lookups. Results are
// kept TTL_MS; a push shows up within that window. (The Cache API would be shared
// across isolates but is a no-op on *.workers.dev, where this app lives.)
const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 400;
const memo = new Map<string, { at: number; value: Promise<unknown> }>();

function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) {
    memo.delete(key); // refresh LRU position
    memo.set(key, hit);
    return hit.value as Promise<T>;
  }
  const value = load();
  memo.set(key, { at: Date.now(), value });
  value.catch(() => memo.delete(key)); // never cache a failure
  while (memo.size > MAX_ENTRIES) memo.delete(memo.keys().next().value as string);
  return value;
}

/** Runs agent/client SQL through both read-only gates. Throws SqlRejected with a message meant for the agent. */
export async function readOnlyQuery(sql: string, maxRows = 2000): Promise<QueryResult> {
  const db = (await env()).DB;
  const stmt = checkReadOnlySql(sql);
  return cached(`ro\u0000${maxRows}\u0000${stmt}`, async () => {
    await checkBytecode(stmt, async (q) => (await db.prepare(q).all<{ opcode: string; p2: number }>()).results);
    try {
      const res = await db.prepare(stmt).raw<Cell[]>({ columnNames: true });
      const [columns, ...rows] = res as unknown as [string[], ...Cell[][]];
      return { columns: columns ?? [], rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    } catch (e) {
      throw new SqlRejected(cleanSqlError(String((e as Error).message ?? e)));
    }
  });
}

/** Trusted internal query (fixed SQL written in this codebase). */
export async function internal<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  const db = (await env()).DB;
  return cached(`in\u0000${sql}\u0000${JSON.stringify(binds)}`, async () => (await db.prepare(sql).bind(...binds).all<T>()).results);
}
