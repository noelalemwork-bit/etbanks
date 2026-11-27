# Bank Report: Ethiopian bank annual reports, extracted and queryable

An AI financial-analysis platform over the published annual reports of Ethiopian
banks. A Python pipeline turns the reports (PDFs, many of them scanned) into a
verified database where every figure keeps the page it was printed on. A Next.js
app on Cloudflare Workers serves a dashboard, a source browser and a chat
analyst that answers in plain language with cited figures and live charts, alone
or side by side in a grid.

105 reports · 29 banks · FY 2020/21 – 2025/26 · ~4,600 verified figures, plus
every statement line and note breakdown.

## Architecture

```
OFFLINE: Python, run when new reports appear          ONLINE: TypeScript, one Cloudflare Worker (free plan)

bank websites                                          browser
  │ fetch_reports.py: find, download, date PDFs          │  chat · dashboard · sources · help
  ▼                                                      ▼
PDFs ─► page text (text layer) or ocr.py (scans)       Next.js on Workers (OpenNext)
  │                                                      │  /api/chat: agent loop ─────────► LLM provider
  ▼ extract.py, extract_detail.py                        │    tools: run_sql, search_reports,   (NVIDIA, Groq,
LLM copies figures as printed, with page                 │           create_artifact, create_grid  Gemini, ...)
  │                                                      │  read-only SQL gate (lexical + EXPLAIN bytecode)
  ▼ verification in code                                 │  chart hydration + validation
string on the cited page? units? identities?             ▼
  │                                                    D1 (SQLite): figures, statement lines, notes,
  ▼ build_db.py ─► web/db/etbanks.sql ─► push_d1.py ──►   report prose (FTS5), every value with its page
                                                         │
upload_pdfs.py ─► Cloudinary (report PDFs) ◄──────────── /reports/<id>.pdf: signed proxy, opens at #page=N
```

Two halves that meet only in D1 and the PDF host:

- **Offline, Python** (`collect/`): heavy, slow, GPU-assisted work that runs when
  new reports appear. Nothing here runs on a server.
- **Online, TypeScript** (`web/`): a single Cloudflare Worker with a D1 binding.
  No server to keep running, no separate database host; it runs within
  Cloudflare's free plan.

## Repository layout

```
collect/                 the pipeline (Python 3.11)
  seeds.json, banks.json   where each bank publishes its reports; bank metadata
  fetch_reports.py         crawl + download + date the PDFs          -> data/pdfs, data/manifest.json
  ocr.py                   picture pages: Windows OCR ranks, RapidOCR reads (own venv)
  extract.py               pass A: ~35 headline metrics               -> data/extracted
  extract_detail.py        passes B + C: statement lines, note tables -> data/detail
  metrics.py, topics.py    the fixed vocabularies the LLM extracts into
  units.py                 printed unit lines (advisory)
  build_db.py              verify + build the SQL                     -> web/db/etbanks.sql, data/qa.json
  push_d1.py               send changed report parts to D1, inside the daily write budget
  upload_pdfs.py           report PDFs -> Cloudinary (shrunk to the plan's file limit)
  logos.py                 bank logos, light and dark variants        -> web/public/logos
  make_package.py          the data package for hand-over (see below)
  package/                 the uploader shipped inside that package
  discovery/               the one-off crawl that produced seeds.json (kept for provenance)
web/                     the app (Next.js 16, React 19, ECharts, Vercel AI SDK)
  src/app/                 pages + API routes (chat, artifact, meta, facts, reports/<file>)
  src/lib/agent/           system prompt, tools (SQL, search, chart, grid)
  src/lib/artifact.ts      the chart spec: one zod schema = tool definition + validation + renderer contract
  src/lib/server/          D1 access + query cache, chart hydration, provider/model selection, error mapping
  src/lib/sqlguard.ts      read-only enforcement for model-written SQL
  src/lib/chart/           spec -> ECharts option; theme tokens; number formats
  src/components/          chat, artifact + grid views, dashboard, sources, help dialog
  db/schema.sql            the database schema (generated data is not in git)
  scripts/eval.mjs         chat eval: grounding, citations, chart validity
  scripts/capture-examples.mjs   records the Help dialog's example conversations
data/                    pipeline working files (not in git; ~3 GB)
```

## How a number gets into the database

1. **Find** (`fetch_reports.py`): every bank's report page is crawled for PDFs.
   The fiscal year is read from the file name / link text and confirmed from the
   PDF's own "30 June YYYY" dates. Ethiopian banks' year ends 30 June;
   `fiscal_year` is the year it ends in (FY 2023/24 = 2024).
