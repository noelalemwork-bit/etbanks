-- etbanks: structured figures from Ethiopian banks' annual reports.
--
-- Money is stored in full Ethiopian Birr (ETB) whatever unit the report printed
-- (most print "Birr '000"); reports.unit_multiplier records the conversion and
-- facts.raw_value keeps the figure exactly as printed, so every number can be
-- checked against its page.
--
-- Fiscal years: Ethiopian banks close on 30 June (Sene 30). fiscal_year is the
-- Gregorian year the FY ENDS in, so FY 2023/24 (1 Jul 2023 - 30 Jun 2024) = 2024.

-- financials / bank_year / breakdown are TABLES materialised from the *_v views
-- (see collect/build_db.py refresh_sql): as views every query re-derived them from
-- all facts, ~30-40k rows read for a two-bank lookup, and D1's free tier allows 5M
-- rows read per day. A database still holding the old views needs
-- MIGRATE_VIEWS (push_d1.py sends it once) before these DROP TABLEs can run.
DROP VIEW IF EXISTS bank_year_v;
DROP VIEW IF EXISTS financials_v;
DROP VIEW IF EXISTS breakdown_v;
DROP VIEW IF EXISTS statement_lines;
DROP TABLE IF EXISTS bank_year;
DROP TABLE IF EXISTS financials;
DROP TABLE IF EXISTS breakdown;
DROP TABLE IF EXISTS breakdown_rows;
DROP TABLE IF EXISTS topic_members;
DROP TABLE IF EXISTS topics;
DROP TABLE IF EXISTS line_items;
DROP TABLE IF EXISTS passages_fts;
DROP TABLE IF EXISTS passages;
DROP TABLE IF EXISTS facts;
DROP TABLE IF EXISTS metrics;
DROP TABLE IF EXISTS reports;
DROP TABLE IF EXISTS banks;

CREATE TABLE banks (
  id            TEXT PRIMARY KEY,               -- slug, e.g. 'awash'
  name          TEXT NOT NULL,                  -- official English name
  short_name    TEXT NOT NULL,                  -- for chart labels
  ownership     TEXT NOT NULL CHECK (ownership IN ('state', 'private')),
  established   INTEGER,
  homepage      TEXT,
  logo          TEXT,                           -- /logos/<id>.png (transparent; <id>-dark.png for dark mode)
  logo_aspect   REAL,                           -- width / height of the logo image
  brand_color   TEXT                            -- '#rrggbb'
);

CREATE TABLE reports (
  id               TEXT PRIMARY KEY,            -- '<bank>-<fiscal_year>', e.g. 'awash-2024'
  bank_id          TEXT NOT NULL REFERENCES banks(id),
  fiscal_year      INTEGER NOT NULL,            -- FY end year (Gregorian)
  fy_label         TEXT NOT NULL,               -- '2023/24'
  period_start     TEXT NOT NULL,               -- ISO date
  period_end       TEXT NOT NULL,               -- ISO date
  currency         TEXT NOT NULL DEFAULT 'ETB',
  reported_unit    TEXT NOT NULL,               -- unit as printed: 'Birr', 'Birr''000', 'Birr million'
  unit_multiplier  REAL NOT NULL,               -- raw figure x multiplier = ETB
  scope            TEXT NOT NULL DEFAULT 'bank' CHECK (scope IN ('bank', 'group')),
  framework        TEXT,                        -- 'IFRS'
  auditor          TEXT,
  title            TEXT NOT NULL,
  source_url       TEXT NOT NULL,               -- where the PDF was downloaded from
  file_name        TEXT NOT NULL,               -- served at /reports/<file_name>
  sha256           TEXT NOT NULL,
  page_count       INTEGER NOT NULL,
  pdf_url          TEXT,                        -- hosted copy (Cloudinary); NULL = not uploaded yet, use source_url
  UNIQUE (bank_id, fiscal_year)
);

CREATE TABLE metrics (
  key              TEXT PRIMARY KEY,
  label            TEXT NOT NULL,
  statement        TEXT NOT NULL CHECK (statement IN
                     ('financial_position', 'profit_or_loss', 'cash_flows', 'operational', 'regulatory')),
  unit             TEXT NOT NULL CHECK (unit IN ('ETB', 'percent', 'count', 'ETB_per_share')),
  description      TEXT NOT NULL,
  sort             INTEGER NOT NULL
);

