# web: the Bank Report app

Next.js 16 on Cloudflare Workers (OpenNext) with a D1 database. Architecture,
setup and deployment are in the [repository README](../README.md).

```bash
cp .dev.vars.example .dev.vars   # at least one LLM provider key
npm install
npm run db:local                 # loads db/etbanks.sql (from the pipeline or the data package)
npm run dev
```