2. **Read the pages**: text-layer PDFs are rebuilt into rows from word positions
   (`" | "` marks a column gap). Pages that are pictures (whole scanned reports,
   or statements pasted in as images) go through `ocr.py`: Windows OCR ranks
   every picture page, then RapidOCR (GPU via DirectML) reads the statement and
   note pages accurately.
3. **Extract with an LLM, copy-only**: the model copies figures *exactly as
   printed* with their page number, and is never asked to compute, round or
   convert. External models do this (Gemini Flash free tier, NVIDIA Nemotron as
   fallback).
   - pass A: ~35 headline metrics;
   - pass B: every line of the three primary statements, in printed order;
   - pass C: note tables on a fixed vocabulary: deposits by type, loans by sector
     and IFRS 9 stage, income/fee/expense mix, investments.
4. **Verify in code**: a value is kept only if its printed string is found on the
   cited page. Units come from the printed unit line (Birr'000 → ×1000) unless
   the figure names its own scale ("36.2 billion"). Amounts are parsed OCR-aware
   (a comma read as a period is a separator, `o` inside a number is `0`, a figure
   with stray letters is dropped rather than guessed). Statement identities are
   checked (assets = liabilities + equity, NII = interest income − expense,
   profit = PBT − tax), breakdowns are summed against the note's printed total,
   and balance-sheet stocks that disagree by more than 8× with every neighbouring
   year are dropped as misreads. Failures go to `data/qa.json`, not into the
   database.
5. **Build** (`build_db.py`): each report gives the current year and the
   prior-year comparative; a year's own report wins and restatements are
   flagged. `financials`, `bank_year` and `breakdown` are materialised tables
   (as views a filtered lookup read ~31k rows; as tables ~15).

## The app

- **Chat** (`/`): the analyst writes read-only SQL, searches the report prose,
  and answers with `[report_id p.N]` citations that open the PDF at that page.
  - **Charts** are *artifacts*: a strict JSON spec (line, bar, pie/donut, heatmap,
    scatter/bubble, radar, waterfall, treemap, sankey, table, KPI tiles) plus
    the SQL that fills it. The model never supplies numbers or styling: the
    server runs the query, checks columns, types, row limits and duplicate keys,
    and sends precise errors back for the model to fix.
  - **Grids**: "side by side", "for each bank" or "one screen on X" produce one
    grid of up to 9 panels, either different charts together or *small
    multiples* (one query split by a column, every panel on a shared scale so
    heights compare honestly). A grid downloads as one PNG; any panel opens on
    its own; follow-up questions about "these" refer to the whole grid.
  - The chart or grid on screen is the context for the next question. Every
    chart copies as an image or CSV.
  - **Help** shows how to ask and real example conversations recorded from the
    app (`npm run examples`); any example opens in the chat to continue from.
- **Dashboard** (`/dashboard`): preset charts over the latest common year.
- **Sources** (`/sources`): per report, the headline metrics, the statements as
  printed and the note breakdowns, each linked to its page.

### Read-only SQL, twice

D1 has no read-only connection, so model-written SQL passes two independent
gates (`src/lib/sqlguard.ts`): a lexical check (one SELECT/WITH, no write or DDL
keywords, no internal tables) and SQLite's own `EXPLAIN` of the statement,
rejected if the bytecode contains any opcode that writes.

### Models

Any OpenAI-compatible provider whose key is set (`src/lib/providers.ts`): NVIDIA
NIM (default), Groq, Gemini, Mistral, Cerebras, OpenRouter. The model picker
shows only configured providers; a failed answer offers a retry on another one.

| Provider | Free limit (measured 2026-11-25) | What it means here |
|---|---|---|
| NVIDIA NIM | ~40 requests/min per account, no daily cap seen | ~5 people asking at once before 429s |
| Groq GPT-OSS 120B | 8k tokens/min, 200k tokens/day | ~3 questions a day (a question is 50-80k input tokens) |
| Gemini Flash | per project, resets midnight Pacific | shared with the extraction runs |
| Mistral | none: HTTP 402 without a subscription | kept to exercise the error path |

Cloudflare free plan: 100k Worker requests/day; D1 5M rows read and 100k rows
written per day. The Worker caches query results for 10 minutes, and chat is
rate-limited per IP (12 questions/minute).

## Why not Laravel

Laravel was considered for the web side and left out. It is a capable framework
for conventional web applications, but nothing it provides is used by this
system, and the parts this system does need are outside its reach.

1. **The AI work lives in Python and TypeScript, not in a web framework.** The
   pipeline's hard parts (PDF layout, GPU OCR, LLM extraction, numeric
   verification) need PyMuPDF, RapidOCR/ONNX Runtime and the Python data stack;
   PHP has no equivalent. The chat side is an agent loop: streaming tool calls,
   tool schemas generated from the same zod schema that validates the model's
   charts in the Worker and drives the ECharts renderer in the browser. That is
   one type definition shared end to end, which a PHP backend would have to
   duplicate and keep in sync.
