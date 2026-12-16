# LeadGen Pro

**Find reachable business leads from open map data, deliver them in fair batches, and manage the outreach, without scraping or paid data.**

LeadGen Pro is a full-stack lead-generation workspace. You describe a business and the kinds of customers it wants, and it searches Overture Maps, Foursquare Open Places, OpenStreetMap and Wikidata outward from a chosen area. It merges duplicates, keeps only leads with at least one way to reach them, and hands them out in batches that are never repeated. Campaigns, a pipeline, outreach drafts, follow-ups and Excel exports sit on top.

---

## The problem

Small businesses and agencies in India usually find leads by hand: searching maps, copying numbers into spreadsheets, and contacting the same places twice. Paid lead databases are expensive and often stale, and scraping social platforms breaks their terms. LeadGen Pro builds lead lists from **open, licensed data**, records the source of every lead, and tracks what has already been handed out and contacted.

## Features

- **Lead projects for any business:** a 5-step brief (business, lead categories, location, batch size, tier split). Category search covers 2,131 Overture categories, with 250+ Indian and English synonyms and typo-tolerant matching.
- **Tiered discovery:** Locality → City → State → Country → Global, nearest first, with progress saved after each tier, so long searches survive a page reload.
- **Deduplication across sources:** records are merged by source ID, by a similar name within about 100 m, or by a shared phone, domain or Instagram handle within 250 m.
- **Batches and a "Given" ledger:** each batch is split across tiers (largest-remainder allocation), and no lead is ever handed out twice. Only the latest batch can be undone.
- **Campaigns and pipeline:** campaigns, CSV import of any size, stage pipeline, notes, tags and follow-up reminders.
- **Creator and professional outreach workflow:** a ready-made preset for beauty, creative and hospitality professionals and creator partners in Pune and Maharashtra, with transparent rule-based fit scores.
- **Places Discovery:** OpenStreetMap search, plus optional Google Places and Apple Maps research behind strict usage caps and a quota ledger. Commercial provider data is never stored or exported.
- **Instagram research (optional):** Meta Business Discovery lookups for known professional accounts, and keyword search for public profile URLs. No scraping and no automatic messages.
- **Outreach drafts:** templates for Instagram DM, Email, WhatsApp and Phone in English, Hindi and Marathi. Optional AI drafts use the OpenAI Responses API. Nothing is ever sent automatically.
- **Exports and insights:** per-campaign and per-project Excel workbooks (written by a small built-in XLSX writer), outcome tracking, a lead map and data-quality checks.
- **Do-not-contact list:** suppressed contacts are blocked on the server, including in exports.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser: React 19 SPA"]
        UI[Dashboard · Campaigns · Leads<br/>Projects · Outreach · Map]
        RUN[Discovery runner<br/>tiers · retries · checkpoints]
    end
    subgraph Server["Server: Next.js 16 API routes"]
        API[Workspace · Projects · Discover<br/>Export · Generate · Places]
        DB[(Cloudflare D1 / SQLite<br/>or Supabase Postgres)]
    end
    subgraph Local["Your computer"]
        SRC[Sources service<br/>Node + DuckDB]
        PQ[(Overture and Foursquare<br/>Parquet extracts)]
    end
    PUB[Public APIs<br/>Overpass · Wikidata · Nominatim]
    UI --> API
    RUN --> PUB
    RUN --> SRC
    SRC --> PQ
    RUN --> API
    API -->|Drizzle ORM| DB
