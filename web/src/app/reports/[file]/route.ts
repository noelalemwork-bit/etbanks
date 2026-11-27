import { internal, secret } from "@/lib/server/db";

// Serves the annual-report PDFs at /reports/<file> so every citation opens the
// exact page (/reports/<file>#page=N) in the browser's own PDF viewer.
//
// Always proxied, never redirected: the PDF stays on this origin and goes out
// with `content-disposition: inline`, so it renders instead of downloading (many
// bank sites send `attachment`, and a download loses #page). Range requests
// pass through so large reports start rendering quickly.
//
// 1. The hosted copy on Cloudinary (reports.pdf_url). Free Cloudinary accounts
//    refuse public PDF delivery ("deny or ACL failure"), so it is fetched through
//    the signed download API; the API secret never leaves the Worker.
// 2. Not uploaded yet: the bank's own URL, proxied the same way.
// 3. Both unreachable: redirect to the bank's URL as a last resort.
export async function GET(req: Request, ctx: RouteContext<"/reports/[file]">) {
  const { file } = await ctx.params;
  if (!/^[a-z0-9-]+\.pdf$/.test(file)) return new Response("not found", { status: 404 });
  const [rep] = await internal<{ source_url: string; pdf_url: string | null }>(
    "SELECT source_url, pdf_url FROM reports WHERE file_name = ?",
    file,
  );
  if (!rep) return new Response("not found", { status: 404 });
  const range = req.headers.get("range");

  if (rep.pdf_url) {
    const url = await cloudinaryDownload(rep.pdf_url);
    const res = url ? await pass(url, range, file) : null;
    if (res) return res;
  }
  const res = await pass(rep.source_url, range, file);
  return res ?? Response.redirect(rep.source_url, 302);
}

async function pass(url: string, range: string | null, file: string): Promise<Response | null> {
  const upstream = await fetch(url, {
    headers: { ...(range ? { range } : {}), "user-agent": "Mozilla/5.0 (bank-report-viewer)" },
    redirect: "follow",
    cf: { cacheEverything: true, cacheTtl: 86400 },
  } as RequestInit).catch(() => null);
  if (!upstream || (upstream.status !== 200 && upstream.status !== 206)) return null;
  const type = upstream.headers.get("content-type") ?? "";
  if (!/pdf|octet-stream/i.test(type)) return null; // an HTML error/landing page, not the report
  const h = new Headers({
    "content-type": "application/pdf",
    "content-disposition": `inline; filename="${file}"`,
    "cache-control": "public, max-age=86400",
    "accept-ranges": "bytes",
  });
  for (const k of ["content-length", "content-range", "etag", "last-modified"]) {
    const v = upstream.headers.get(k);
    if (v) h.set(k, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers: h });
}

/** Signed URL on Cloudinary's download API for a raw upload (works with PDF delivery disabled). */
async function cloudinaryDownload(pdfUrl: string): Promise<string | null> {
  const m = pdfUrl.match(/res\.cloudinary\.com\/([^/]+)\/raw\/upload\/(?:v\d+\/)?(.+)$/);
  const key = await secret("CLOUDINARY_API_KEY");
  const sec = await secret("CLOUDINARY_API_SECRET");
  if (!m || !key || !sec) return null;
  const [, cloud, publicId] = m;
  const timestamp = String(Math.floor(Date.now() / 1000 / 3600) * 3600); // hourly, so the edge cache can reuse it
  const params: Record<string, string> = { public_id: decodeURIComponent(publicId), timestamp, type: "upload" };
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&") + sec;
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(toSign));
  const signature = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const qs = new URLSearchParams({ ...params, signature, api_key: key });
  return `https://api.cloudinary.com/v1_1/${cloud}/raw/download?${qs}`;
}