2. **No runtime to host it.** The app runs as a Cloudflare Worker with D1 bound
   to it, at zero cost and with no server to patch. Workers run JavaScript and
   WebAssembly; there is no PHP runtime. Laravel would need its own always-on
   server (VPS, Forge, Vapor) and a separately hosted database: more cost and
   more moving parts for the same result.
3. **Its strengths go unused.** Laravel's value is authentication, Eloquent ORM,
   queues, mail and server-rendered CRUD. Here the data is read-only, queries
   are written by the model and checked at the SQLite bytecode level (an ORM
   adds nothing), the batch work runs as offline scripts rather than queued jobs,
   and the public demo has no user accounts.
4. **Streaming fits Workers better.** A chat answer is a 10-40 second stream of
   tool events and text. Workers stream natively and bill CPU time, not
   wall-clock time spent waiting on the model; a classic PHP-FPM deployment holds
   a worker process for each open stream.
5. **One fewer language.** Python is required for the pipeline and TypeScript
   for the browser charts. Laravel would add PHP as a third language without
   removing either of the other two.

## Running it

Collection (Python 3.11; keys in `../.env`: `GEMINI_API_KEY`, `NVIDIA_API_KEY`,
`CLOUDINARY_*`):

```bash
python -I collect/fetch_reports.py            # download + date the PDFs
collect/.venv-ocr/Scripts/python -I collect/ocr.py   # picture pages (Windows)
python -I collect/extract.py                  # pass A
python -I collect/extract_detail.py           # passes B + C
python -I collect/logos.py                    # logos, light + dark variants
python -I collect/build_db.py                 # -> web/db/etbanks.sql + parts/, data/qa.json
python -I collect/upload_pdfs.py              # report PDFs -> Cloudinary
python -I collect/push_d1.py --remote --build # changed parts only -> remote D1
bash collect/run_publish.sh                   # or loop the last two every 15 min until done
```

**Report PDFs** live on Cloudinary. The free plan caps a file at 10 MB, so
larger reports are re-saved with their images downsampled: pages a citation
lands on keep 110-220 dpi, the rest drop to 50-150 dpi, and page numbering
never moves, so `#page=N` still lands. Free accounts refuse public PDF
delivery, so `/reports/<id>.pdf` fetches through Cloudinary's signed download
API (the secret stays in the Worker) and serves the file inline with range
support. Reports not uploaded yet proxy the bank's own copy.

**D1 writes**: the free tier allows 100k rows written per UTC day per account.
`push_d1.py` sends only report parts whose hash changed and keeps a per-day
ledger; a push that would cross `--budget` exits 3 and is retried after
midnight UTC. A full load is ~82k rows: at most one a day.

Web (Node 22):

```bash
cd web
cp .dev.vars.example .dev.vars   # provider keys (at least one) + CLOUDINARY_API_KEY/SECRET
npm install
python -I ../collect/push_d1.py --local --build   # or: npm run db:local with the data package's db/etbanks.sql
npm run dev
npm run eval                     # chat eval: grounding, citations, artifacts
npm run examples                 # re-record the Help dialog's example conversations
```

Deploy: create the D1 database, put its id in `web/wrangler.jsonc` (and your
account id, or remove `account_id`), set the provider keys and
`CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET` as Worker secrets
(`npx wrangler secret bulk <json>`), load the data, then
`npx opennextjs-cloudflare build && npx opennextjs-cloudflare deploy`.

## Data package

The PDFs and extracted data are not in git. `python -I collect/make_package.py`
builds `dist/etbanks-data-YYYYMMDD.zip`: every report PDF as downloaded, the
complete database (`db/etbanks.sql`), the extraction JSON, page text, OCR cache
and QA report, plus `publish.py`. On the receiving side:

```bash
pip install -r requirements.txt
python publish.py        # asks for Cloudinary cloud name, API key, API secret; uploads PDFs + data
python publish.py --d1   # also loads the database into your own Cloudflare D1 (wrangler login)
```

`publish.py` reads the plan's file-size limit from Cloudinary, shrinks larger
PDFs the same way `upload_pdfs.py` does, resumes where it stopped, and writes
`pdf_urls.sql` so the database points at the new copies.