```

- **Discovery runs in the browser.** Multi-tier searches can take minutes, which is longer than serverless request limits allow. Running them client-side and saving after each tier avoids that.
- **Pure logic lives in `lib/`.** Planning, deduplication, allocation, the ledger, category mapping, phone and PIN-code handling are pure functions shared by the browser and the server, and unit-tested without a network.
- **Leads are stored as JSON rows with generated columns.** SQLite virtual columns (tier, country, dedupe key, delivery status) are read from each lead's JSON, so they can be indexed without rewriting existing rows.
- **Revision checks on every save.** A stale browser tab is rejected instead of silently overwriting newer work, and saves send only the leads that changed.
- **Two deployment targets, one codebase.** Cloudflare Workers + D1, or Vercel + Supabase Postgres through a small compatibility layer (`lib/postgres-d1.ts`) that keeps the D1 API.

There is more detail in the [architecture page](docs/architecture.html) and the [technical documentation](docs/LeadGen-Pro-Technical-Documentation.md).

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Next.js 16 (App Router, Server Components) via Vinext on Vite 8, TypeScript |
| UI | Tailwind CSS 4, shadcn/ui (Radix UI), Recharts, Leaflet, Fuse.js |
| Validation | Zod schemas shared by the client, the API and the sources service |
| Server | Cloudflare Workers (Wrangler, Miniflare) or Vercel |
| Database | Cloudflare D1 (SQLite) with Drizzle ORM and migrations, or Supabase PostgreSQL |
| Local data | DuckDB over per-country Parquet extracts of Overture Maps and Foursquare Open Places |
| Open data | Overture Maps, Foursquare OS Places, OpenStreetMap (Overpass, Nominatim), Wikidata SPARQL |
| Optional | OpenAI Responses API, Google Places, Apple MapKit, Meta Instagram Business Discovery, Brave Search |
| Quality | `node:test` unit tests, a Worker integration smoke test against in-memory D1, ESLint 9, `tsc` |

## Run it locally

You need Node.js 22.13 or newer (24 recommended). No API keys are required.

```sh
npm ci
npm run db:migrate
npm run dev            # http://127.0.0.1:5187
```

Optional: run the local sources service for Overture and Foursquare search (`npm run sources`) after downloading the place data. The [user guide](docs/USER_GUIDE.md) explains how to get the place data and how to configure the optional providers, AI drafts and Vercel deployment.

## Tests

```sh
npm run typecheck
npm test               # 106 unit tests
npm run build
npm run test:worker    # 89 integration checks against the built Worker and an isolated D1
```

The tests cover CSV parsing and formula-injection safety, deduplication, allocation and the Given ledger, stale-save protection, 2,500-lead campaigns, Overpass query building, the sources service against a tiny DuckDB Parquet file, quota races in Places Discovery, and cross-owner access checks.

## Project structure

```
app/            React pages and components; app/api/ holds the authenticated API routes
lib/            domain logic: discovery, dedupe, allocation, ledger, templates, exports, stores
sources/        local sources service (DuckDB over Overture and Foursquare extracts)
db/, drizzle/   database schema and versioned migrations
deployment/     PostgreSQL schema for the Vercel and Supabase deployment
scripts/        data extract, probe, migration and export scripts
tests/          unit and integration tests
docs/           user guide, architecture page, technical documentation
```

## Data and licensing

Every lead keeps a link to its source. Overture Maps data is © Overture Maps Foundation (CDLA-Permissive-2.0 / Apache-2.0). OpenStreetMap data is © OpenStreetMap contributors (ODbL). Wikidata is CC0. Public listings can be out of date, so check details before contacting anyone.

## Challenges

- **Long searches vs. serverless time limits:** moving the multi-tier discovery into the browser, with a checkpoint after each tier, made long searches reliable without a job queue.
- **One place, many records:** the same café can appear in Overture, Foursquare, OSM and Wikidata with slightly different names and coordinates. Combining source IDs, fuzzy names, distance limits and shared contact details removed duplicates without merging separate branches of a chain.
- **Fair, repeatable batches:** largest-remainder allocation across tiers, with spill-over when a tier runs dry, and an append-only Given ledger, guarantee that no lead is handed out twice, even with two tabs open.
- **Using commercial APIs safely:** Google, Apple and Meta lookups go through an atomic quota ledger with hard caps, no automatic retries, and short-lived in-memory results, so provider terms and free allowances are respected.

## My role

I designed and built LeadGen Pro end to end: the discovery engine, deduplication and batch allocation, the database design, the API, the UI and both deployment targets.
