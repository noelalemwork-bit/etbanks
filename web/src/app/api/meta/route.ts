import { connection } from "next/server";
import { internal } from "@/lib/server/db";

export async function GET() {
  await connection();
  const [banks, reports, metrics] = await Promise.all([
    internal("SELECT id, name, short_name, ownership, established, homepage, logo, logo_aspect, brand_color FROM banks ORDER BY short_name"),
    internal(
      `SELECT id, bank_id, fiscal_year, fy_label, period_end, currency, reported_unit, scope, auditor, title, source_url, file_name, page_count,
              COALESCE(c.n, 0) AS facts, COALESCE(c.v, 0) AS verified
       FROM reports r LEFT JOIN (SELECT report_id, COUNT(*) AS n, SUM(verified = 1) AS v FROM facts GROUP BY report_id) c
         ON c.report_id = r.id
       ORDER BY bank_id, fiscal_year`,
    ),
    internal("SELECT key, label, statement, unit, description FROM metrics ORDER BY sort"),
  ]);
  // same for every visitor and changes only on a data push: let browsers reuse it
  return Response.json({ banks, reports, metrics }, { headers: { "cache-control": "public, max-age=300" } });
}