-- One row per (report, metric, fiscal year column). An annual report prints the
-- current year AND the prior-year comparative; both are kept. The comparative is
-- how restatements are detected and how a year without its own report is filled.
CREATE TABLE facts (
  report_id       TEXT NOT NULL REFERENCES reports(id),
  metric          TEXT NOT NULL REFERENCES metrics(key),
  fiscal_year     INTEGER NOT NULL,             -- the year of the COLUMN, not of the report
  is_comparative  INTEGER NOT NULL CHECK (is_comparative IN (0, 1)),
  value           REAL NOT NULL,                -- normalised (ETB / percent / count)
  raw_value       TEXT NOT NULL,                -- exactly as printed, e.g. '(1,234,567)'
  raw_label       TEXT NOT NULL,                -- the line label as printed
  page            INTEGER NOT NULL,             -- 1-based PDF page
  method          TEXT NOT NULL CHECK (method IN ('llm_table', 'llm_ocr', 'llm_vision', 'manual')),
  verified        INTEGER NOT NULL CHECK (verified IN (0, 1)), -- raw_value found verbatim on that page
  PRIMARY KEY (report_id, metric, fiscal_year)
);
CREATE INDEX facts_metric ON facts (metric, fiscal_year);
-- (line_items / breakdown_rows / facts lead their primary keys with report_id;
-- passages did not, so every report re-push scanned it)

-- Every printed line of the primary statements, in order. Keeps each bank's own
-- level of detail (Awash and CBE print far more than the headline metrics);
-- `metric` links a line to the comparable metric when it is one.
CREATE TABLE line_items (
  report_id      TEXT NOT NULL REFERENCES reports(id),
  statement      TEXT NOT NULL CHECK (statement IN ('financial_position', 'profit_or_loss', 'cash_flows')),
  seq            INTEGER NOT NULL,              -- printed order within the report
  section        TEXT,                          -- heading the line sits under, as printed
  label          TEXT NOT NULL,                 -- as printed
  level          INTEGER NOT NULL,              -- 0 heading/total, 1 line, 2 sub-line
  is_total       INTEGER NOT NULL CHECK (is_total IN (0, 1)),
  note_ref       TEXT,
  metric         TEXT REFERENCES metrics(key),
  fiscal_year    INTEGER NOT NULL,
  is_comparative INTEGER NOT NULL CHECK (is_comparative IN (0, 1)),
  value          REAL,                          -- ETB, signed as printed
  raw_value      TEXT NOT NULL,
  page           INTEGER NOT NULL,
  PRIMARY KEY (report_id, statement, seq, fiscal_year)
);

-- Note-level breakdowns on a fixed vocabulary (topics x members) so banks compare,
-- e.g. the loan book by NBE economic sector.
CREATE TABLE topics (
  key           TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  unit          TEXT NOT NULL,
  parent_metric TEXT REFERENCES metrics(key),  -- the headline figure this breaks down
  sort          INTEGER NOT NULL
);
CREATE TABLE topic_members (
  topic   TEXT NOT NULL REFERENCES topics(key),
  member  TEXT NOT NULL,
  label   TEXT NOT NULL,
  sort    INTEGER NOT NULL,
  PRIMARY KEY (topic, member)
);
CREATE TABLE breakdown_rows (
  report_id      TEXT NOT NULL REFERENCES reports(id),
  topic          TEXT NOT NULL REFERENCES topics(key),
  member         TEXT NOT NULL,
  raw_label      TEXT NOT NULL,                 -- printed row label (several rows can share a member)
  fiscal_year    INTEGER NOT NULL,
  is_comparative INTEGER NOT NULL CHECK (is_comparative IN (0, 1)),
  value          REAL NOT NULL,
  raw_value      TEXT NOT NULL,
  page           INTEGER NOT NULL,
  PRIMARY KEY (report_id, topic, raw_label, fiscal_year),
  FOREIGN KEY (topic, member) REFERENCES topic_members(topic, member)
);

-- Narrative text (chairman/CEO letters, risk notes, highlights) for the
-- search_reports tool. Page-level chunks keep citations exact.
CREATE TABLE passages (
  id         INTEGER PRIMARY KEY,
  report_id  TEXT NOT NULL REFERENCES reports(id),
  page       INTEGER NOT NULL,
  section    TEXT,
  text       TEXT NOT NULL
);
CREATE INDEX passages_report ON passages (report_id);
CREATE VIRTUAL TABLE passages_fts USING fts5 (
  text, section, content='passages', content_rowid='id', tokenize='porter unicode61'
);

