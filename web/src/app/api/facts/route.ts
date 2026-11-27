import { internal } from "@/lib/server/db";

// Every stored figure of one report, with its printed form and page — the
// audit trail behind the dashboard and the analyst's answers.
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("report") ?? "";
  if (!/^[a-z0-9-]+$/.test(id)) return Response.json({ error: "bad report id" }, { status: 400 });
  const facts = await internal(
    `SELECT f.metric, m.label, m.statement, m.unit, f.fiscal_year, f.is_comparative, f.value, f.raw_value, f.raw_label, f.page, f.method
     FROM facts f JOIN metrics m ON m.key = f.metric WHERE f.report_id = ? ORDER BY m.sort, f.fiscal_year DESC`,
    id,
  );
  // Full statements: one row per printed line with the current and comparative columns side by side.
  const lines = await internal(
    `SELECT statement, seq, section, label, level, is_total, note_ref, metric, page,
            MAX(CASE WHEN is_comparative = 0 THEN raw_value END) AS current_raw,
            MAX(CASE WHEN is_comparative = 1 THEN raw_value END) AS prior_raw
     FROM line_items WHERE report_id = ? GROUP BY statement, seq ORDER BY statement, seq`,
    id,
  );
  const breakdowns = await internal(
    `SELECT b.topic, t.label AS topic_label, b.member, m.label AS member_label, b.raw_label, b.fiscal_year, b.is_comparative, b.value, b.raw_value, b.page
     FROM breakdown_rows b JOIN topics t ON t.key = b.topic JOIN topic_members m ON m.topic = b.topic AND m.member = b.member
     WHERE b.report_id = ? ORDER BY t.sort, m.sort, b.raw_label, b.fiscal_year DESC`,
    id,
  );
  return Response.json({ facts, lines, breakdowns });
}
