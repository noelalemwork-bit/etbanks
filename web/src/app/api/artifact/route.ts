import { hydrate } from "@/lib/server/hydrate";

// Hydrates a spec without the agent: used by the dashboard's preset charts and
// by "re-run" on artifacts restored from local history. Same validation path.
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, errors: ["body must be JSON"] }, { status: 400 });
  }
  const spec = (body as { spec?: unknown })?.spec;
  const r = await hydrate(spec);
  return Response.json(r, { status: r.ok ? 200 : 422 });
}