-- financials: one figure per (bank, metric, fiscal year), long format.
-- Prefers the figure from the year's own report; falls back to the comparative
-- column of the following year's report. `restated` = 1 when the following
-- report's comparative differs from the original by more than 0.5%.
CREATE VIEW financials_v AS
WITH ranked AS (
  SELECT f.*, r.bank_id,
         ROW_NUMBER() OVER (PARTITION BY r.bank_id, f.metric, f.fiscal_year
                            ORDER BY f.is_comparative, r.fiscal_year) AS rn
  FROM facts f JOIN reports r ON r.id = f.report_id
)
SELECT k.bank_id,
       b.short_name                            AS bank,
       k.fiscal_year,
       printf('%d/%02d', k.fiscal_year - 1, k.fiscal_year % 100) AS fy_label,
       k.metric,
       m.label                                 AS metric_label,
       m.unit,
       k.value,
       k.report_id,
       k.page,
       k.raw_value,
       k.is_comparative                        AS from_comparative,
       CASE WHEN EXISTS (
         SELECT 1 FROM ranked o
         WHERE o.bank_id = k.bank_id AND o.metric = k.metric AND o.fiscal_year = k.fiscal_year
           AND o.rn > 1 AND abs(o.value - k.value) > 0.005 * abs(k.value)
       ) THEN 1 ELSE 0 END                     AS restated
FROM ranked k
JOIN banks b   ON b.id = k.bank_id
JOIN metrics m ON m.key = k.metric
WHERE k.rn = 1;

-- bank_year (one row per bank per fiscal year, metrics as columns + derived
-- ratios) is generated from collect/metrics.py by collect/build_db.py.

-- breakdown: one value per (bank, fiscal year, topic, member), summed over the
-- printed rows of that member; the year's own report first, else the next
-- report's comparative. share = percent of the topic total for that bank-year.
CREATE VIEW breakdown_v AS
WITH per_report AS (
  SELECT r.bank_id, b.fiscal_year, b.topic, b.member, r.fiscal_year AS report_year,
         SUM(b.value) AS value, MIN(b.report_id) AS report_id, MIN(b.page) AS page,
         MAX(b.is_comparative) AS from_comparative
  FROM breakdown_rows b JOIN reports r ON r.id = b.report_id
  GROUP BY r.bank_id, b.fiscal_year, b.topic, b.member, r.fiscal_year
),
src AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY bank_id, fiscal_year, topic, member
                               ORDER BY from_comparative, report_year) AS rn
  FROM per_report
)
SELECT s.bank_id, bk.short_name AS bank, s.fiscal_year,
       printf('%d/%02d', s.fiscal_year - 1, s.fiscal_year % 100) AS fy_label,
       s.topic, s.member, m.label AS member_label, s.value,
       100.0 * s.value / NULLIF(SUM(CASE WHEN s.member <> 'ecl_allowance' THEN s.value END)
                                OVER (PARTITION BY s.bank_id, s.fiscal_year, s.topic), 0) AS share,
       s.report_id, s.page, s.from_comparative
FROM src s
JOIN banks bk ON bk.id = s.bank_id
JOIN topic_members m ON m.topic = s.topic AND m.member = s.member
WHERE s.rn = 1;

-- statement_lines: the statements as printed (current-year column of each report).
CREATE VIEW statement_lines AS
SELECT r.bank_id, b.short_name AS bank, r.fiscal_year, r.fy_label, l.statement, l.seq, l.section, l.label,
       l.level, l.is_total, l.note_ref, l.metric, l.value, l.raw_value, l.report_id, l.page
FROM line_items l JOIN reports r ON r.id = l.report_id JOIN banks b ON b.id = r.bank_id
WHERE l.is_comparative = 0;

-- materialised copies (filled by refresh_sql after every load); same names and
-- columns the app, the dashboard and the agent's SQL have always used
CREATE TABLE financials AS SELECT * FROM financials_v WHERE 0;
CREATE INDEX financials_bank ON financials (bank_id, metric, fiscal_year);
CREATE INDEX financials_metric ON financials (metric, fiscal_year);
CREATE TABLE breakdown AS SELECT * FROM breakdown_v WHERE 0;
CREATE INDEX breakdown_topic ON breakdown (topic, fiscal_year, bank_id);
CREATE INDEX breakdown_bank ON breakdown (bank_id, topic, fiscal_year);
