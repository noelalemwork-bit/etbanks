Bank Report: data package
==========================

Everything the Bank Report site is built from: the published annual report of
each Ethiopian bank as downloaded from the bank, and everything extracted from
those reports.

  pdfs/<report>.pdf   the reports, unmodified (report id = bank-fiscalyear, e.g.
                      awash-2024 = FY 2023/24, the year ending 30 June 2024)
  reports.json        per report: bank, fiscal year, source URL, sha256, and the
                      pages that figures were read from
  db/etbanks.sql      the complete database (Cloudflare D1 / SQLite): schema,
                      every verified figure with its page, statements, notes,
                      report prose for search
  db/schema.sql       the schema alone; db/parts/ = the same data, one file per report
  data/extracted/     LLM extraction, pass A (headline metrics), with pages
  data/detail/        passes B + C (statement lines, note breakdowns)
  data/pages/         page text as read from each PDF; data/ocr/ = OCR of scanned pages
  data/qa.json        verification report: what was kept, what was dropped and why
  data/manifest.json  every PDF found on the banks' sites; selection.json = the ones used

To host it on your own accounts
-------------------------------

1. Install Python 3.9 or newer, then in this folder:

       pip install -r requirements.txt

2. Upload the PDFs and the data to your Cloudinary account:

       python publish.py

   It asks for your Cloudinary cloud name, API key and API secret
   (Cloudinary console -> Settings -> API Keys; you can also paste the
   "API environment variable", cloudinary://KEY:SECRET@CLOUD_NAME).
   The secret is not saved anywhere. If it stops, run it again: finished
   uploads are skipped.

   Files go to the "etbanks/" folder of your Media Library as raw files.
   On the free plan a file may be at most 10 MB; larger reports are re-saved
   with smaller images (text and page numbers untouched) so they fit.

3. Optional: load the database into your own Cloudflare D1 (needs Node.js):

       python publish.py --d1

   A browser window opens once to log in to Cloudflare (wrangler). The script
   creates the database "etbanks", loads it, and points every report at the
   PDFs you just uploaded. Then set the printed database id in
   web/wrangler.jsonc and add CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET as
   Worker secrets (the site signs its PDF downloads with them).

Outputs: pdf_hosting.json (report -> your Cloudinary URL) and pdf_urls.sql
(the same as SQL, for any other database you load db/etbanks.sql into).
