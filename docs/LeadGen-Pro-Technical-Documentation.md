# LeadGen Pro: technical documentation

This is a reverse-engineered description of how LeadGen Pro works internally. It was written by reading the source on branch `codex/vercel-deployment` (commit `8b0d830`, 18 Nov 2026), the newest code in `rinithomas92/leadgenerationpro`.

Everything here was checked against the source files. File references use `path:line` where the line matters. Where a feature depends on configuration that is not present (API keys, a Supabase database), that is stated explicitly.


## Contents

1. [Part 1: Architecture and project structure](#part-1-architecture-and-project-structure)
2. [Part 2: Backend deep dive](#part-2-backend-deep-dive)
3. [Part 3: Database architecture](#part-3-database-architecture)
4. [Part 4: API reference](#part-4-api-reference)
5. [Part 5: Features end to end](#part-5-features-end-to-end)
6. [Part 6: Algorithms, business logic and integrations](#part-6-algorithms-business-logic-and-integrations)
7. [Part 7: Execution and deployment](#part-7-execution-and-deployment)
8. [Part 8: Technical assessment](#part-8-technical-assessment)
9. [Part 9: Changes made on 30 Nov 2026](#part-9-changes-made-on-30-nov-2026)

## Checklist

- [x] Repository surveyed (≈20k lines of TS/TSX excluding vendored UI, CSS and lockfile)
- [x] Next.js API routes: all 13 route handlers read in full
- [x] Auth: `app/chatgpt-auth.ts`, `lib/owner-auth.ts`, `build/sites-vite-plugin.ts`
- [x] Persistence: `lib/workspace-store.ts`, `lib/project-store.ts`, `lib/places-store.ts`, `lib/postgres-d1.ts`
- [x] Schema: `db/schema.ts`, `drizzle/0000–0004`, `deployment/postgres-schema.sql`
- [x] Gloss discovery: `lib/discovery-engine.ts`, `lib/discovery-net.ts`, `lib/discovery-run.ts`, `lib/discovery.ts`
- [x] Lead-project discovery: `lib/project-run.ts`, `project-sources.ts`, `project-osm.ts`, `project-net.ts`, `dedupe.ts`, `categories.ts`, `project-fit.ts`
- [x] Ledger and allocation: `lib/ledger.ts`, `lib/allocation.ts`
- [x] Outcomes, templates, checks: `lib/outcomes.ts`, `lib/templates.ts`, `lib/project-checks.ts`, `lib/suppression.ts`, `lib/phone.ts`
- [x] Places / Instagram / Brave: `lib/places*.ts`, `lib/instagram*.ts`
- [x] Local sources service: `sources/server.ts`, `overture.ts`, `enrich.ts`, `checks.ts`, `update.ts`
- [x] Extract scripts: `scripts/overture-extract.mjs`, `fsq-extract.mjs`, `extract-common.mjs`
- [x] Frontend shell and pages: `app/leadgen-app.tsx` in full; event handlers in every `app/*.tsx`
- [x] Build, dev, deploy: `vite.config.ts`, `next.config.ts`, `vercel.json`, `scripts/*`, CI workflow
- [x] Tests inventoried (`tests/*.mjs`, 104 unit tests + worker smoke test)

## Status legend used throughout

- **Implemented**: works end to end with what is in the repo and no external keys.
- **Config-gated**: code is complete but stays off until credentials or flags are set (OpenAI, Google, Apple, Instagram, Brave, Vercel/Supabase).
- **Frontend-only**: computed or stored only in the browser state, with no dedicated backend logic beyond the generic workspace save.
- **Dead code**: present in the source but not reachable from the UI.

---

## Part 1: Architecture and project structure

### 1.1 What the system is

LeadGen Pro is a single-tenant-per-user lead workspace. A user creates **campaigns** (general, Gloss creator/prospect, or custom **lead projects**), the app **discovers** businesses and people from open data, stores them as **leads**, and helps the user prepare **outreach drafts** and track **outcomes**. Nothing is ever sent automatically. All messaging is copy/paste or `wa.me` / `mailto:` / `tel:` links opened by the user.

It has three runtime pieces:

```mermaid
flowchart LR
  subgraph Browser["Browser (React 19 client)"]
    UI["app/leadgen-app.tsx<br/>+ page components"]
    ORCH["Discovery orchestrators<br/>lib/discovery-run.ts · lib/project-run.ts"]
  end
  subgraph Server["Next.js App Router server<br/>(Vinext on Cloudflare Worker locally, or Next.js on Vercel)"]
    API["app/api/*/route.ts"]
    STORE["lib/*-store.ts"]
    NET["lib/discovery-net.ts · lib/project-net.ts<br/>lib/places-providers.ts · lib/instagram*.ts"]
  end
  subgraph DB["Database"]
    D1[("Cloudflare D1 (SQLite)<br/>local: .wrangler/state")]
    PG[("Supabase PostgreSQL<br/>schema leadgen (Vercel mode)")]
  end
  subgraph Local["Local machine only"]
    SRC["Sources service :5188<br/>sources/server.ts (Node + DuckDB)"]
    PQ[("data/overture/*.parquet<br/>data/foursquare/*.parquet")]
  end
  EXT["Public APIs<br/>Overpass · Wikidata SPARQL · Nominatim"]
  KEYED["Keyed APIs (optional)<br/>OpenAI · Google Places · Apple Maps<br/>Meta Graph · Brave Search"]

  UI -->|fetch /api/*| API
  ORCH -->|fetch /api/discover, /api/project-discover| API
  ORCH -->|fetch http://127.0.0.1:5188 (CORS)| SRC
  API --> STORE --> D1
  STORE -.Vercel mode.-> PG
  API --> NET --> EXT
  NET --> KEYED
  SRC --> PQ
  SRC -->|website enrichment, MX, HEAD| Internet((Websites / DNS))
```

The important architectural fact: **long discovery runs are orchestrated in the browser**, not on the server. The browser calls small, bounded server endpoints one step at a time (`/api/discover` with `action: "step"`, `/api/project-discover` with `action: "osm"`, and so on). It also calls the local DuckDB service directly from the page. It merges results in memory and periodically saves through `PUT /api/workspace`. The server never holds a long-running job.

### 1.2 Tech stack (verified from `package.json` and imports)

| Layer | Technology | Where it is used |
|---|---|---|
| Language | TypeScript 5.9 (strict), Node ≥ 22.13 (`engines`) | everywhere; Node runs `.ts` directly via `--experimental-strip-types` for scripts, tests and the sources service |
| UI | React 19.2, Next.js 16.3 App Router API | `app/page.tsx` (server component) renders `app/leadgen-app.tsx` (`"use client"`) |
| Dev/build runtime (local) | **Vinext 1.0.0-beta.5** on **Vite 8** + `@cloudflare/vite-plugin` + Wrangler 4/Miniflare | `scripts/run-framework.mjs`, `vite.config.ts`. Vinext is a Vite reimplementation of the Next.js App Router that runs on Cloudflare Workers. |
| Build runtime (Vercel) | Next.js 16 with webpack (`next build --webpack`) | `vercel.json`, `next.config.ts` |
| Database (local/Cloudflare) | Cloudflare **D1** (SQLite), binding `DB`, accessed with raw prepared statements | `lib/server-store.ts`, `lib/*-store.ts` |
| Database (Vercel) | **PostgreSQL** (Supabase) through `pg` 8.16 and a D1-compatible shim | `lib/postgres-d1.ts`, `deployment/postgres-schema.sql` |
| Schema/migrations | **drizzle-kit** generates SQL; Wrangler applies it | `db/schema.ts`, `drizzle/*.sql`, `scripts/migrate-local.mjs`. Drizzle ORM is **not** used for queries (only `db/index.ts` exposes `getDb()`, and nothing calls it). |
| Validation | **zod 3** | every API body, every persisted document (`lib/leadgen.ts`, `lib/project-schema.ts`, `lib/places.ts`) |
| Local analytics engine | **DuckDB** (`@duckdb/node-api` 1.5.6) over Parquet | `sources/overture.ts`, extract scripts |
| UI kit | shadcn/ui on Radix + Base UI, Tailwind CSS 4, lucide icons, `sonner` toasts | `components/ui/*`, `app/*.css` |
| Maps | Leaflet 1.9 + markercluster (OSM tiles); Google Maps JS and Apple MapKit JS loaded on demand | `app/project-map.tsx`, `app/places-map.tsx` |
| Phone parsing | `libphonenumber-js/max` | `lib/phone.ts` |
| Fuzzy search | `fuse.js` | `lib/categories.ts` (category suggestions) |
| Spreadsheet output | **Hand-written XLSX writer** (stored ZIP + SpreadsheetML) | `lib/xlsx.ts` |
| Tests | `node:test`, Miniflare for the compiled-worker smoke test | `tests/*.test.mjs`, `tests/worker-smoke.mjs` |
| CI | GitHub Actions: typecheck → test → build → worker smoke | `.github/workflows/verify.yml` |

Libraries listed in `package.json` but not referenced by application code in the paths read: `drizzle-orm` (only in the unused `db/index.ts` and `examples/`), `react-hook-form`, `@hookform/resolvers`, `recharts`, `embla-carousel-react`, `react-day-picker`, `input-otp`, `vaul`, `cmdk`, `react-resizable-panels`, `next-themes`. These come from the shadcn component set in `components/ui/`.

### 1.3 Architectural patterns

1. **Document + rows persistence.** Each user's workspace is one JSON document (`workspaces.data`: profile, campaigns, drafts, templates) plus one row per lead in `leads` (JSON in `data`). Indexed fields are SQLite **virtual generated columns** extracted from that JSON (`drizzle/0002_custom_projects.sql`). There is no relational modelling of campaigns or drafts.
2. **Optimistic concurrency with a revision + write token.** Every write bumps `workspaces.revision` only if the client's revision matches. Dependent statements in the same `db.batch()` are guarded by `EXISTS (… write_token = <this save's UUID>)`, so they take effect only when the revision check won (`lib/workspace-store.ts:76-121`).
3. **Diff-based saves.** The client keeps a `Map<id, Lead>` of what was last persisted (`persisted` ref in `app/leadgen-app.tsx:149`). Because state updates are immutable, any lead whose object identity changed is sent as an upsert; ids that disappeared are sent as removals (`leadgen-app.tsx:298-300`).
4. **Pure domain modules + thin network modules.** Query builders, mappers, scorers and allocators are pure functions (`discovery-engine.ts`, `allocation.ts`, `ledger.ts`, `dedupe.ts`, `project-fit.ts`, `templates.ts`). Network access is isolated (`discovery-net.ts`, `project-net.ts`, `project-sources.ts`, `places-providers.ts`). Tests inject `fetch`.
5. **Client-side orchestration** of long-running discovery with checkpoints (§1.1).
6. **"Never hide failures."** Every source search produces a report row (`reportSchema` / `projectReportSchema`) with status `ok | partial | empty | failed | skipped | not-configured`. Failures are recorded, not thrown away.
7. **Feature gating by environment.** Optional integrations read `env` and report `enabled: false` with a human-readable reason when not configured (`providerConfig`, `instagramConfig`, `keywordConfig`, `GET /api/generate`).
8. **Platform adapter.** Server code imports `env` from `cloudflare:workers`. On Vercel, webpack replaces that module with `lib/vercel-env.ts`, which exports `{ ...process.env, DB: postgresDatabase }`. `postgresDatabase` implements just enough of the D1 API (`prepare/bind/all/first/run/batch`) and rewrites the SQLite dialect to PostgreSQL (`lib/postgres-d1.ts`).

### 1.4 How the pieces interact

| From → To | Mechanism | Examples |
|---|---|---|
| Browser → Next.js API | `fetch` JSON, same origin; auth via headers (local) or cookie (Vercel) | `GET/PUT /api/workspace`, `POST /api/discover` |
| Browser → sources service | `fetch` to `http://127.0.0.1:5188` (CORS-allowed origins `127.0.0.1:5187` and `localhost:5187`) | `/health`, `/count`, `/search`, `/enrich`, `/check-email`, `/lookup`, `/update` |
| Next.js API → database | D1 prepared statements / `db.batch()` (Postgres shim on Vercel) | all `lib/*-store.ts` |
| Next.js API → public data | server-side `fetch` with retries and time budgets | Overpass, Wikidata SPARQL, Nominatim |
| Next.js API → keyed APIs | server-side `fetch`, keys from env, never sent to the browser (except the Google **browser** key and a short-lived Apple JWT for map display) | OpenAI Responses, Google Places, Apple Maps Server API, Meta Graph, Brave |
| Sources service → disk | DuckDB `read_parquet()` on files listed in `data/*/manifest.json` | `sources/overture.ts` |
| Extract scripts → Overture / Hugging Face | DuckDB `httpfs` over S3 / HF | `scripts/overture-extract.mjs`, `scripts/fsq-extract.mjs` |

---

### 2. Project structure

Only tracked, meaningful paths are listed. `components/ui/` holds about 50 vendored shadcn components and is not described file by file.

```
app/                         Next.js App Router: pages, API routes, React client components
  page.tsx                   Server component: requireChatGPTUser("/") then <LeadGenApp/>
  layout.tsx                 <html>, global CSS imports, metadata
  login/page.tsx             Password form (Vercel mode only) → POST /api/owner-session
  signout-with-chatgpt/route.ts  Clears the owner cookie (Vercel). Locally the Vite plugin handles this path.
  chatgpt-auth.ts            getChatGPTUser(): identity from oai-* headers or owner cookie
  api/
    workspace/route.ts       GET load / PUT save the whole workspace (diffed leads)
    discover/route.ts        Gloss/general discovery steps (plan, regions, step)
    project-discover/route.ts  Lead-project discovery (plan, country, subareas, osm, osm-ids, wikidata)
    projects/route.ts        Ledger (deliver/undo batch), do-not-contact list; GET deliveries/events/suppression
    export/route.ts          Campaign XLSX
    project-export/route.ts  Lead-project batch or master XLSX
    generate/route.ts        Markets/drafts: OpenAI when configured, otherwise rule-based templates
    places/route.ts          Places Discovery (11 actions)
    places/instagram/route.ts         Instagram Business Discovery lookup + status
    places/instagram/search/route.ts  Brave keyword search for Instagram profiles + status
    owner-session/route.ts   Vercel-only password sign-in → signed cookie
  leadgen-app.tsx            THE client shell: state, load/save, discovery orchestration, routing, ledger calls
  dashboard.tsx, campaigns.tsx, leads.tsx, creators.tsx, outreach.tsx, follow-ups.tsx, insights.tsx
  discovery-panel.tsx        Discovery status/report for a campaign
  projects.tsx, project-wizard.tsx, project-details.tsx, project-parts.tsx,
  project-quality.tsx, project-outreach.tsx, project-map.tsx, project-outcomes.tsx
  lead-actions.tsx, lead-outcome.tsx   Per-lead send/reply/status controls for projects
  places-discovery.tsx, places-map.tsx, instagram-discovery.tsx, instagram-keyword-search.tsx
  ui.tsx                     Small shared widgets, download(), campaignExcelUrl()
  *.css                      Six stylesheets layered for the visual theme

lib/                         Domain logic (mostly pure) and server stores
  leadgen.ts                 Core zod schemas (Workspace, Campaign, Lead, Draft), stages, CSV, dedupe, rule-based fit
  gloss.ts                   Gloss audiences, creator scoring, Gloss drafts, creator CSV import/export
  project-schema.ts          Lead-project schemas (segments, tiers, delivery state, outreach, events, suppression)
  project.ts                 Lead-project validation helpers, newCustomCampaign(), projectLead()
  workspace-store.ts         D1 load/save with revision + write-token guard
  project-store.ts           Deliveries, contact events, suppression; deliverBatch/undoBatch
  places-store.ts            Places runs/searches/contacts/handoff/audit
  places.ts, places-providers.ts  Places schemas, OSM/Google/Apple providers, quota reservation
  instagram.ts, instagram-keyword.ts  Meta Business Discovery and Brave search, quotas and cooldowns
  discovery-engine.ts        Pure: Overpass/SPARQL query builders, mappers, plan(), mergeDiscovered()
  discovery-net.ts           Network: overpassFrom() with mirror failover, sparql(), resolveGeo(), runStep()
  discovery-run.ts           Browser orchestrator for Gloss/general discovery
  discovery.ts               OSM category table + a hard-coded Pune research snapshot
  project-run.ts             Browser orchestrator for lead projects: tierPlans(), topUp(), availability()
  project-net.ts             Nominatim, OSM sub-areas, Wikidata pages for projects
  project-osm.ts             Overpass QL for projects, OSM/Wikidata → project leads
  project-sources.ts         Client for the sources service; Overture row → lead
  categories.ts              Overture taxonomy, synonyms, Fuse search, OSM/Wikidata crosswalk
  dedupe.ts                  Strong/weak/near keys, geohash, mergeProjectLeads()
  allocation.ts, ledger.ts   Batch allocation across tiers and segments; the Given ledger
  project-fit.ts             100-point project fit score
  outcomes.ts                Outreach statuses, markSent/logReply, funnel, insights
  templates.ts               Placeholder template engine, starter templates, batch drafts
  project-checks.ts          Email/website checks and stale re-check orchestration
  suppression.ts, phone.ts   Do-not-contact list and phone normalisation
  xlsx.ts, campaign-export.ts, project-export.ts   XLSX writer and workbooks
  owner-auth.ts, postgres-d1.ts, vercel-env.ts, server-store.ts   Platform glue
  india-pin.ts, map-markers.ts, lead-filters.ts, follower-range.ts, utils.ts
  overture-taxonomy.json, category-synonyms.json, category-crosswalk.json, countries.json

sources/                     Local "sources service" (Node HTTP server on 127.0.0.1:5188)
  server.ts                  Router, CORS, error mapping
  overture.ts                DuckDB SQL for count/search/lookup over Parquet extracts
  enrich.ts                  Website contact-page reader (robots.txt, SSRF guard, rate limit)
  checks.ts                  Email MX and website HEAD/GET checks
  update.ts                  Spawns scripts/overture-extract.mjs for newer releases

db/schema.ts                 Drizzle schema (source of drizzle/*.sql)
drizzle/                     SQL migrations 0000–0004 + snapshots
deployment/postgres-schema.sql  Hand-ported Postgres schema + compatibility SQL functions
scripts/                     Dev/build wrappers, migrations, data extraction, exports, Vercel helpers
build/sites-vite-plugin.ts   Vendored OpenAI "Sites" Vite plugin: local mock sign-in, build copy step
tests/                       node:test suites and the Miniflare worker smoke test
.openai/hosting.json         Declares D1 binding "DB" for the original Sites hosting
vercel.json, .vercelignore, certs/supabase-ca.crt   Vercel deployment
```

#### 2.1 Module dependency graph (server and domain)

```mermaid
flowchart TD
  routes["app/api/*/route.ts"] --> auth["app/chatgpt-auth.ts"]
  routes --> ss["lib/server-store.ts (database(), sameOrigin())"]
  routes --> ws["lib/workspace-store.ts"]
  routes --> ps["lib/project-store.ts"]
  routes --> pls["lib/places-store.ts"]
  routes --> dn["lib/discovery-net.ts"]
  routes --> pn["lib/project-net.ts"]
  routes --> ig["lib/instagram*.ts"]
  routes --> exp["lib/*-export.ts → lib/xlsx.ts"]
  ws --> lg["lib/leadgen.ts"] --> psch["lib/project-schema.ts"]
  ws --> gl["lib/gloss.ts"]
  ps --> ws
  ps --> led["lib/ledger.ts"] --> alloc["lib/allocation.ts"]
  ps --> sup["lib/suppression.ts"] --> ph["lib/phone.ts"]
  pls --> ws
  pls --> ps
  pls --> prov["lib/places-providers.ts"] --> pl["lib/places.ts"]
  dn --> de["lib/discovery-engine.ts"] --> disc["lib/discovery.ts"]
  pn --> dn
  pn --> posm["lib/project-osm.ts"]
  auth --> oa["lib/owner-auth.ts"]
  ss -. "cloudflare:workers (Vercel: lib/vercel-env.ts)" .-> pg["lib/postgres-d1.ts"]
```

#### 2.2 Client module graph

`app/leadgen-app.tsx` is the hub. It imports every page component and passes callbacks (`save`, `discover`, `runProjectDiscovery`, `generateBatch`, and others) down as props. Page components do **not** call `/api/workspace` themselves. They build the next `Workspace` object and call the `save()` prop. The exceptions are self-contained modules that fetch their own APIs:

- `MarketBuilder` (`app/campaigns.tsx`) and `Outreach` (`app/outreach.tsx`) call `/api/generate`.
- `PlacesDiscovery`, `PlacesMap`, `InstagramDiscovery` and `InstagramKeywordSearch` call `/api/places*`.

Browser-side orchestrators (`lib/discovery-run.ts`, `lib/project-run.ts`, `lib/project-checks.ts`) are plain modules. They take `call`/`discover`/`sources` functions as dependencies, which `leadgen-app.tsx` binds to `fetch`.


---

## Part 2: Backend deep dive

The backend has two independent servers:

1. The **application server**: Next.js App Router route handlers in `app/api/**/route.ts`, run by Vinext inside a Cloudflare Worker (Miniflare locally) or by Next.js on Vercel.
2. The **sources service**: a plain Node `http` server in `sources/server.ts`, bound to `127.0.0.1:5188`, that runs DuckDB over local Parquet files.

There is no controller/service class hierarchy. Each route file is the controller. It validates input with zod and calls functions in `lib/*` (services and repositories), which take an explicit `db: D1Database` and `owner: string`.

---

### 2.1 Request lifecycle (application server)

```mermaid
sequenceDiagram
  participant B as Browser
  participant V as Vite dev middleware<br/>(sites-vite-plugin, local only)
  participant W as Worker / Next runtime
  participant R as route.ts handler
  participant L as lib/*-store.ts
  participant D as D1 / Postgres
  B->>V: fetch("/api/workspace", {method:"PUT", body})
  V->>V: strip any incoming oai-authenticated-user-* headers
  V->>V: if loopback host+socket and cookie __sites_local_auth=1 → inject oai-authenticated-user-{id,email,full-name}
  V->>W: forward request
  W->>R: PUT(req)
  R->>R: getChatGPTUser() → 401 if null
  R->>R: sameOrigin(req) → 403 if Origin host ≠ Host
  R->>R: req.text(); size cap → 413
  R->>R: JSON.parse → 400 on SyntaxError; zod safeParse → 400
  R->>L: saveWorkspace(database(), user.userId, body)
  L->>D: SELECT …; db.batch([UPDATE workspaces … WHERE revision=?, INSERT/DELETE … WHERE EXISTS(write_token)])
  D-->>L: results[0].meta.changes
  L-->>R: {revision} or {error,status}
  R-->>B: Response.json(…, {headers:{"Cache-Control":"no-store"}})
```

Steps common to all route handlers:

| Step | Code | Behaviour |
|---|---|---|
| Authentication | `getChatGPTUser()` (`app/chatgpt-auth.ts:20-45`) | `401 {"error":"Sign in required."}` when no identity |
| CSRF/origin check (mutations only) | `sameOrigin(req)` (`lib/server-store.ts:6-11`) | passes when there is **no** `Origin` header, or when `new URL(origin).host === Host`. Otherwise `403`. |
| Body size cap | `raw.length > N` per route | `413`. Caps: discover / generate / project-discover 40 kB, workspace PUT 60 MB (and the document without leads ≤ 1.5 MB), projects POST 6 MB, places 100 kB, instagram routes 2 kB, owner-session 2 kB |
| JSON parse | `JSON.parse(raw)` inside `try` | `SyntaxError` → `400 "Invalid JSON request."` |
| Schema validation | zod `safeParse` with `z.discriminatedUnion("action", …)` for multi-action routes | `400` with a generic or first-issue message |
| Business rules | inside `lib/*` | domain errors return `{error, status}` objects (workspace, ledger) or throw `PlacesError(message, status)` (places, Instagram) |
| Error mapping | `catch` at the end of each handler | unknown errors → `503` (stores) or `502` (discovery: the message from the upstream source is passed through) |
| Caching | every JSON response sets `Cache-Control: no-store`; export routes set `force-dynamic` | |

There is **no middleware file** (`middleware.ts` does not exist). Cross-cutting concerns are repeated at the top of each handler. Locally, the only "middleware" is the Vite dev-server middleware from `build/sites-vite-plugin.ts`.

### 2.2 Authentication

There are two mutually exclusive modes, chosen by `process.env.LEADGEN_HOSTING`.

#### Local / Sites mode (default)

- `getChatGPTUser()` reads the headers `oai-authenticated-user-id`, `oai-authenticated-user-email` and optionally `-full-name` (percent-encoded). In the original OpenAI "Sites" hosting, an authenticating gateway sets these.
- In local dev, `build/sites-vite-plugin.ts` emulates that gateway:
  - It **always deletes** any client-supplied `oai-authenticated-user-*` header (prevents spoofing).
  - It handles `GET /signin-with-chatgpt?return_to=…`: sets cookie `__sites_local_auth=1` (HttpOnly, SameSite=Lax) and redirects to `return_to` (sanitised by `safeReturn`).
  - On other requests, if the host is `localhost`/`127.0.0.1`/`::1` **and** the TCP peer is loopback **and** the cookie is exactly `1`, it injects the fixed identity `local_seedy` / `seedy@sites.test` / `Seedy`.
  - `/signout-with-chatgpt` clears the cookie; `/callback` returns 501.
- `app/page.tsx` calls `requireChatGPTUser("/")`, which redirects to `/signin-with-chatgpt?return_to=/` when there is no user. Locally that sets the cookie and bounces straight back, so sign-in is invisible.
- The workspace owner key in every table is therefore `local_seedy` for local data. `scripts/migrate-workspace-postgres.mjs` rewrites that to `leadgen-owner` when copying to Postgres.

#### Vercel mode (`LEADGEN_HOSTING=vercel`)

- **Sign-in:** `app/login/page.tsx` is a plain HTML form that POSTs `password` to `/api/owner-session`.
- `POST /api/owner-session` (`app/api/owner-session/route.ts`):
  1. Requires `Origin` host == `Host` (403 otherwise). Requires `LEADGEN_LOGIN_PASSWORD` and `LEADGEN_SESSION_SECRET` (503 otherwise).
  2. Rate limiting: key = `HMAC-SHA256(session_secret, client IP)` (IP from `x-vercel-forwarded-for` or `x-forwarded-for`). It upserts into `leadgen.login_attempts` with a 15-minute window. More than 10 attempts → 429.
  3. Compares the password with `equalSecret()`: HMAC both values with a fixed key, then `timingSafeEqual`, so the comparison is constant time regardless of length.
  4. On success, it deletes the attempt row and sets cookie `leadgen_owner_session = "<expiryMs>.<base64url HMAC(secret, expiryMs)>"` (HttpOnly, SameSite=Lax, Secure in production, 7 days). It redirects 303 to `/`.
- `getChatGPTUser()` validates that cookie with `validOwnerSession()` (expiry in the future, HMAC matches) and returns the fixed user `{userId:"leadgen-owner", displayName:"Rini"}`.
- Sign-out: `GET /signout-with-chatgpt` deletes the cookie and redirects to `/login`.
- Sessions are stateless. The only way to revoke them is to rotate `LEADGEN_SESSION_SECRET`.

### 2.3 Authorization

Authorization is **row ownership only**. Every query includes `WHERE owner = ?` bound to `user.userId`. Primary keys are composite `(owner, id)`, so ids from another user cannot collide or be read. There are no roles. Exceptions:

- `places_quota` and `places_cache` are **installation-wide** (no `owner` column). Quotas for Google/Apple/OSM/Instagram/Brave are shared by all users on purpose, to stay under provider allowances.
- The sources service has **no authentication**. It relies on binding to loopback and an Origin allow-list (`sources/server.ts:62-71`). Requests without an `Origin` header (CLI tools) are accepted.

### 2.4 Validation layer

All persisted shapes are zod schemas, and the same schemas run on the client and the server:

- `stateSchema`, `campaignSchema`, `leadSchema`, `draftSchema`, `glossSchema`, `marketSchema`, `reportSchema` in `lib/leadgen.ts`
- `customProjectSchema`, `customLeadSchema`, `deliverySchema`, `contactEventSchema`, `suppressionSchema`, `templateSchema` in `lib/project-schema.ts`
- `searchSchema`, `contactSchema` (with `superRefine` evidence rules) in `lib/places.ts`
- `instagramLookup`, `instagramKeywordSchema` in `lib/instagram*.ts`
- Sources service: `querySchema`, `searchSchema`, `lookupSchema` (`sources/overture.ts`), `enrichSchema`, `emailCheckSchema`, `websiteCheckSchema`, `updateSchema`

Limits are encoded in the schemas: string lengths (`short` = 300, `text` = 10,000), max 200 campaigns, 200,000 leads, 2,000 drafts, 100 templates, 500 history entries per lead, and so on.

Cross-record **business validation** happens in `saveWorkspace()` (`lib/workspace-store.ts:157-201`):

- no duplicate campaign/lead/draft/template ids;
- every upserted lead belongs to a campaign in the saved document;
- leads already stored (not removed or upserted) must still point at an existing campaign;
- every draft must reference a lead that will exist after the save;
- `glossLeadError()`: creator leads only in Gloss campaigns; Creator Partners campaigns accept only creator leads; the partnership type must fit the audience;
- `lead.project` is allowed only in campaigns that have `custom`;
- a campaign cannot be both custom and Gloss;
- contact events must belong to a lead in a custom project;
- if a campaign's `audience` changed, every stored lead of that campaign is re-checked against the Gloss rules.

### 2.5 Services and persistence functions

#### `lib/workspace-store.ts`

| Function | What it does | SQL |
|---|---|---|
| `loadWorkspace(db, owner)` | Creates the row if missing; reads document and revision; **one-time migration**: if the stored document still has an embedded `leads` array (pre-`0001`), commits them into `leads` and recurses; reads all leads; `stateSchema.safeParse` (upgrades defaults in memory) | `INSERT OR IGNORE INTO workspaces …`; `SELECT data, revision FROM workspaces WHERE owner=?`; `SELECT data FROM leads WHERE owner=? ORDER BY rowid` |
| `loadDocument(db, owner)` | Document only (no leads); parse failure → empty workspace | `SELECT data FROM workspaces WHERE owner=?` |
| `loadLeads(db, owner, campaignId?)` | All leads or one campaign's leads | `SELECT data FROM leads WHERE owner=? [AND campaign_id=?] ORDER BY rowid` |
| `saveWorkspace(db, owner, body)` | Validation (§2.4), then `commit()` | `SELECT id, campaign_id FROM leads WHERE owner=?`, `SELECT data FROM workspaces…` |
| `commit()` (private) | One `db.batch` (see below) | |
| `chunkJson(items)` | Splits arrays into JSON strings of ≤ 800 kB, because D1 limits a bound string to about 2 MB | |
| `suppressionStatements()` | Bulk `INSERT OR IGNORE`/`DELETE` on `suppression` using `json_each(?2)` | |

**The commit batch** (`lib/workspace-store.ts:76-121`). It runs atomically, because D1 `batch()` is a transaction:

```sql
-- 1. the revision gate; sets a fresh token
UPDATE workspaces SET data = ?, revision = revision + 1, write_token = ? WHERE owner = ? AND revision = ?;
-- 2. upserts, one statement per ≤800 kB chunk, only if this save won
INSERT INTO leads (owner, id, campaign_id, data)
  SELECT ?1, json_extract(value,'$.id'), json_extract(value,'$.campaignId'), value FROM json_each(?2)
  WHERE EXISTS (SELECT 1 FROM workspaces WHERE owner = ?1 AND write_token = ?3)
ON CONFLICT(owner, id) DO UPDATE SET campaign_id = excluded.campaign_id,
  data = CASE WHEN json_type(leads.data,'$.project.delivery') IS NOT NULL AND json_type(excluded.data,'$.project') IS NOT NULL
         THEN json_set(excluded.data,'$.project.delivery', json(json_extract(leads.data,'$.project.delivery')))
         ELSE excluded.data END;
-- 3. deletes, 4. contact_events inserts, 5. suppression add/remove: all with the same EXISTS(write_token) guard
```

The `CASE` in step 2 is a key invariant. **A workspace save can never change a lead's delivery state** (Given / batch). Only the ledger endpoints can. The server keeps the stored `$.project.delivery` and grafts it onto the incoming JSON.

`commit()` returns `results[0].meta.changes > 0`. If it is false (a stale revision), `saveWorkspace` returns `409 "This workspace changed in another tab…"`.

#### `lib/project-store.ts`

| Function | Purpose |
|---|---|
| `loadDeliveries / loadEvents / loadSuppression` | Typed reads of `deliveries`, `contact_events`, `suppression` (optionally per campaign) |
| `guarded(db, owner, revision, build)` | Same revision/write-token pattern as `commit()`, but bumps the revision without touching `data` |
| `deliverBatch(db, owner, campaignId, size, revision)` | Loads document, campaign leads, deliveries and suppression; `seq = max(seq)+1`; `planDelivery()` (pure, `lib/ledger.ts`); batch of `UPDATE leads SET data=json_set(data,'$.project.delivery',json(?2)) WHERE … AND json_extract(data,'$.project.delivery.status')='available' AND <won>` + `INSERT INTO deliveries … WHERE <won>` |
| `undoBatch(...)` | `undoError()` (latest batch only, no outreach recorded); resets those leads to `available` and `DELETE FROM deliveries` under the guard |
| `changeSuppression(db, owner, add, remove)` | Unguarded batch of `suppressionStatements`, then returns the full list |

#### `lib/places-store.ts`

Runs, searches, contacts, links and audit for Places Discovery. Optimistic concurrency here is **per contact** (`places_contacts.version`), not per workspace. `handoff()` reuses `loadWorkspace` + `saveWorkspace` to add a lead, so it takes part in the workspace revision check. Details are in [Part 5 §F14](#f14-places-discovery).

### 2.6 Error-handling conventions

| Layer | Convention |
|---|---|
| Stores | Return `{ error, status }` for expected failures (`saveWorkspace`, `deliverBatch`, `undoBatch`); throw only for infrastructure faults |
| Places / Instagram | `class PlacesError extends Error { status }`, mapped 1:1 to the HTTP status |
| Discovery network | `runStep()` **never throws**. Failures become a report with `status:"failed"`. `overpassFrom()` collects per-endpoint errors and throws one summarised `Error`, which the route maps to `502` with that message. |
| Sources service | `ZodError` → 400 with the first five issues; `SyntaxError` → 400; errors with a `.status` (for example missing extract = 404, update already running = 409) keep it; else 500 |
| Client | `fetch` wrappers throw `Error(d.error)`; UI shows `sonner` toasts. `save()` sets a page-level error banner with a "Reload saved data" button. |
| Logging | `console.error` with a short label in stores/exports only. No request ids and no structured logging. |

### 2.7 Concurrency and consistency

- **Cross-tab safety:** revision check (409 on conflict). The client does not auto-merge; the user reloads.
- **In-tab serialisation:** `lock` ref in `leadgen-app.tsx` allows one `save()` or ledger call at a time. `discoveryLock` allows one discovery run at a time.
- **Ledger atomicity:** delivering a batch is one batch transaction gated by the revision, so two tabs cannot double-deliver.
- **Quota races:** `UPDATE places_quota SET used=used+1 WHERE … AND used < cap RETURNING used` is a single conditional statement, so concurrent reservations cannot exceed the cap.
- **Idempotency:** Places runs (`INSERT OR IGNORE INTO places_runs` with a client UUID, then `UPDATE … WHERE status='Ready'` to claim), Instagram and Brave lookups (`INSERT OR IGNORE INTO places_requests` with the client UUID; a duplicate → 409).
- **Sources service:** one shared DuckDB connection per extract directory. Queries run strictly one after another through a promise queue (`Overture.run`, `sources/overture.ts:205-213`).

### 2.8 Internal communication

There is no message queue, worker pool, cron or background job:

- "Automatic daily refresh" of Gloss campaigns is a `useEffect` in the browser (`leadgen-app.tsx:495-512`). It runs once per page load for campaigns whose `discovery.lastRunAt` is older than `autoRefreshDays`.
- The Overture updater spawns a child process (`sources/update.ts`) and keeps its state in memory. The UI polls `GET /update/status`.
- Module-level in-memory state that matters: `lastNominatim` (1 request/second throttle, `lib/project-net.ts:19`), `appleAccess` token cache (`lib/places-providers.ts`), enrichment per-domain timers and robots cache (per `createEnricher()` instance), and the MX result cache in `createChecks()`.

### 2.9 The Postgres shim (`lib/postgres-d1.ts`)

The shim lets the D1-style stores run unchanged on Vercel:

- `postgresDatabase.prepare(sql)` returns a `Statement` with `bind/all/first/run`. `batch(statements)` runs them in **one transaction** (`BEGIN … COMMIT`, `ROLLBACK` on error), matching D1 semantics.
- Each transaction runs `SET LOCAL search_path = leadgen, pg_catalog` (or an isolated `leadgen_test_<hex>` schema under `NODE_ENV=test`) and `statement_timeout = '30s'`.
- `postgresSQL()` rewrites the dialect with regexes:
  - `?` / `?N` → `$N` (it skips string literals and `--` comments);
  - `WHERE 1` → `WHERE TRUE`;
  - `json(` → `jsonb(`;
  - casts `json_extract(value,'$.templateVersion')` to integer;
  - `INSERT OR IGNORE` → `INSERT … ON CONFLICT DO NOTHING` (placed before `RETURNING`).
- The SQLite JSON functions the stores use (`json_extract`, `json_type`, `json`, `json_set`, `json_each`) are provided as SQL functions in the `leadgen` schema (`deployment/postgres-schema.sql`). `rowid` is emulated with an identity column on every table.
- TLS is verified against `certs/supabase-ca.crt`. The pool has max 3 connections, a 10 s connect timeout and a 10 s idle timeout.

---

### 2.10 Sources service internals (`sources/server.ts`)

- `sourcesServer(options)` builds two `Overture` instances, one on `data/overture` and one on `data/foursquare` (the Foursquare extract is reshaped into the same column layout). `from(body)` picks one with `body.source === "foursquare"`.
- Routing table: POST `/count`, `/search`, `/lookup`, `/enrich`, `/check-email`, `/check-website`, `/update`; GET `/health`, `/update/status`, `/update/latest`.
- CORS: if `Origin` is present and not in the allow-list → 403. Otherwise it echoes `Access-Control-Allow-Origin` and adds `Access-Control-Allow-Private-Network: true`, which Chrome's Private Network Access needs so a page can call a loopback service. `OPTIONS` → 204.
- `LEADGEN_ORIGINS` (comma-separated) adds allowed origins, for example when the app runs on another port.
- The body limit is 2 MB (`readBody`).

See [Part 4](#b-sources-service-http1270015188) for each route and [Part 6](#62-overture--foursquare-queries-duckdb) for the SQL.


---

## Part 3: Database architecture

### 3.1 Engines and sources of truth

| Environment | Engine | Location | Schema source |
|---|---|---|---|
| Local dev | Cloudflare D1 (SQLite) emulated by Miniflare | `.wrangler/state/v3/d1/…sqlite` | `drizzle/0000–0004*.sql`, applied by `npm run db:migrate` (`scripts/migrate-local.mjs` → `wrangler d1 migrations apply DB --local`) |
| Sites / Cloudflare | D1 binding `DB` | managed | same migrations (copied into `dist/.openai/drizzle` at build by `build/sites-vite-plugin.ts`) |
| Vercel | PostgreSQL (Supabase), schema `leadgen` | managed | `deployment/postgres-schema.sql`, a manual port that is **not** generated from the Drizzle files |
| Local place data | Parquet files read by DuckDB | `data/overture/<release>/<CC>.parquet`, `data/foursquare/<release>/<CC>.parquet` + `manifest.json` | `scripts/overture-extract.mjs`, `scripts/fsq-extract.mjs` |

`db/schema.ts` is the Drizzle definition the migrations were generated from. At runtime the app uses **raw SQL** through the D1 API. Drizzle ORM is not used for queries.

### 3.2 Data model philosophy

- **Owner-partitioned.** Every user table has `owner TEXT` in its primary key.
- **JSON documents with virtual indexes.** Campaigns, drafts, templates and the profile live inside one JSON blob (`workspaces.data`). Each lead is a JSON blob (`leads.data`). Lead-project fields that need querying are exposed as **generated virtual columns** over `json_extract(data, '$.project.…')`. They are never written directly, so they can never drift from the JSON.
- **No foreign keys.** Relationships (lead→campaign, delivery→campaign, event→lead, link→lead) are enforced in application code (`saveWorkspace`, `deliverBatch`, `handoff`). SQLite FK constraints are not declared.
- **Timestamps** are ISO-8601 strings (`TEXT`). `places_cache.expires` is epoch milliseconds (`INTEGER`). The Instagram pause is epoch seconds stored in `places_quota.used`.

### 3.3 Tables

#### `workspaces`: one row per user

| Column | Type | Constraints | Meaning |
|---|---|---|---|
| `owner` | text | **PK** | user id (`local_seedy` locally, `leadgen-owner` on Vercel) |
| `data` | text | NOT NULL | JSON `Workspace` **without** leads: `{profile, campaigns[], drafts[], templates[], customTemplates?[], leads: []}` |
| `revision` | integer | NOT NULL DEFAULT 0 | optimistic-concurrency counter |
| `write_token` | text | NOT NULL DEFAULT '' (added in 0001) | UUID of the save that produced the current revision |

What lives inside `data.campaigns[]` (zod `campaignSchema`): `id, name, description, website, location, radius, customer, price, goal, channels[], markets[] (name, reason, needs, positioning, search, score), status (Active/Paused/Archived), createdAt, demo, theme, audience (General / Creator Partners / Professional Prospects), gloss?, discovery? {autoRefreshDays, lastRunAt, lastReport[]}, custom? (lead project; see below)`.

`custom` (zod `customProjectSchema`) holds: `segments[] {id,label,include[],exclude[],categories[]}, tiers[], split[], mode (split|nearest), countries[], localityKm, cityKm, enrich, sender{…}, templates[], followUpDays, noResponseDays, base{locality,city,state,country}, geo{…resolved OSM/Wikidata ids, stateCode, stateBbox}, pool{ "<tier>|<seg>|<src>|<cc>|<sig>": {cursor, exhausted, fetched} }, lastRunAt, lastReport[]`.

#### `leads`: one row per lead

| Column | Type | Constraints / origin |
|---|---|---|
| `owner` | text | PK part |
| `id` | text | PK part (UUID, or `places-<contactId>-<campaignId>` for Places handoffs) |
| `campaign_id` | text | NOT NULL; logical reference to `workspaces.data.campaigns[].id` |
| `data` | text | NOT NULL; JSON `Lead` (zod `leadSchema`) |
| `project_kind` | text | VIRTUAL `json_extract(data,'$.project.kind')` |
| `segment_id` | text | VIRTUAL `$.project.segmentId` |
| `tier` | text | VIRTUAL `$.project.tier` |
| `country` | text | VIRTUAL `$.project.country` |
| `distance_km` | real | VIRTUAL `$.project.distanceKm` |
| `dedupe_key` | text | VIRTUAL `$.project.dedupeKey` |
| `delivery_status` | text | VIRTUAL `$.project.delivery.status` (`available` / `given`) |
| `delivery_id` | text | VIRTUAL `$.project.delivery.id` |
| `given_at` | text | VIRTUAL `$.project.delivery.givenAt` |
| `source_ids` | text | VIRTUAL `$.project.sourceIds` (JSON array text) |
| `website_status` | text | VIRTUAL `$.project.websiteStatus` |
| `email_check` | text | VIRTUAL `$.project.emailCheck` |
| `phone_type` | text | VIRTUAL `$.project.phoneType` |
| `outreach_status` | text | VIRTUAL `$.project.outreach.status` |
| `last_contacted_at` | text | VIRTUAL `$.project.outreach.lastContactedAt` |
| `replied_at` | text | VIRTUAL `$.project.outreach.repliedAt` |

Indexes:

- `leads_owner_campaign (owner, campaign_id)`
- `leads_delivery (owner, campaign_id, delivery_status, tier)`
- `leads_outreach (owner, campaign_id, outreach_status)`
- **UNIQUE** `leads_dedupe (owner, campaign_id, dedupe_key) WHERE dedupe_key IS NOT NULL`. This is a database-level guarantee that a project never stores two leads from the same first source record.

In Postgres these are `GENERATED ALWAYS AS (data::jsonb #>> '{project,…}') STORED` and `rowid bigint GENERATED ALWAYS AS IDENTITY` is added.

Lead JSON fields (zod `leadSchema`): `id, campaignId, name, industry, location, website, email, phone, source, sourceLabel, discoveredAt, score (0–100), reason, missing, stage (New/Shortlisted/Contacted/Replied/Interested/Converted/Lost), notes, tags, followUp, contactedAt, demo, history[{at,event}] (≤500), kind (business|creator), creator?{profession, platform, instagram, instagramUrl, tiktokUrl, youtubeUrl, linkedinUrl, facebookUrl, followers, engagement, partnership, photoUrl, verifiedAt}, checkedAt, sourceVerifiedAt, scope, project?`.

`project` (zod `customLeadSchema`): `kind:"custom", segmentId, tier, categories[], address, locality, city, region, country, lat, lon, distanceKm, dedupeKey, sourceIds[] ("ov:<gers>", "fsq:<id>", "osm:node/1", "wd:Q…"), sources[{name,url,id}], confidence, phoneE164, phoneType, websiteStatus, emailCheck, provenance{field→page URL, enrichedAt}, delivery{status,id,givenAt,batch}, outreach{status,lastContactedAt,repliedAt,channel,templateId,templateVersion,followUpStep}, drafts{channel→{subject,body}}`.

#### `deliveries`: the "Given" ledger (one row per batch)

| Column | Type | Constraints |
|---|---|---|
| `owner`, `id` | text | **PK (owner, id)** |
| `campaign_id` | text | NOT NULL |
| `seq` | integer | NOT NULL; **UNIQUE (owner, campaign_id, seq)** |
| `requested` | integer | requested batch size (50/100/250/500/1000/2500/5000) |
| `mode` | text | `split` / `nearest` |
| `planned` | text | JSON `{tier: n}` |
| `actual` | text | JSON `{tiers:{tier:n}, segments:{segId:n}}` |
| `notes` | text | JSON string array (spill-over and exhaustion notes) |
| `delivered` | integer | leads actually handed out |
| `suppressed` | integer | DEFAULT 0; pool leads skipped by do-not-contact |
| `created_at`, `filename` | text | the workbook name, for example `project-batch-3-2026-11-02.xlsx` |

#### `contact_events`: outreach log (manual)

| Column | Type | Notes |
|---|---|---|
| `owner`, `id` | text | **PK** |
| `campaign_id`, `lead_id` | text | logical refs |
| `channel` | text | WhatsApp, Email, Instagram DM, Call script, Follow-up 1/2, … |
| `template_id` | text NULL | |
| `template_version` | integer NULL | |
| `direction` | text | `outbound` / `reply` |
| `note` | text | DEFAULT '' |
| `created_at` | text | |

Indexes: `contact_events_lead (owner, lead_id, created_at)`, `contact_events_campaign (owner, campaign_id, created_at)`. Rows are only ever inserted (`INSERT OR IGNORE`). There is no update or delete path.

#### `suppression`: workspace-wide do-not-contact list

| Column | Notes |
|---|---|
| `owner`, `id` | **PK** |
| `kind` | `phone` / `email` / `domain` / `handle` / `name` |
| `value` | normalised (E.164, lower-case email, registrable domain, IG handle, normalised name) |
| `reason`, `origin` (`manual` / `csv` / `do-not-contact`), `created_at` | |

**UNIQUE** `suppression_value (owner, kind, value)`, so duplicates are ignored on insert.

#### Places Discovery tables (migration 0003/0004)

| Table | PK | Columns | Purpose |
|---|---|---|---|
| `places_searches` | (owner, id) | `data` JSON `PlaceSearch` | saved search definitions (≤100 per owner, enforced in code) |
| `places_runs` | (owner, id) | `search` JSON, `status` (Ready/Running/Complete/Partial/Empty/Failed/Cancelled/Interrupted/Rate limited/Paused by limit), `count`, `message`, `results` JSON (OSM only; Google/Apple never stored), `created_at`, `updated_at` | one row per executed search |
| `places_contacts` | (owner, id) | `version` (optimistic lock), `data` JSON `PlaceContact` with per-field evidence | reviewed contacts (≤1000 per owner) |
| `places_links` | (owner, contact_id, campaign_id) | `lead_id` | which lead a contact became in which campaign |
| `places_audit` | (owner, id) | `action`, `subject`, `at` | audit trail (pruned after 90 days) |
| `places_quota` | (meter, period) | `used` | **installation-wide** counters. Meters: `osm`, `google`, `apple`, `instagram`, `instagram-hour`, `instagram-keyword`, and the special row `('instagram-pause','until')` holding an epoch-seconds pause deadline |
| `places_requests` | (owner, id) | `meter`, `period`, `at`, `operation` (0004) | per-request ledger; also the idempotency key for Instagram/Brave |
| `places_cache` | `key` | `data`, `expires` (ms) | 24-hour cache of area lookups (`places-area:<query>`) |

#### Postgres-only: `leadgen.login_attempts`

`key TEXT PK` (HMAC of IP), `attempts INTEGER`, `expires TIMESTAMPTZ`. Used by `/api/owner-session`. Postgres also enables **row-level security** on every table and revokes all privileges from `PUBLIC`, `anon` and `authenticated`. Only the service connection string (which bypasses RLS as the owner role) can read the data, and Supabase's auto-generated REST API cannot.

### 3.4 ER diagram

Solid lines are logical relationships enforced in application code (no SQL FKs). Campaigns are not a table: they live inside `workspaces.data`.

```mermaid
erDiagram
  WORKSPACES ||--o{ CAMPAIGN_JSON : "data.campaigns[] (embedded)"
  WORKSPACES ||--o{ DRAFT_JSON : "data.drafts[] (embedded)"
  WORKSPACES ||--o{ TEMPLATE_JSON : "data.templates[] / customTemplates[]"
  CAMPAIGN_JSON ||--o{ LEADS : "leads.campaign_id"
  DRAFT_JSON }o--|| LEADS : "draft.leadId"
  CAMPAIGN_JSON ||--o{ DELIVERIES : "deliveries.campaign_id"
  DELIVERIES ||--o{ LEADS : "leads.delivery_id (virtual)"
  LEADS ||--o{ CONTACT_EVENTS : "contact_events.lead_id"
  CAMPAIGN_JSON ||--o{ CONTACT_EVENTS : "contact_events.campaign_id"
  WORKSPACES ||--o{ SUPPRESSION : "owner"
  WORKSPACES ||--o{ PLACES_SEARCHES : "owner"
  WORKSPACES ||--o{ PLACES_RUNS : "owner"
  PLACES_RUNS ||--o{ PLACES_CONTACTS : "contact.runId / resultId (JSON)"
  PLACES_CONTACTS ||--o{ PLACES_LINKS : "contact_id"
  PLACES_LINKS }o--|| LEADS : "lead_id"
  PLACES_LINKS }o--|| CAMPAIGN_JSON : "campaign_id"
  WORKSPACES ||--o{ PLACES_AUDIT : "owner"
  WORKSPACES ||--o{ PLACES_REQUESTS : "owner"
  PLACES_REQUESTS }o--|| PLACES_QUOTA : "meter + period (global)"

  WORKSPACES { text owner PK; text data; int revision; text write_token }
  LEADS { text owner PK; text id PK; text campaign_id; text data; text dedupe_key "virtual, unique per campaign"; text delivery_status "virtual"; text outreach_status "virtual" }
  DELIVERIES { text owner PK; text id PK; text campaign_id; int seq "unique per campaign"; text planned; text actual; int delivered }
  CONTACT_EVENTS { text owner PK; text id PK; text campaign_id; text lead_id; text channel; text direction; text created_at }
  SUPPRESSION { text owner PK; text id PK; text kind; text value "unique per kind" }
  PLACES_SEARCHES { text owner PK; text id PK; text data }
  PLACES_RUNS { text owner PK; text id PK; text search; text status; text results }
  PLACES_CONTACTS { text owner PK; text id PK; int version; text data }
  PLACES_LINKS { text owner PK; text contact_id PK; text campaign_id PK; text lead_id }
  PLACES_AUDIT { text owner PK; text id PK; text action; text at }
  PLACES_QUOTA { text meter PK; text period PK; int used }
  PLACES_REQUESTS { text owner PK; text id PK; text meter; text period; text operation }
  PLACES_CACHE { text key PK; text data; int expires }
  CAMPAIGN_JSON { text id; text audience; json custom }
  DRAFT_JSON { text id; text leadId; text channel }
  TEMPLATE_JSON { text id; text name }
```

### 3.5 Migrations history

| File | Change |
|---|---|
| `0000_needy_spyke.sql` | `workspaces(owner PK, data, revision)`. Originally leads were embedded in `data`. |
| `0001_lead_rows.sql` | `leads(owner,id,campaign_id,data)` + index; `workspaces.write_token`. `loadWorkspace` migrates embedded leads lazily on first load. |
| `0002_custom_projects.sql` | `contact_events`, `deliveries`, `suppression`; 16 virtual columns on `leads`; delivery/outreach indexes; unique dedupe index |
| `0003_places_discovery.sql` | eight `places_*` tables |
| `0004_places_usage_operations.sql` | `places_requests.operation` |

### 3.6 Queries by feature

| Feature | Reads | Writes |
|---|---|---|
| Load workspace | `workspaces` by owner; all `leads` by owner (ordered by rowid) | `INSERT OR IGNORE workspaces` on first visit |
| Save (any edit) | `leads(id, campaign_id)` by owner; `workspaces.data`; leads of campaigns whose audience changed | batch: `UPDATE workspaces` (revision gate) + chunked `INSERT…ON CONFLICT` / `DELETE` on `leads` + `contact_events` + `suppression` |
| Campaign XLSX | `workspaces.data`; `leads` by campaign | none |
| Project data (GET /api/projects) | `deliveries`, `contact_events`, `suppression` by owner | none |
| Deliver batch | document, campaign leads, deliveries, suppression | batch: `UPDATE workspaces` revision; `UPDATE leads SET data=json_set(…delivery…) WHERE status='available'`; `INSERT deliveries` |
| Undo batch | campaign leads, deliveries | batch: revision; `UPDATE leads` back to available; `DELETE deliveries` |
| Suppression add/remove/CSV | `suppression` | `INSERT OR IGNORE` / `DELETE` via `json_each` |
| Project XLSX | document; campaign leads; deliveries; events (master only) | none |
| Places snapshot (GET) | searches (≤100), runs (≤50), contacts (≤1000), audit (≤50), quota and requests per provider, suppression | **side-effects:** delete audit/requests older than 90 days, blank OSM results older than 30 days, mark `Running` runs older than 2 minutes as `Interrupted` |
| Places start/execute/cancel | `places_runs` | insert/claim/update run; `places_quota` reserve; `places_requests`, `places_audit` |
| Places save-contact | run (to verify OSM evidence), existing contact, count | `INSERT OR IGNORE` (v1) or `UPDATE … WHERE version=?` |
| Places handoff | contact, full workspace, links, suppression | `saveWorkspace` (one lead), `places_links` upsert, audit |
| Instagram lookup / Brave search | quota rows, pause row | claim in `places_requests`, conditional increments in `places_quota`, pause upsert, audit |
| Owner sign-in (PG) | — | upsert/delete `login_attempts` |

Lead-project discovery, outcome tracking, checks, re-checks and draft preparation do not have dedicated SQL. They change lead JSON in the browser and persist through **Save**, with contact events and suppression entries riding in the same batch.

### 3.7 Local Parquet "database" (place data)

The two extracts are read-only analytical stores, not part of the application database:

- Overture `places` rows are kept with their native nested columns: `id, names, basic_category, taxonomy{primary,hierarchy,alternates}, confidence, operating_status, addresses[], phones[], emails[], websites[], socials[], brand, sources[], bbox{xmin,xmax,ymin,ymax}`. Each file is **sorted by `round(lat,1), round(lon,1), id`** with 100k-row groups, so radius queries touch few row groups.
- Foursquare OS Places rows are reshaped into the same layout by `scripts/fsq-extract.mjs`. Its categories are mapped to Overture taxonomy ids through an override table plus `suggestCategories()`.
- `manifest.json`: `{ releases: { "<release>": { "<CC>": { file, rows, extractedAt } } } }`. `extractFor()` picks the newest release that contains the requested country.

On this machine: Overture `2026-10-21.0` for 240 countries (≈ 85.9 M places, 8.7 GB) and Foursquare `2026-10-15` for IN (1.73 M places).


---

## Part 4: API reference

Conventions for every application endpoint below:

- **Auth:** "user" means `getChatGPTUser()` must return a user. Without one: `401 {"error":"Sign in required."}` (the workspace route uses slightly different wording).
- **Origin:** "same-origin" means `sameOrigin(req)`: a missing `Origin` passes; a mismatched `Origin` host → `403 {"error":"Invalid request origin."}`.
- JSON responses carry `Cache-Control: no-store`.
- `SyntaxError` on the body → `400 {"error":"Invalid JSON request."}` (places/Instagram: `"Invalid JSON."`).

### A. Application server (Next.js routes)

#### Pages and auth routes

| Method & path | Handler | Auth | Purpose |
|---|---|---|---|
| GET `/` | `app/page.tsx` | user (redirects to sign-in otherwise) | Renders `<LeadGenApp/>` |
| GET `/login` | `app/login/page.tsx` | none | Vercel password form |
| GET `/signin-with-chatgpt?return_to=` | local: Vite middleware (`build/sites-vite-plugin.ts`) | loopback only | Sets `__sites_local_auth=1`, 302 to `return_to` |
| GET/POST `/signout-with-chatgpt` | local: Vite middleware; Vercel: `app/signout-with-chatgpt/route.ts` | none | Clears the local cookie, or deletes `leadgen_owner_session` and redirects to `/login` |
| POST `/api/owner-session` | `app/api/owner-session/route.ts` | none (Vercel only; 404 otherwise) | Form body `password=…`. Responses: 303 to `/` + cookie; 401 wrong password; 429 rate limited; 403 bad origin; 413; 503 not configured. DB: `leadgen.login_attempts` upsert/delete. |

---

#### `GET /api/workspace`

- **Handler:** `loadWorkspace(database(), user.userId)` (`lib/workspace-store.ts`)
- **Auth:** user
- **DB:** `INSERT OR IGNORE workspaces`; `SELECT data, revision FROM workspaces`; `SELECT data FROM leads WHERE owner=? ORDER BY rowid`; optional one-time migration commit
- **200:** `{ state: Workspace (with leads[]), revision: number }`
- **503:** `{"error":"Your workspace could not be loaded. Please retry."}`

#### `PUT /api/workspace`

- **Handler:** `saveWorkspace()`
- **Auth:** user + same-origin
- **Body** (`saveSchema`):

```jsonc
{
  "state": { /* Workspace; leads ignored and sent empty */ },
  "revision": 41,
  "leads": {
    "upsert": [ /* Lead objects (≤100,000) */ ],
    "remove": [ "leadId", … ],
    "events": { "insert": [ /* ContactEvent (≤20,000) */ ] },        // optional
    "suppression": { "add": [ /* Suppression */ ], "remove": [ "id" ] } // optional
  }
}
```

- **Limits:** body ≤ 60 MB (413); document without leads ≤ 1.5 MB (413)
- **DB:** see [Part 2 §2.5](#libworkspace-storets)
- **200:** `{ "revision": 42 }`
- **400:** validation (for example `"Every lead must belong to an existing campaign."`, Gloss audience errors)
- **409:** `"This workspace changed in another tab. Reload before saving again; your input has been kept."`
- **503:** generic save failure

---

#### `POST /api/discover`: Gloss and general campaign discovery

- **Auth:** user + same-origin. Body ≤ 40 kB.
- **Body:** a discriminated union on `action`:

| `action` | Body | Handler | Response |
|---|---|---|---|
| `plan` | `{campaign: Campaign}` | `resolveGeo(campaign.location)` → `plan(campaign, geo)` | `{ geo, steps: Step[], skipped: Report[], report: Report[] }` |
| `regions` | `{geo}` | `loadRegions(geo)`: Overpass admin-level-4 relations of the country, nearest first, excluding the home state | `{ regions: {name, areaId}[] }` |
| `step` | `{campaign, geo, step:{source:"osm"\|"wikidata"\|"research", scope, region?, cursor?}}` | `runStep()` | `{ leads: Lead[], report: Report, cursor?: number }` |

- **External calls:** Overpass (three mirrors), Wikidata SPARQL, Nominatim (fallback geocoding)
- **DB:** none
- **Errors:** 400 `"Select a valid campaign."`; 502 with the upstream message (for example `"OpenStreetMap search did not complete (…)"`)

#### `POST /api/project-discover`: lead-project discovery helpers

- **Auth:** user + same-origin. Body ≤ 40 kB. **DB:** none.

| `action` | Body | Handler (`lib/project-net.ts`) | Response |
|---|---|---|---|
| `plan` | `{location}` | `projectPlan()`: `resolveGeo` + Nominatim state ISO code and bbox | `{ geo: ProjectGeo, report[] }` |
| `country` | `{code:"AE"}` | `resolveCountry()` via Nominatim | `{code,name,areaId?,wikidata?,lat,lon,bbox?}` |
| `subareas` | `{areaId, level: 4\|5}` | `subAreas()`: states of a country or districts of a state | `{ areas: {name, areaId}[] }` |
| `osm` | `{count?:bool, query:{tags[{key,values[],category}], include[], exclude[], area, excludeAreas[]}}` | `osmSearch()` → `osmQuery()` + `overpassFrom()` | `{elements, host}` or `{count, host}` |
| `osm-ids` | `{ids:["node/1",…] (≤300)}` | `osmByIds()` | `{ elements }` |
| `wikidata` | `{occupations:["Q…"], countryQid, scope, geo, after}` | `wikidataPage()` | `{ rows: Binding[], cursor? }` |

- **Errors:** 400 `"Invalid discovery request."`; 502 upstream message

---

#### `GET /api/projects`

- **Auth:** user
- **DB:** `loadDeliveries`, `loadEvents`, `loadSuppression` (all campaigns)
- **200:** `{ deliveries: Delivery[], events: ContactEvent[], suppression: Suppression[] }`
- **503:** on failure

#### `POST /api/projects`

- **Auth:** user + same-origin. Body ≤ 6 MB.

| `action` | Body | Handler | 200 response | Errors |
|---|---|---|---|---|
| `deliver` | `{campaignId, size, revision}` | `deliverBatch()` | `{revision, delivery: Delivery, ids: string[], state: DeliveryState}` | 404 project not found; 400 invalid size (must be 50/100/250/500/1000/2500/5000); 409 empty pool or stale revision |
| `undo` | `{campaignId, deliveryId, revision}` | `undoBatch()` | same shape (state = available) | 409 not the latest batch, has outreach, or stale revision |
| `suppress` | `{add:[{kind,value,reason}], csv:"…", remove:[ids]}` | `normalizeEntry`, `parseSuppressionCSV`, `changeSuppression()` | `{suppression: Suppression[], added, invalid: string[≤50], invalidCount}` | 400 |

---

#### `GET /api/export?campaign=<id>`

- **Auth:** user
- **Handler:** `loadDocument` + `loadLeads(campaignId)` → `campaignWorkbook()`
- **Response:** `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` attachment `<slug>-leads-<date>.xlsx` with sheets *Leads*, *Discovery report*, *Campaign*
- **Errors:** 404 campaign not found; 503

#### `GET /api/project-export?campaign=<id>[&delivery=<id>]`

- **Auth:** user
- **With `delivery`:** `batchWorkbook()`, that batch's leads with drafts columns
- **Without:** `masterWorkbook()` with every lead, the batches, contact events and an *Outcomes* sheet from `insights()` + `outcomesSheet()`
- **DB:** document, campaign leads, deliveries (+ events for master)
- **Errors:** 404 project or batch not found; 503

---

#### `GET /api/generate`

- **Auth:** user
- **200:** `{ ai: boolean (OPENAI_API_KEY && OPENAI_MODEL set), discovery: true, sending: false }`

#### `POST /api/generate`

- **Auth:** user + same-origin. Body ≤ 40 kB.
- **Body:** `{ kind: "markets"|"draft", campaign, lead?, channel="Email", tone="Warm"|"Formal"|"Concise", sender="Rini" }`
- **Logic:**
  - `kind=markets` on a Gloss campaign → `{mode:"starter", markets: glossMarkets(campaign)}`.
  - No OpenAI config → `{mode:"starter", markets: suggestMarkets(…)}` or `{mode:"template", subject, body}` from `outreachDraft()`.
  - Otherwise: POST `https://api.openai.com/v1/responses` with `store:false`, strict JSON-schema output and a 45 s timeout. The output is validated with zod → `{mode:"ai", markets}` or `{mode:"ai", subject, body}`.
- **Errors:** 400 (`"Select a lead."`, incomplete campaign); 503 `"Generation is unavailable…"`
- **DB:** none

---

#### `GET /api/places`

- **Auth:** user
- **Handler:** `placesSnapshot()`
- **200:** `{ searches[], runs[], contacts[], blocked: contactId[], audit[], providers: [{id,name,enabled,cap,used,period,checkedAt,reason,operations[]}] }`
- **503:** migrations missing
- **Side effects:** retention pruning (see [Part 3 §3.6](#36-queries-by-feature))

#### `POST /api/places`

- **Auth:** user + same-origin. Body ≤ 100 kB. Every action → 403 if `PLACES_DISABLED=true`.

| `action` | Body | Handler / logic | Response |
|---|---|---|---|
| `resolve` | `{query}` | `places_cache` hit (24 h), else `reserve(osm)` + `resolvePlacesArea()` (Overpass `rel[boundary=administrative][name=…]` + `nwr[place][name=…]`) | `{areas: {label,lat,lon,areaId?}[]}` |
| `save-search` | `{search: PlaceSearch}` | `saveSearch()` (max 100) | `{saved:true}` |
| `delete-search` | `{id}` | `DELETE FROM places_searches` + audit | `{deleted:true}` |
| `start` | `{id, search}` | `startRun()`: provider enabled?, save search, `INSERT OR IGNORE places_runs (Ready)`, verify same search | `{run}` |
| `execute` | `{id}` | `executeRun()`: claim `Ready→Running`, `reserve()`, re-check cancellation, `searchPlaces()`, store OSM results only | `{run, results}` |
| `cancel` | `{id}` | `cancelRun()` | `{cancelled:true}` |
| `save-contact` | `{contact: PlaceContact}` | `saveContact()`: OSM evidence must match the run result; version check; ≤1000 contacts | `{contact}` |
| `handoff` | `{id, campaignId, linkId?, distinctReason?}` | `handoff()` | `{leadId, campaignId, linked}` or `{duplicates:[{id,name,address}], campaignId}` |
| `export` | `{ids: uuid[] (≤1000)}` | `eligibleContacts()` + `placesCSV()` + audit | `{csv, count, excluded, manifest}` |
| `map` | `{provider}` | osm → `{provider:"osm"}`; google → reserve + `{key: GOOGLE_MAPS_BROWSER_KEY}`; apple → reserve + `{token: appleJWT(origin)}` | |
| `detail` | `{runId, placeId}` | Google runs only; reserve; `googleDetail()` (Place Details) | `{website, phone}` |

- **Errors:** `PlacesError` status (400/403/404/409/429/502/503); generic 503

#### `GET /api/places/instagram`

- **Auth:** user
- **200:** `instagramStatus()` = `{enabled, cap, period, reason, used, hourlyCap:60, hourlyUsed, remaining, paused}`

#### `POST /api/places/instagram`

- **Auth:** user + same-origin. Body ≤ 2 kB: `{id: uuid, username}`
- **Logic:** `lookupInstagram()`:
  1. `reserveInstagram()`: claim `places_requests` (409 if the id was already used), hourly meter < 60, daily meter < cap, not paused.
  2. Graph API `GET /{version}/{account_id}?fields=business_discovery.username(handle){username,name,biography,website,followers_count,media_count}`, optionally with `appsecret_proof`.
  3. `instagramCooldown()` sets `instagram-pause` when usage headers are ≥ 80%, on 429, or on Meta throttle codes.
- **200:** `{profile: InstagramProfile, status}`
- **Errors:** 403 not configured or denied; 404 no professional profile; 409; 429; 502/503

#### `GET /api/places/instagram/search` · `POST /api/places/instagram/search`

- **GET:** `keywordStatus()` → `{enabled, cap, period, reason, used}`
- **POST:** body `{id: uuid, keywords, location?}` (≤ 2 kB, letters, digits and basic punctuation only)
  - Claims `places_requests` (`instagram-keyword`), reserves the daily meter.
  - Brave `GET https://api.search.brave.com/res/v1/web/search?q=site:instagram.com <kw> <loc> -inurl:/p/ …&count=20&safesearch=strict`.
  - Filters result URLs to real profile paths with `instagramProfileURL()`.
  - **200:** `{results: {accounts[{username, profileUrl, title, snippet}], reviewed, excluded, checkedAt, keywords, location}, status}`

---

### B. Sources service (`http://127.0.0.1:5188`)

- **Auth:** none. Loopback bind; Origin allow-list `http://127.0.0.1:5187`, `http://localhost:5187` plus `LEADGEN_ORIGINS`.
- **Body limit:** 2 MB.
- **Errors:** 400 `{error:"Invalid request.", issues}`, 404 `{error:"Not found."}` or missing extract, 409 update running, 413, 500.

| Method & path | Body | Handler | Response |
|---|---|---|---|
| GET `/health` | — | `extracts(dataDir)` for both sources | `{ok:true, service:"leadgen-sources", extracts:[{source, country, release, rows, extractedAt}]}` |
| POST `/count` | `querySchema`: `{source?, country:"IN", categories[1..400], include[], keywords:"widen"\|"narrow", exclude[], area, excludeAreas[≤5]}` | `Overture.count()` → `countSql()` | `{total, closed, noChannel, reachable, release}` |
| POST `/search` | `querySchema` + `{cursor:"", limit:1..1000}` | `Overture.search()` → `searchSql()` (keyset pagination on `id`) | `{rows: OvertureRow[], nextCursor, release}` |
| POST `/lookup` | `{country, ids[1..2000]}` | `Overture.lookup()` | `{rows, missing[], release}` |
| POST `/enrich` | `{items[{id,url}] (≤200), concurrency 1..6}` | `createEnricher()` | `{results:[{id, status ok\|blocked\|failed\|skipped, emails[{value,page}], phones[], socials[], note}]}` |
| POST `/check-email` | `{emails[≤500]}` | `createChecks().emails` | `{results:[{email, result: "valid domain"\|"no mail server"\|"invalid"\|"unknown"}]}` |
| POST `/check-website` | `{urls[≤300]}` | `createChecks().websites` | `{results:[{url, result: live\|redirects\|dead\|timeout}]}` |
| POST `/update` | `{countries:["IN",…] (≤20)}` | `createUpdater().start`: spawns `node scripts/overture-extract.mjs <CC…>` | `UpdateState` |
| GET `/update/status` | — | in-memory state | `{running, countries, startedAt, finishedAt, exitCode, log[≤40]}` |
| GET `/update/latest` | — | `latestRelease()` from `https://stac.overturemaps.org/catalog.json` | `{latest:"2026-11-18.0"}` |

`area` is one of:

- `{kind:"radius", lat, lon, km}`
- `{kind:"bbox", w, s, e, n}`
- `{kind:"region", region?, names[], bbox?}`

### C. Outbound third-party endpoints (called by the server)

| Service | Endpoint | Called from | Key needed |
|---|---|---|---|
| Overpass | `overpass-api.de`, `maps.mail.ru/osm/tools/overpass`, `overpass.private.coffee` `/api/interpreter` | `discovery-net.ts` (`overpassFrom`), `places-providers.ts` (`PLACES_OVERPASS_URL` override) | no |
| Wikidata | `https://query.wikidata.org/sparql` | `discovery-net.ts` (`sparql`) | no |
| Nominatim | `https://nominatim.openstreetmap.org/{search,lookup}` | `discovery-net.ts` fallback, `project-net.ts` | no (≤ 1 request/second enforced) |
| OpenAI | `POST https://api.openai.com/v1/responses` | `app/api/generate/route.ts` | `OPENAI_API_KEY`, `OPENAI_MODEL` |
| Google Places (New) | `places:searchText`, `places/{id}` | `places-providers.ts` | `GOOGLE_PLACES_API_KEY`, `GOOGLE_MAPS_BROWSER_KEY` + enable flags |
| Apple Maps Server API | `/v1/token`, `/v1/search` | `places-providers.ts` | `APPLE_MAPS_TEAM_ID/KEY_ID/PRIVATE_KEY` + flags |
| Meta Graph | `graph.facebook.com/{ver}/{account}` | `instagram.ts` | `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_ACCOUNT_ID`, `INSTAGRAM_GRAPH_VERSION`, `INSTAGRAM_ENABLED=true` |
| Brave Search | `api.search.brave.com/res/v1/web/search` | `instagram-keyword.ts` | `BRAVE_SEARCH_API_KEY`, `INSTAGRAM_KEYWORD_ENABLED=true` |
| Overture STAC / S3 | `stac.overturemaps.org`, `s3://overturemaps-us-west-2` | extract script / updater | no |
| Hugging Face | `foursquare/fsq-os-places` | `fsq-extract.mjs` | `HF_TOKEN` |
| OSM tiles | `tile.openstreetmap.org` | browser (Leaflet) | no |


---

## Part 5: Features end to end

Each feature is traced as **UI → client function → HTTP → server handler → services → database → response → UI update**.

Two flows repeat so often that they are defined once here:

> **SAVE(next, message)** = `save()` in `app/leadgen-app.tsx:284-337`.
> 1. Refuse if the workspace has not loaded (`initialized`) or another save is running (`lock`).
> 2. Compute `upsert` = leads whose object identity differs from `persisted`, and `remove` = persisted ids missing from `next`.
> 3. `PUT /api/workspace` with `{state:{...next, leads:[]}, revision, leads:{upsert, remove, events?, suppression?}}`.
> 4. Server: `saveWorkspace()` validation → `commit()` batch (revision gate + chunked lead upserts and deletes + events + suppression).
> 5. On 200: `setState(next)`, `liveState.current = next`, `revision = d.revision`, `persisted = Map(next.leads)`, toast `message`. On error: banner + toast; the state is **not** applied.

> **DISCOVERY-LOCK** = `discoveryLock` ref; only one Gloss or project discovery run per tab.

### Feature inventory and status

| # | Feature | Status |
|---|---|---|
| F1 | Sign-in and workspace load | Implemented |
| F2 | Navigation, hash routing, WebMCP tools | Implemented (WebMCP only if the browser exposes `document.modelContext`) |
| F3 | Dashboard | Implemented (frontend-only computation) |
| F4 | Find My Market / create or edit campaign | Implemented; AI markets config-gated |
| F5 | Campaign list, details, pause/archive | Implemented |
| F6 | Gloss / general discovery (+ automatic refresh) | Implemented |
| F7 | Leads page: filter, page, stage, edit, bulk, CSV import, exports | Implemented |
| F8 | Creators: add, verify, Open Search, creator CSV import | Implemented (Open Search is just links) |
| F9 | Outreach drafts and reusable templates | Implemented; AI drafts config-gated; no sending |
| F10 | Follow-ups page | Frontend-only computation |
| F11 | Analytics | Frontend-only computation |
| F12 | Settings: profile, export JSON, clear workspace | Implemented |
| F13 | Campaign Excel workbook | Implemented |
| F14 | Places Discovery (OSM) | Implemented; Google/Apple config-gated |
| F15 | Instagram Business Discovery and keyword search | Config-gated (not usable without Meta/Brave keys) |
| F16 | Lead-project wizard and availability preview | Implemented |
| F17 | Lead-project discovery (top-up / fetch everything) | Implemented |
| F18 | Generate / undo batch (Given ledger) | Implemented |
| F19 | Project templates and batch drafts | Implemented |
| F20 | Per-lead send/reply/status (outcome tracking) | Implemented (manual; nothing sent) |
| F21 | Do-not-contact list | **Partial:** automatic entries from status `do_not_contact` work; the manual/CSV `suppress` API has **no UI** |
| F22 | Data quality: email/website checks, stale re-check, Overture update | Implemented (needs the sources service) |
| F23 | Project map | Implemented (frontend-only) |
| F24 | Project outcomes and insights | Frontend-only computation (also in the master workbook) |
| F25 | Project batch and master workbooks | Implemented |
| F26 | No-response suggestions | Frontend-only computation |
| — | Sample workspace (`sampleWorkspace()`), `Inbox` component in `insights.tsx` | **Dead code**: not referenced by any page |
| — | Profile "notifications" toggle | Frontend-only: only hides or shows dashboard follow-up widgets; no real notifications |
| — | Draft `scheduledFor` | Frontend-only reminder date; nothing is scheduled or sent |

---

### F1. Sign-in and workspace load

1. Browser requests `/`. `app/page.tsx` (server) calls `requireChatGPTUser("/")`.
   - **Local:** without the cookie → redirect `/signin-with-chatgpt?return_to=/` → the Vite middleware sets `__sites_local_auth=1` → redirect `/` → the middleware injects the `oai-authenticated-user-*` headers → `getChatGPTUser()` returns `local_seedy`.
   - **Vercel:** redirect `/login` → form POST `/api/owner-session` → cookie → `/`.
2. `<LeadGenApp/>` mounts. The `useEffect` at `leadgen-app.tsx:195`:
   - `load()` → `GET /api/workspace` with a 20 s abort timer → `loadWorkspace()` (SQL in [Part 3](#36-queries-by-feature)) → `{state, revision}`.
   - Client: `setState`, `revision.current`, `persisted = Map(leads)`, `initialized = true`, then `loadExtras()` → `GET /api/projects` → `setExtras({deliveries, events, suppression})`.
   - `refreshHealth()` → `sourcesHealth()` → `GET http://127.0.0.1:5188/health` (2.5 s timeout) → `setHealth(health | null)`.
   - `GET /api/generate` → `setAI(d.ai)` → the top bar shows "AI connected" or "Templates available".
3. While loading: skeleton. On error: the banner with **Reload saved data** calls `load()` again.
4. After the first successful load, the auto-refresh effect may start F6 for due campaigns.

The default profile name is `"Rini"` (`emptyWorkspace()` in `lib/leadgen.ts`). That is why the dashboard greets "Rini" regardless of the signed-in identity.

### F2. Navigation, hash routing and WebMCP

- `Navigation` buttons → `go(page)`: `setPage`, `location.hash = "#lead-projects"` and so on, smooth scroll. A `hashchange` listener maps the hash back to a page. There is no Next.js client routing. All pages are conditional renders inside one component.
- `PlacesDiscovery` and `ProjectMap` are `React.lazy` chunks (Leaflet loads only when needed).
- If `document.modelContext` exists (WebMCP), two tools are registered (`leadgen-app.tsx:212-279`):
  - `read_leadgen_summary`: `metrics()` and the campaign list;
  - `navigate_leadgen_workspace`: calls `go()`.

### F3. Dashboard (`app/dashboard.tsx`)

**Frontend-only.** It computes `metrics(state.leads)` (excludes demo leads):

- found = count;
- contacted = has `contactedAt`;
- interested = stage Interested/Converted;
- converted.

It also lists active campaigns (lead counts per campaign), follow-ups from `getFollowUps(state)` when `profile.notifications`, and entry cards.

Buttons:

- **New campaign / template card** → `start(theme, description, audience)` → `newCampaign()` → `setBuilder` → page *Find My Market*.
- **New lead project** → `setProjectView("new")` → *Lead Projects* (F16).
- **Excel "Download"** → `/api/export?campaign=` (F13).
- Opening a campaign → `openCampaign()`: custom projects go to the project page, others open the `CampaignDetails` sheet.

### F4. Find My Market: create or edit a campaign

Component: `MarketBuilder` (`app/campaigns.tsx:341`). Local state holds the campaign draft `c`, the step, `markets` and `selected`.

1. Step 1: the user fills name, description, location, customer, channels. For Gloss: audience, professions, platforms, follower range, keywords, offer mode, commission.
2. **Generate markets** → `generate()`:
   - Gloss: `glossMarkets(c)` locally (professions → market names). No HTTP.
   - Otherwise: `POST /api/generate {kind:"markets", campaign:c}`.
     - **Server** (`app/api/generate/route.ts`): validates; no OpenAI key → `suggestMarkets(description, location, theme, customer)` → `{mode:"starter", markets}`. With a key → OpenAI Responses with a strict JSON schema (3–5 markets) → zod `generatedMarket` → `{mode:"ai", markets}`.
     - Client: `setMarkets`, `setSelected(all)`, `setMode`, step 2.
   - **Fallback** button: `suggestMarkets()` locally.
3. Step 2/3: the user ticks markets → **Save** → `onSave(c)` = `saveCampaign(c)` (`leadgen-app.tsx:350`) → SAVE with the campaign appended or replaced.
4. After saving:
   - a **new Gloss** campaign → `setCampaignFilter`, go to *Leads*, `discover(c)` (F6) **automatically**;
   - otherwise → open `CampaignDetails`.

Server-side rules that can reject the save: duplicate ids; a custom campaign that is also Gloss; audience changes that break existing creator/business leads (`glossLeadError`).

### F5. Campaign list and details

- `Campaigns` / `CampaignTable` (`app/campaigns.tsx`): a table of campaigns with lead counts and an Excel link (F13).
- `CampaignDetails` (a sheet rendered by `leadgen-app.tsx:1006`):
  - **Edit** → `setBuilder({...c})` → F4.
  - **Pause/Resume/Archive** → `onStatus` → SAVE with `campaign.status` changed.
  - **View leads** → `showLeads(c)` → *Leads* filtered.
  - **Run discovery** (`onSamples`, named after the old sample feature) → `discover(c)` (F6).
  - It embeds `DiscoveryPanel`, which shows `campaign.discovery.lastReport` and a progress bar.

### F6. Gloss / general campaign discovery

Trigger points: a new Gloss campaign (F4); **Run discovery / Refresh discovery** on *Leads* (`runDiscovery()` in `app/leads.tsx:197`, which can turn the search box into a one-off market for general campaigns) or in campaign details; or the automatic refresh effect.

```mermaid
sequenceDiagram
  participant UI as leadgen-app discover(c)
  participant RD as lib/discovery-run runDiscovery
  participant API as POST /api/discover
  participant NET as discovery-net
  participant EXT as Overpass/Wikidata/Nominatim
  UI->>RD: runDiscovery(c, liveState, call, onProgress, wait, checkpoint)
  RD->>API: {action:"plan", campaign}
  API->>NET: resolveGeo(location) → plan(campaign, geo)
  NET->>EXT: Overpass place lookup (+ Nominatim fallback)
  API-->>RD: {geo, steps[], skipped[], report[]}
  loop each step (nearest tier first)
    RD->>API: {action:"step", campaign, geo, step{source, scope, region?, cursor?}}
    API->>NET: runStep → overpassFrom(overpassQuery) | sparql(wikidata…) | researchStep
    API-->>RD: {leads[], report, cursor?}
    Note over RD: follow cursor pages; merge with mergeDiscovered();<br/>pace OSM ≥4 s; retry failed steps once after 15 s at tier change;<br/>block wider tiers of a failing source
    RD->>UI: checkpoint(incoming, reports) at each tier change or every 5 steps → SAVE (quiet)
  end
  RD-->>UI: {incoming, reports, geo}
  UI->>UI: mergeDiscovered(liveState.leads, incoming) → SAVE with discovery.lastRunAt and lastReport
  UI->>UI: toast "Excel workbook ready" (Download → /api/export)
```

Details:

- `plan()` (`lib/discovery-engine.ts:199`) chooses sources by audience:

  | Audience | Sources |
  |---|---|
  | Creator Partners | Wikidata |
  | Professional Prospects | OSM + Wikidata |
  | General | research snapshot + OSM |

  Tiers: Gloss = locality? + city + state; General = locality? + city. Areas that cannot be resolved become `skipped` reports. Gloss adds a fixed "Instagram/TikTok/… not searched" report.
- **OSM step:** `overpassQuery()` builds per-key selections with name-regex filters only at locality/city scope. Wider tiers subtract the inner area (`(.a; - .b;)`). Then `osmLeads()` maps elements to leads, `hasChannel()` filters, and the report notes how many had no channel and which mirror served it.
- **Wikidata step:** paged by `?num` (item number) in `WIKIDATA_PAGE = 1500`. Phase 1 finds candidates by occupation + citizenship. Phase 2 classifies by linked places (`wikidataPlacesQuery` in chunks of 300). Pages repeat within a 60 s budget per call. A `cursor` is returned when more remain.
- **Research step:** `researchLeads()` returns hard-coded, website-checked Pune businesses (dated 14 Sep 2026) only when the campaign location contains "Pune" and a market matches.
- **Merge:** `mergeDiscovered()` matches by `campaignId|profileKey(source)`. Known leads are *refreshed* (check date, empty contact fields filled, follower count updated, history line). New leads are added after `deduplicate()`.
- **DB:** only via SAVE (checkpoints + final). The Gloss audience rules are enforced server-side on every checkpoint.
- **Auto-refresh:** `leadgen-app.tsx:495` runs once per page load, for every active, non-demo campaign with `autoRefreshDays > 0` and `now - lastRunAt > days`. Gloss campaigns default to 1 day.

### F7. Leads page (`app/leads.tsx`)

- **Display:** `filtered` = campaign filter + stage + industry + score + contact + location + free-text `matchesLeadSearch()` (wellness synonyms) + kind (business/creator) + source view (real/sample) + project filters (`matchesProjectFilter`: tier, segment, delivery, outreach, batch, has phone/email). Paged by `PAGE_SIZE`. Table or pipeline (kanban by stage). All client-side over `state.leads`.
- **Lead detail:** edit notes, tags, follow-up date, stage, campaign. For creators, an editable profile form (`creatorFromForm` validation). **Save** → SAVE with that lead replaced. `updateStage()` adds history and sets `contactedAt` on the first contacted-type stage. For project leads it also embeds `LeadOutcomePanel` (F20).
- **Bulk stage change:** `bulk(next)` → `updateStage` on the selected visible leads → SAVE.
- **Delete lead(s):** SAVE without them → the server `DELETE`s them (drafts referencing them must also be removed, or the server returns 400).
- **CSV import** (`importCSV()`):
  - `parseCSV()` (RFC-style, BOM-aware, requires a `name` column) → rows → business leads (`sourceLabel: "User CSV import · not independently verified"`, score 0) or creator leads (`creatorFromRecord`).
  - Then `deduplicate(state.leads, incoming)` → SAVE `"N leads imported; M duplicates skipped"`.
- **Exports** (client-side, no HTTP): `download("…csv", toCSV(filtered))` or `download("…xlsx", xlsx("Leads", creatorRows(filtered), exportWidths))`. Both neutralise formula injection (prefix `'`).
- **Run discovery:** F6.
- **Draft outreach:** `outreach(l)` → `draftLead()` → *Outreach* with that lead preselected.

### F8. Creators (`app/creators.tsx`, `lib/gloss.ts`)

- **Add creator** dialog → `add()` → `creatorFromForm()` → `newCreatorLead()`:
  - validates that platform URLs are on the platform's own domain and that at least one public profile exists;
  - scores with `assessCreatorFit()`;
  - `deduplicate()` → SAVE.
- **"I checked this public profile today"** → `verifyCreator(lead)` sets `creator.verifiedAt` (+5 fit points) → SAVE.
- **Open Search** → `searchLinks(campaign)` builds external URLs (Google `site:instagram.com …`, an Instagram hashtag page, YouTube/TikTok/LinkedIn/Facebook searches) that open in a new tab. **Nothing is scraped or fetched by the app.**
- **Creator CSV import:** `creatorFromRecord()` with header aliases → F7 import path.

### F9. Outreach drafts (`app/outreach.tsx`)

1. Choose a lead, channel (Email/WhatsApp/Phone/Follow-up/Instagram DM), tone and an optional saved template.
2. **Generate** → `POST /api/generate {kind:"draft", campaign, lead, channel, tone, sender: profile.name}`:
   - no key → `outreachDraft()`: `glossDraft()` for Gloss/creators, `templateDraft()` otherwise → `{mode:"template", subject, body}`;
   - key → OpenAI with `glossAIRules` appended for Gloss → `{mode:"ai"}`.
   - **Starter** button: the same templates locally, no HTTP.
3. **Save draft** → SAVE with `state.drafts` upserted (`{id, leadId, channel, tone, subject, body, createdAt, scheduledFor}`).
4. **Save as template** → SAVE with `state.templates` appended.
5. **Copy** → `navigator.clipboard.writeText`. **Download** → a `.txt` blob.
6. Mark contacted → stage update via SAVE.

Nothing is sent. `scheduledFor` only feeds F10.

### F10. Follow-ups page (`app/follow-ups.tsx`)

**Frontend-only.** `getFollowUps(state)` merges two lists:

- leads with `followUp`, excluding Converted/Lost and demo;
- drafts with `scheduledFor`.

It sorts by date and flags `due` when the date is today or earlier.

Actions: open the draft (→ F9), clear or reschedule (SAVE). For projects, `projectTools.noResponse` lists suggestions from `noResponseSuggestions()` (F26), **Mark no response** → `markNoResponse(leads)` → `setStatus(…,"no_response")`, clears `followUp` → SAVE. **Open project** goes to the project page.

### F11. Analytics (`app/insights.tsx` → `Analytics`)

**Frontend-only.** It computes stage funnels, per-campaign and per-industry counts, creator breakdowns (follower bands, platforms) and conversion ratios from `state.leads`. For each non-demo lead project it embeds `ProjectOutcomes` (F24).

### F12. Settings (`app/insights.tsx` → `Settings`)

- **Profile** (name, business, website, notifications) → SAVE `"Profile saved"`.
- **Export workspace** → `download("leadgen-workspace.json", JSON.stringify(state))`. Client-only. It does **not** include deliveries, contact events, suppression or Places data.
- **Clear workspace** (confirmation dialog) → SAVE with `emptyWorkspace()` → the server deletes every lead row and replaces the document. `deliveries`, `contact_events`, `suppression` and all `places_*` rows are **not** deleted (see [Part 8](#part-8-technical-assessment)).

### F13. Campaign Excel workbook

A link or toast action → browser navigates to `GET /api/export?campaign=<id>`.

Server: `loadDocument` → find the campaign → `loadLeads(owner, campaignId)` → `campaignWorkbook()`:

- sorts leads by tier (`scopeRank`) then insertion order;
- sheet *Leads* = `creatorRows()` (29 columns);
- *Discovery report* = `discovery.lastReport`;
- *Campaign* = settings and channel counts;
- `xlsxBook()` → bytes.

The browser downloads it as an attachment.

### F14. Places Discovery

Component `PlacesDiscovery` (`app/places-discovery.tsx`), with its own state. It does not use the workspace SAVE except through handoff.

| User action | Client | Server | DB |
|---|---|---|---|
| Open the page | `GET /api/places` | `placesSnapshot()` | prune and interrupt (writes), then reads searches/runs/contacts/audit/quotas/suppression |
| **Find area** | `placesCall({action:"resolve", query})` | cache hit, or `reserve("osm")` + Overpass name lookup | `places_cache` read/upsert; `places_quota`/`places_requests` |
| **Run discovery** (`discover()`) | client UUID → `start` then `execute` | `startRun` saves the search, inserts a `Ready` run → `executeRun` claims `Running`, reserves quota, audits, re-checks cancellation, `searchPlaces()`: OSM `nwr[key~values][name](around:r,lat,lon \| area:id); out tags center 101;` (≤100 kept); Google `places:searchText` (one page, location bias); Apple `/v1/search` with a cached access token | runs/quota/requests/audit; OSM results stored in `places_runs.results` (blanked after 30 days); Google/Apple results **never stored** |
| Results view | `PlacesMap`: Leaflet for OSM; Google/Apple → `{action:"map"}` (reserves quota, returns the browser key or a 20-minute Apple JWT signed with ES256 via WebCrypto) → loads the SDK script | | quota |
| Google **details** | `{action:"detail", runId, placeId}` | reserve + Place Details (website, phone) | quota |
| **Review** a result / **Add independent contact** | `ContactEditor` → `{action:"save-contact", contact}` | `saveContact()`: OSM-origin fields must equal the run's stored result (cannot be altered); Google/Apple URLs rejected as evidence; ≤1000 contacts; version check | `places_contacts` insert/update, audit |
| **Hand off to campaign** | `handoff(contactId, campaignId, linkId?, reason?)` | `handoff()`: name reviewed; campaign eligible (active, not Creator Partners, not custom); `contactLead()` keeps only Published/Manually confirmed fields; needs a channel; suppression check; existing link → return; duplicates (`duplicatePlaces`: same E.164 phone, or same address plus same name or domain) → return the list for the user to **link** or give a **reason**; otherwise `saveWorkspace` with the new lead | `places_links` upsert, audit, `leads` insert (via the workspace commit) |
| After handoff | `onHandoff(id)` → `load()` (re-fetches the workspace because the server bumped the revision) → *Leads* filtered | | |
| **Export CSV** | `{action:"export", ids}` | `eligibleContacts()` (not archived, not suppressed) → `placesCSV()` (BOM, formula-safe, evidence columns, attribution) | audit |
| Save/load/delete search, cancel run | corresponding actions | | `places_searches`, `places_runs` |

Client-side retention: Google/Apple results are cleared from component state after 15 minutes (a `setTimeout` in `PlacesDiscovery`).

### F15. Instagram research (config-gated)

- `InstagramDiscovery` → `GET /api/places/instagram` (status) → lookup form → `POST {id: uuid, username}` → `lookupInstagram()` (claim, hourly/daily meters, pause check) → Graph API Business Discovery → profile card (name, bio, website, followers, media count). Not saved anywhere.
- `InstagramKeywordSearch` → `POST /api/places/instagram/search {id, keywords, location}` → Brave web search → profile URLs → a list. Clicking a result fills the username lookup.
- Without the env keys, both return `enabled:false` and the UI shows the reason. The keyword panel offers an external web search link instead.

### F16. Lead-project wizard (`app/project-wizard.tsx`)

1. Step 0 brief: name, description (20–400 characters), website (`briefErrors`). `descriptionKeywords()` extracts keywords to suggest categories.
2. Step 1 segments: per segment label, include/exclude keywords, categories.
   - `suggestCategories(label)` (synonyms + Fuse fuzzy search over the 2,131-category taxonomy).
   - `browseChildren()` for tree browsing.
   - `privateIndividualWarning()` flags "students/homeowners…".
   - Validation: `segmentErrors`.
3. Step 2 location & tiers: **Check location** → `resolve()` → `discover({action:"plan", location})` → `POST /api/project-discover` → `projectPlan()` → `ProjectGeo` (OSM areas, Wikidata ids, state ISO code and bbox). Tiers via `TierPicker`; countries for Global.
4. Step 3 split: `SplitEditor` in 5% steps totalling 100 (`splitErrors`) or "nearest first".
5. Step 4 review + **Availability preview** → `runPreview()` → `preview(draft())` → `availability()` (`lib/project-run.ts:148`):
   - for each tier plan × segment: `POST :5188/count` (Overture) and optionally an OSM count (`/api/project-discover {action:"osm", count:true}`), only at locality/city scope.
   - Shows `AvailabilityTable`.
6. **Create** → `newCustomCampaign()` (zod-parses `customProjectSchema`) → `createProject(c)` → SAVE `"Lead project created"` → `runProjectDiscovery(c, {size:250})` (F17) **automatically**.

### F17. Lead-project discovery (top-up)

Triggers: after creation; **Refresh discovery**; **Fetch everything** (`fetchAll:true`); automatically before a batch when the pool is short (F18).

`runProjectDiscovery()` (`leadgen-app.tsx:551`) → `topUp(project, leads, deps, options)` (`lib/project-run.ts:232`):

1. `locate()`: reuse `custom.geo` if `geo.input === location`, else `/api/project-discover {action:"plan"}`.
2. `sources.health()`: if offline, report "Sources service offline…" and use OSM + Wikidata only.
3. `tierPlans()`: an area per tier that **excludes nearer tiers**:
   - Locality radius `localityKm` (default 3);
   - City radius `cityKm` (default 20) minus the locality;
   - State = Overture region code (with PIN/bbox fallback) minus the city;
   - Country = the whole country minus the state;
   - Global = one plan per chosen country.
   - OSM is **not** used for Country/Global while Overture is available.
4. `needs()`: per tier × segment target = `ceil(2 × tierShare(largest batch or ≥ MIN_POOL=1000) / segments)`.
5. For each plan × segment while `need() > 0`:
   - **Overture, then Foursquare:** `POST :5188/search` pages (`limit` 100–1000), keyset cursor saved in `pool[key]` (key includes `searchSig(seg)`, a djb2 hash of version + categories + keywords, so editing a segment restarts its search). Rows → `overtureLead()` → `record()`. Then `/count` for closed / no-channel numbers.
   - **OSM:** a single area or chunks (districts for State via `subareas level 5`, states for Country level 4) → `/api/project-discover {action:"osm"}` per chunk, paced 4 s → `osmProjectLeads()` (skips closed, counts no-channel).
   - **Wikidata:** occupation segments only → `/api/project-discover {action:"wikidata"}` pages → `wikidataProjectLeads()`.
   - `record()` per result set: zod-valid only → `hasChannel` → not suppressed → `projectFit()` score → `mergeProjectLeads()`.
   - After each tier: `checkpoint()` → `withProjectResults()` → quiet SAVE (leads + `custom.pool/geo/lastReport`).
6. **Related categories:** if fewer than 1000 leads are available, search `relatedCategories()` (parent-group siblings) in the same areas, nearest first.
7. **Enrichment** (`custom.enrich`, service up): leads with a website but no email/Instagram, never enriched → `POST :5188/enrich` in batches of 50 → `applyEnrichment()` fills empty email/phone/socials with `provenance` page URLs.
8. Final SAVE: `"<name>: N new leads, M re-confirmed"`.

### F18. Generate / undo batch: the Given ledger

**Generate batch** (`ProjectDetails` → `onGenerate(size)` → `generateBatch(c, size)`):

1. Client preview: `planDelivery(c, leads, size, 1, suppressionIndex, "preview", now)`. If the pool can't fill it, or any tier gets less than its planned share → toast, then `runProjectDiscovery(c, {size})` (F17).
2. `ledgerCall({action:"deliver", campaignId, size, revision})` → `POST /api/projects`.
3. Server `deliverBatch()`:
   - loads document, leads, deliveries, suppression;
   - `seq = max+1`;
   - `planDelivery()` → `allocate()` ([Part 6 §6.6](#66-batch-allocation-liballocationts));
   - guarded batch: bump revision; `UPDATE leads SET data=json_set(data,'$.project.delivery',{status:"given",id,givenAt,batch:seq}) WHERE id IN (…) AND status='available' AND won`; `INSERT deliveries … WHERE won`.
4. Response `{revision, delivery, ids, state}` → client `applyLedger()` applies the delivery state in memory and marks those leads as persisted (so they are **not** re-sent) → `extras.deliveries += delivery` → toast with a **Download** action (`/api/project-export?campaign&delivery`).

**Undo** (latest batch only, no outreach recorded): `window.confirm` → `ledgerCall({action:"undo", …})` → `undoBatch()` → leads back to `available`, delivery row deleted → `applyLedger()`.

Invariant: because of the `CASE` in the workspace upsert, a later SAVE that carries an older copy of a lead can never undo a delivery.

### F19. Project templates and batch drafts (`app/project-outreach.tsx`, `lib/templates.ts`)

- Template editor per channel (WhatsApp, Email, Instagram DM, Call script, Follow-up 1/2), optionally per segment.
  - Placeholder syntax `{name}`, `{name|fallback}`, `{{`/`}}`.
  - `lintTemplate()` blocks unknown placeholders.
  - Preview with `render(contextFor(lead, project))`.
  - **Save** → `reviseTemplate()` (version+1 if the text changed) → `onSave(project)` = `saveProject()` → SAVE.
  - **Save as workspace default** → `saveWorkspaceTemplates()` → SAVE `state.customTemplates`.
- Sender profile (`custom.sender`) → SAVE.
- **Prepare drafts for a batch** (`BatchDrafts` → `prepareDrafts(c, d, channels)`): `batchDrafts()` picks a template with `pickTemplate()` (segment → project → workspace → starter), renders it into `lead.project.drafts[channel]`, and counts the "blocked" ones that still have missing placeholders → SAVE. The batch workbook then includes the draft columns and a `wa.me` link with the text.

### F20. Per-lead outreach and outcomes (`app/lead-actions.tsx`, `app/lead-outcome.tsx`, `lib/outcomes.ts`)

`LeadActions` renders the chosen template for the lead and offers:

- **Copy** (clipboard);
- **WhatsApp** (`waLink(e164, text)`, only when `canWhatsApp(phoneType)`);
- **Email** (`mailtoLink`, warns when the URL exceeds 1800 characters);
- **Instagram** (profile URL);
- **Call** (`tel:`).

All open via `window.open(…, "noopener")`. **Nothing is sent by the app.**

| Button | Handler | Pure logic | Persisted via |
|---|---|---|---|
| **Mark as sent** | `markLeadSent(l, {channel, template})` | `markSent()`: status → contacted (if new/no-response); `followUp = today + followUpDays` for steps 1 and 2; `followUpStep` advances 1→2→0; outbound `ContactEvent` | SAVE with `{events:[event]}` → `contact_events` insert in the same batch |
| **Log reply** | `ReplyDialog` → `logLeadReply()` | `logReply()`: status replied (unless further along), `repliedAt`, clear `followUp`, reply event | SAVE + event |
| **Status** chips/select | `setLeadStatus(l, status)` | `setStatus()` maps to a stage (`stageFor`), history; exits and won clear `followUp`; **do_not_contact** → `doNotContactEntries()` (phone/email/domain/handle, not name) | SAVE with `{suppression: entries}` |

Server note: events must reference a lead in a custom project (`saveWorkspace` check).

### F21. Do-not-contact list

- **Implemented path:** the `do_not_contact` status (F20) → entries saved via the workspace batch. Enforced in:
  - discovery `record()` (suppressed leads are not added, counted in reports);
  - `available()` in the ledger (skipped at delivery, counted in `deliveries.suppressed`);
  - Places `handoff` / `export` / snapshot `blocked[]`.
- **Backend-only path:** `POST /api/projects {action:"suppress", add, csv, remove}` with `normalizeEntry` and `parseSuppressionCSV` (header/kind detection) is complete and tested, but **no component calls it** (verified by searching `app/` for `"suppress"`). There is no UI to view or remove entries. `extras.suppression` is loaded and used only for checks.

### F22. Data quality (`app/project-quality.tsx`, `lib/project-checks.ts`)

- **Check N unchecked leads** → `runChecks(c)`:
  - requires the service (`sourcesHealth`);
  - `contactChecks()`: `POST :5188/check-email` (batches of 500: syntax + MX via `node:dns` with a fallback to 1.1.1.1/9.9.9.9; "unknown" is not stored);
  - `POST :5188/check-website` (batches of 300: HEAD, GET on 403/405/501, manual redirects, 10 s timeout, private-IP block);
  - sets `project.emailCheck` and `websiteStatus` → SAVE with a summary toast.
- **Re-check stale leads** (`checkedAt` older than 90 days) → `runRecheck(c)` → `recheckStale()`:
  - Overture ids → `POST :5188/lookup` per country (≤2000 per call). Found → `refreshLead`. Missing or closed → a history note, never deleted.
  - OSM ids → `/api/project-discover {action:"osm-ids"}`.
  - Reports are prepended to `custom.lastReport` → SAVE.
- **Overture update:** `ProjectQuality` reads `GET :5188/update/latest` and `/update/status`. **Update** → `POST :5188/update {countries}`, which spawns the extract script. It polls status every few seconds and shows the log tail.

### F23. Project map (`app/project-map.tsx`, `lib/map-markers.ts`)

**Frontend-only.** Leaflet + markercluster over OSM tiles. `buildMarkers(leads, filter, country)` colours markers by tier and rings them by status (available/given/contacted/replied/won/lost/bad contact; dashed for some). A base-location pin is shown. Marker popups embed the F20 handlers, so you can mark sent or log a reply from the map.

### F24. Project outcomes (`app/project-outcomes.tsx`, `lib/outcomes.ts`)

**Frontend-only computation.** `funnel()` (Given → Contacted → Replied → Interested → Meeting → Won using `reached()`). `insights()` groups given leads by tier, segment, channel and template version with rates. `hints()` emits suggestions only for groups with ≥ 30 leads (`MIN_GROUP`).

### F25. Project workbooks

- **Batch:** `GET /api/project-export?campaign&delivery` → `batchWorkbook()` (that batch's leads with `leadRow(l, p, withDrafts=true)`, including WhatsApp links with the draft text).
- **Master:** `GET /api/project-export?campaign` → `masterWorkbook()` (all leads, batches, contact events, an Outcomes sheet). The filename is sanitised to `[\w.-]`.

### F26. No-response suggestions

`noResponseSuggestions(leads, events, days, today)` lists leads that were contacted, have no reply, have no scheduled follow-up, and whose last outbound event is at least `noResponseDays` old. They are shown on Follow-ups. Status changes only when the user confirms (F10).


---

## Part 6: Algorithms, business logic and integrations

There is **no machine learning** in the codebase. The only AI component is the optional OpenAI call in `app/api/generate/route.ts`. Every score, match, allocation and suggestion below is deterministic and rule-based.

### 6.1 Geography

#### Location resolution (`lib/discovery-net.ts → resolveGeo`, `lib/project-net.ts → projectPlan`)

1. `locationParts("Baner, Pune")` splits on commas into `["Baner", "Pune"]`.
2. Overpass `resolvePlacesQuery(parts)` finds `node[place]` candidates by name. `pickPlaces()` ranks them: city > town > borough > village, and the locality must lie near the chosen city.
3. `enclosingAreasQuery()` gets the admin areas (`is_in`) that enclose the city. `geoFromAreas()` reads city/state/country relation ids (`areaId = 3600000000 + relationId`, Overpass's area id convention) and `wikidata` tags.
4. When Overpass fails: `resolveFallback()` uses Nominatim search.
5. Lead projects additionally ask Nominatim (`lookup … osm_ids=R<rel>` with `extratags`) for the state's `ISO3166-2` code (`IN-MH` → `MH`) and its bbox. That makes the Overture State tier possible (`stateCode`, `stateBbox`).
6. Nominatim calls are throttled to at most 1 per 1.1 s by a module-level timestamp.

#### Distance

Haversine with Earth diameter 12742 km (`distanceKm`, `lib/discovery-engine.ts:109`). It is used for lead `distanceKm`, the fit score and chain-proximity dedupe.

#### Non-overlapping tiers

Every tier excludes the nearer tiers, so each place lands in exactly one tier:

| Tier | Overture area (`sources/overture.ts → areaSql`) | OSM area |
|---|---|---|
| Locality | `radius(localityKm)` | `around:localityKm` |
| City | `radius(cityKm)` minus locality | `around:cityKm` minus locality |
| State | `region` minus the city radius | districts (`admin_level=5`) of the state, minus city |
| Country | whole country minus state `region` | states (`admin_level=4`), only when the sources service is offline |
| Global | each selected country | states of each country, only when offline |

Radius SQL is a bbox pre-filter (cheap, uses Parquet row-group statistics) **AND** an exact haversine:

```sql
(bbox.xmin BETWEEN lon-dLon AND lon+dLon AND bbox.ymin BETWEEN lat-dLat AND lat+dLat)
AND 2*6371.0088*asin(sqrt(pow(sin(radians(bbox.ymin-lat)/2),2)
    + cos(radians(lat))*cos(radians(bbox.ymin))*pow(sin(radians(bbox.xmin-lon)/2),2))) <= km
-- dLat = km/110.574 ; dLon = km/(111.32·cos(lat))
```

**Region matching** handles messy Overture addresses (`areaSql`, region branch):

1. `lower(addresses[1].region)` ∈ {`mh`, `maharashtra`, …} (`coalesce(…, FALSE)` so NULLs don't vanish from both a tier and its exclusion);
2. **or**, for India with no region: the first three digits of a valid 6-digit PIN fall in the state's India Post ranges (`lib/india-pin.ts`, for example MH = 400–445);
3. **or**, with neither: inside the state bbox **and** the free-form address does not mention another state's name or capital (`otherStateNames`).

### 6.2 Overture / Foursquare queries (DuckDB)

`whereSql(q)` (`sources/overture.ts`) builds a parameterised predicate (`$p0, $p1…`; values are never interpolated):

- country: `addresses[1].country = $c`;
- category: `taxonomy.primary IN cats OR list_has_any(taxonomy.alternates, cats) OR basic_category IN cats`;
- keywords: with `widen`, category **OR** `regexp_matches(lower(name), include)`; with `narrow`, category **AND** name;
- the area, and `NOT area` for each excluded area;
- `NOT regexp_matches(name, exclude)` and `names.primary IS NOT NULL`.

Search adds `OPEN` (`operating_status <> 'permanently_closed'`) and `CHANNEL` (any phone/email/website/social), then **keyset pagination** `AND id > $cursor ORDER BY id LIMIT n`. `nextCursor` = the last id when the page is full. Count returns `total`, `closed`, `no_channel` and `reachable` in one scan with `FILTER` clauses.

Category expansion before querying (`lib/categories.ts`):

- `expandCategories(ids)`: the chosen ids plus all descendants in the taxonomy tree (≤400).
- `relatedCategories(ids)`: climbs each id's hierarchy from its parent upwards. It collects sibling categories not already chosen until ≥25 or level 1 is reached (never a whole top-level group). It is used only to reach the 1,000-lead floor.

### 6.3 Category suggestion (`suggestCategories`)

1. Normalise (NFKD, strip marks, lower-case), and also try a naive singular (`ies→y`, trailing `s`).
2. Exact synonym hits from `lib/category-synonyms.json` (250+ Indian and English terms, for example "CA", "kirana", "PG", "coaching") are added first.
3. Fuse.js over synonyms and category names (`threshold 0.34`, `ignoreLocation`). Rank = Fuse score − 0.08 if it is a synonym − 0.01 × weight, where weight comes from how common the category is.
4. If an exact synonym matched (or `strict`), only fuzzy matches with score ≤ 0.15 are added.
5. `segmentSources(segment)` maps categories to OSM tag sets and Wikidata occupations through `lib/category-crosswalk.json`. Parents are inherited (`crosswalkFor`), but occupations are taken only from the category itself.

### 6.4 Fit scores (all 0–100, explained in `lead.reason`)

#### General campaigns: `assessFit()` (`lib/leadgen.ts:355`)

| Criterion | Points |
|---|---|
| Lead `industry` contains a >3-character word from a selected market name | 35 |
| `location` contains the campaign location | 25 |
| valid website | 15 |
| email or phone | 15 |
| valid source URL | 10 |

#### Gloss creators: `assessCreatorFit()` (`lib/gloss.ts:119`)

| Criterion | Points |
|---|---|
| Profession is one of the campaign's professions (12 if any known profession) | 25 |
| `location` contains the campaign city | 20 |
| ≥1 valid public profile link | 20 |
| Valid source URL (10) + manually verified (5) | 15 |
| Followers in the configured range (any known count if no range) | 10 |
| Completeness: 6 fields → `round(filled/6×10)` | 10 |

#### Lead projects: `projectFit()` (`lib/project-fit.ts`)

| Criterion | Points |
|---|---|
| Category: primary category in the segment's categories 30; any category 20; segment-label word in name/industry 10 | 30 |
| Include keywords hit ratio × 15 (15 when none set) | 15 |
| Distance: `20 × max(0, 1 − d/R)`, with R = localityKm, cityKm, 500 (state), 2500 (country) or 10000 (global) | 20 |
| Channels: 5 per distinct channel (phone, email, website, IG, FB, LinkedIn, YouTube, TikTok), capped | 20 |
| Source quality: `confidence×10`; else verified ≤2 years → 8, older → 5; else 4. **Plus** 5 if checked ≤90 days | 15 |

### 6.5 De-duplication

Three separate mechanisms exist, one per lead family.

**General / Gloss: `deduplicate(existing, incoming)`** (`lib/leadgen.ts:565`). It builds keys per lead (scoped by `campaignId`):

- creators: `ig:<handle>` and normalised profile URLs (`host+path`);
- OSM directory records: **only** their source record, so branches of a chain stay separate;
- other businesses: normalised website, and `name|location`;
- all: `src:<profileKey(source)>`.

An incoming lead is dropped if any key was seen.

**Discovery refresh: `mergeDiscovered()`** (`lib/discovery-engine.ts:624`). It matches on the source URL key. A match refreshes the lead (fills empty fields, moves `checkedAt` forward, updates followers, appends history). Otherwise the lead is added if `deduplicate` lets it through.

**Lead projects: `mergeProjectLeads()`** (`lib/dedupe.ts:165`), a three-level match:

1. **Strong:** any shared `sourceIds` entry (`ov:<GERS id>`, `fsq:<id>`, `osm:node/123`, `wd:Q…`).
2. **Near:** same `normalizeName()` (NFKD, `&→and`, strips "pvt/ltd/llp/the/co…") within the 3×3 neighbourhood of **geohash precision 7** cells (≈150 m), using `geohashArea()`.
3. **Weak:** a shared E.164 phone, registrable domain or Instagram handle, **and** both records within 250 m (`CHAIN_RADIUS_KM`). This keeps chain branches that share a call-centre number or brand website separate.

`registrableDomain()` handles common two-level suffixes (`co.in`, `com.au`, …) and returns "" for ~30 generic hosts (`linktr.ee`, `wa.me`, `facebook.com`, `justdial.com`, `business.site`, …), so they never cause a match.

On a match, `refreshLead()` merges source ids/links (≤50), fills empty fields, keeps the max confidence and the newer `checkedAt`, and **never changes delivery, outreach, stage or notes**. In the database, the `leads_dedupe` unique index on `(owner, campaign_id, dedupe_key)` guarantees uniqueness of the first source record.

### 6.6 Batch allocation (`lib/allocation.ts`)

Inputs: batch size, selected tiers with percentages, segment order, available candidates `{id, tier, segmentId, fit, distanceKm, name}`, and mode.

1. **Targets** with largest-remainder rounding (`targets()`): `raw = size×pct/total`, floor each, then give the remaining units to the largest fractional parts. Ties go to the nearer tier (stable sort). The sum always equals `size`.
2. **Queues:** for each tier, one queue per segment, each sorted by `orderBucket`: fit desc → distance asc → name → id. That makes the result deterministic.
3. **Round-robin** across segment queues inside a tier, so no single segment fills a tier.
4. **split mode:** take each tier's target. For tiers with a deficit, **spill outward first, then inward** (`[...after, ...before.reverse()]`) and record notes like `"City exhausted for Architects; 12 moved to State."`.
5. **nearest mode:** fill tiers in order until the size is reached.
6. Output: `ids`, `planned`, `actual.tiers`, `actual.segments` and `notes`, plus a shortfall note.

`planDelivery()` (`lib/ledger.ts`) first removes non-available and suppressed leads (`available()`), validates the size against `batchSizes`, and builds the `Delivery` record and the `DeliveryState` `{status:"given", id, givenAt, batch: seq}`. `undoError()` allows undo only for the latest `seq` and only when none of its leads has an outreach status other than `not_contacted`.

`needs()` (`lib/project-run.ts`) sizes discovery: for each tier × segment, `ceil(2 × tierShare / segments)` of the larger of the requested size and 1,000, so the pool holds roughly two batches' worth.

### 6.7 Discovery resilience (`lib/discovery-net.ts`, `lib/discovery-run.ts`)

- **Overpass failover** (`overpassFrom`): endpoint order `[main, mirror1, main, mirror2, mirror1, main]` within a total budget (85 s by default, 60 s for steps).
  - HTTP 429 → wait `Retry-After` (default 12 s), re-queue the same endpoint (at most twice).
  - A `remark` in the JSON (timeout or memory) is treated as **failure**, because the elements are then incomplete.
  - A 2 s pause between failures.
  - `overpass.kumi.systems` is deliberately excluded (the source comment says it silently returned incomplete data).
- **SPARQL:** 3 attempts with backoff of 2 s × attempt and a 70 s timeout.
- **Client orchestration:** at least 4 s between OSM calls; failed steps retried once after 15 s at each tier boundary; if a source still fails, all its wider steps are **postponed** and reported, so farther results never replace nearer ones; checkpoint saves at tier changes and every 5 steps.

### 6.8 Wikidata people search

Phase 1 (`wikidataCandidatesQuery`):

- `VALUES ?occ {…}` with occupation QIDs mapped from professions (for example makeup artist `Q935666`; generic "influencer" is excluded on purpose);
- `?p wdt:P27 wd:<country>` (citizenship), or `FILTER NOT EXISTS` for the global tier;
- published identifiers `P2003` (Instagram), `P2397` (YouTube), `P7085` (TikTok), `P2013` (Facebook), `P6634` (LinkedIn), `P856` (website);
- labels in 14 languages;
- paged by item number (`?num > after`), 1,500 per page (projects: 1,000).

Phase 2 (`wikidataPlacesQuery`, ≤300 places per query) resolves each person's residence or birthplace hierarchy. `classifyCandidates()` assigns each person to the city/state/country tier. People without a usable name or channel are counted as `invalid`.

### 6.9 Contact enrichment and checks (sources service)

**Enrichment** (`sources/enrich.ts`):

- Fetch the homepage, then one contact page (a linked `/contact…`, else `/contact`, else `/contact-us`).
- Extract only `mailto:` emails, `tel:` numbers (≥6 digits) and social profile links (Instagram/Facebook/LinkedIn/YouTube/TikTok, excluding share/intent/login/hashtag paths).
- **Safety:**
  - every hop (redirects followed manually, ≤3) must resolve **only** to public IPs (`privateAddress` blocks 10/8, 127/8, 0/8, 169.254/16, 192.168/16, 172.16/12, 100.64/10, IPv6 loopback/ULA/link-local, v4-mapped);
  - `robots.txt` is honoured with longest-match Allow/Disallow and agent groups;
  - at least 1 s between requests per host (a reservation slot per host);
  - 10 s timeout; 1 MB read cap; concurrency ≤6.

**Email check** (`sources/checks.ts`): a strict RFC-ish regex, then MX lookup.

- `ENODATA` / `ENOTFOUND` / `NXDOMAIN` → "no mail server".
- Other DNS errors → "unknown". It is not stored and is retried later.
- If the system resolver refuses, it switches to 1.1.1.1 / 9.9.9.9 (unless `LEADGEN_DNS` is set).
- Per-domain promise cache. **No SMTP probing.**

**Website check:** HEAD, falling back to GET on 403/405/501, with no redirect following.

- 2xx or 401/403/429 → live;
- 3xx → redirects;
- other → dead;
- abort → timeout.

The private-IP block applies here too.

### 6.10 Phones (`lib/phone.ts`)

The raw field is split on `; , / |` and double spaces. Each part is parsed with `libphonenumber-js/max` using the project country as default (IN). Valid numbers are typed `mobile` / `landline` / `either` / `unknown`. `normalizePhone` prefers a mobile number. WhatsApp links are offered only for `mobile` or `either` (`wa.me/<digits>?text=`).

### 6.11 Suppression matching (`lib/suppression.ts`)

The index is a `Set` of `"<kind>:<normalised value>"`. A lead matches if any of these is in the set:

- its phone (E.164);
- lower-case email;
- registrable domain of its website;
- Instagram handle;
- normalised **name**.

Marking a lead do-not-contact adds phone/email/domain/handle but **not** the name, because other outlets may share it. The CSV parser accepts a `value[,kind][,reason]` layout, one column per kind, or header-less cells with kind auto-detection (`detectKind`).

### 6.12 Templates (`lib/templates.ts`)

- A small hand-written parser: `{field}`, `{field|fallback}`, `{{`/`}}` escapes. Syntax errors are reported, never guessed.
- `render()`:
  - substitutes from `contextFor(lead, project)` (16 placeholders, for example `business_name`, `area`, `distance_km`, `my_pitch`, `cta`);
  - missing values without a fallback become `[field]` and are listed in `missing`;
  - **a line that consisted only of empty placeholders is removed**;
  - 3+ newlines collapse to 2.
- `canSend()` = no missing, unknown or syntax errors. Drafts that fail it are "blocked" in batch preparation.
- Template selection order (`pickTemplate`): segment-specific project template → project default for the channel → workspace default → built-in starter. `reviseTemplate` bumps `version` when the content changes. Contact events record `templateVersion`, so outcomes can be compared per version.
- Starter templates contain no promised results or prices, and include an opt-out line.

### 6.13 Gloss draft rules (`lib/gloss.ts → glossDraft`)

Branches on partnership (Creator Partner / Starter Prospect / Both), channel (Phone script, Follow-up, IG DM/WhatsApp short, Email long) and tone (Warm/Formal/Concise).

- Commission terms appear only if `gloss.commission` is set.
- The ₹199 offer appears only when `offerMode ≠ Omit`, and is labelled "proposed" in Proposed mode (`offerLine`).
- The same rules are passed to OpenAI as `glossAIRules`.

### 6.14 Outcome analytics (`lib/outcomes.ts`)

- `stageFor` maps the 10 outreach statuses onto the 7 legacy stages, so the pipeline and analytics stay consistent.
- `reached(lead, step)` decides funnel membership, including exits (for example "not interested" implies a reply).
- `insights()` groups given leads by tier, segment, channel and template version: given, contacted, replied, interested, won, bad contact. `rate = round(1000·n/d)/10`.
- `hints()` compares groups only when n ≥ 30.

### 6.15 Quotas, idempotency and cooldowns (Places / Instagram / Brave)

- **Provider config** (`providerConfig`): OSM is always enabled (cap default 40/day, max 100). Google and Apple are enabled only when **all** of these hold:
  - credentials present;
  - `PLACES_<P>_ENABLED=true`;
  - `PLACES_<P>_FREE_ALLOWANCE_CONFIRMED=true`;
  - `PLACES_<P>_ALLOWANCE_CHECKED_AT` is an ISO time less than 24 h old (so the owner must re-confirm daily).

  Periods: day (OSM, Apple) or month (Google). Caps are clamped (Google ≤7000, Apple ≤25000).
- **Reservation:** `INSERT OR IGNORE` the period row, then `UPDATE … SET used=used+1 WHERE used<cap RETURNING used`. No row means 429. Failed or timed-out requests stay counted (conservative).
- **Instagram:** a per-request claim row; hourly meter (60 per UTC hour) and daily cap (≤200); a shared pause row.
  - `instagramCooldown()` pauses for at least 1 h when `x-app-usage` / `x-business-use-case-usage` shows `call_count`, `total_cputime` or `total_time` ≥ 80, on HTTP 429, or on Meta error codes 4/17/32/613/80002.
  - It honours `estimated_time_to_regain_access` (minutes) and `Retry-After`.
  - Optional `appsecret_proof = HMAC-SHA256(app_secret, access_token)`.
- **Brave:** a per-request claim + daily cap (default 20, max 100). The query is `site:instagram.com <kw> <loc> -inurl:/p/ -inurl:/reel/ …`. `instagramProfileURL()` accepts only `https://(www.)instagram.com/<handle>/` and rejects reserved paths (`p`, `reel`, `explore`, `accounts`, …).
- **Apple:** a server JWT (ES256, `kid`, `iss` = team, 20 min, optional `origin`) is signed with WebCrypto from a PKCS#8 PEM. It is exchanged for an access token at `/v1/token`, cached in memory for at most 15 min.

### 6.16 OpenAI integration (`app/api/generate/route.ts`)

- **Endpoint:** `POST https://api.openai.com/v1/responses`, `store:false`, `AbortSignal.timeout(45000)`.
- **Structured output:** `text.format = {type:"json_schema", strict:true}` with a schema for `{markets[]}` or `{subject, body}`.
- **Prompting:** the instructions tell the model to treat user text as data, invent nothing, use heuristic scores only, and follow the Gloss rules for Gloss/creator leads. The **entire** validated request (campaign + lead, including contact details) is sent as `input`.
- **Output handling:** concatenate `output[].content[].text` of type `output_text` → `JSON.parse` → zod validation. Any failure → 503 with a user-friendly message. The UI falls back to templates.

### 6.17 XLSX writer and spreadsheet safety (`lib/xlsx.ts`, `lib/gloss.ts`)

- The writer builds a **stored (uncompressed) ZIP** with CRC-32, UTF-8 names, and minimal `[Content_Types].xml`, workbook, rels and styles. Worksheets use **inline strings** (`t="inlineStr"`), so Excel never evaluates text as a formula. Numbers are numeric cells. Column widths are set.
- Formula-injection protection when exporting text (`safeSpreadsheetText`, `toCSV`, `placesCSV`): values starting with `= + - @` (and tab/CR in `toCSV`) get a leading `'`. Plain `@handles` and phone numbers are left readable in the creator export.

### 6.18 Data extraction pipelines

- **Overture single country** (`scripts/overture-extract.mjs`):
  1. Resolve the latest release from the STAC catalog.
  2. DuckDB `httpfs` reads `theme=divisions/type=division_area` to get the country land bbox.
  3. `COPY (SELECT … FROM read_parquet('s3://overturemaps-us-west-2/release/<r>/theme=places/type=place/*') WHERE bbox within AND addresses[1].country = CC ORDER BY round(lat,1), round(lon,1), id) TO <CC>.parquet.tmp (zstd, 100k row groups)`.
  4. Rename, then record in the manifest.
- **All countries** (`extractAllCountries`, `scripts/extract-common.mjs`): one pass over the 16 source files, each written to `_staging` partitioned by `cc` (file pattern `p<idx>_*`), with `progress.json` for resume and 10 retries with growing waits. Then each country is compacted into one sorted file and recorded as soon as it is ready.
- **Foursquare** (`scripts/fsq-extract.mjs`): reads the gated Hugging Face dataset with `HF_TOKEN`, reshapes columns into the Overture layout, and maps Foursquare category labels to Overture ids (slug match, an override table, then `suggestCategories()` with `strict`). `fsq:remap` re-maps an existing extract without downloading again.


---

## Part 7: Execution and deployment

### 7.1 Processes at runtime (local)

| Process | Started by | Port | Role |
|---|---|---|---|
| Vinext dev server (Vite + Cloudflare plugin + Miniflare workerd) | `npm run dev` → `scripts/run-framework.mjs dev` → `node_modules/vinext/dist/cli.js dev --port 5187 --hostname 127.0.0.1` | 5187 | Serves React and the API routes inside a local Worker with a D1 binding |
| Sources service | `npm run sources` → `node --experimental-strip-types sources/server.ts` | 5188 (127.0.0.1 only) | DuckDB queries, enrichment, checks, Overture updates |
| Overture updater child | spawned by `POST :5188/update` | — | runs `scripts/overture-extract.mjs` |

The app works without the sources service. It reports "Sources service offline" and falls back to OSM and Wikidata.

### 7.2 Startup sequence (`npm run dev`)

1. `scripts/run-framework.mjs` reads `.sites-runtime/execution-profile.json` (`portable` when the file is absent, `managed-linux` in the original hosted sandbox). Portable: it imports the Vinext CLI **in-process** with `--port 5187 --hostname 127.0.0.1`.
2. `vite.config.ts`:
   - sets the Wrangler/Miniflare env (`CLOUDFLARE_CF_FETCH_ENABLED=false`, metrics off, log and registry paths under `.wrangler/`);
   - builds an in-memory Worker config: `main: "vinext/server/fetch-handler"`, `compatibility_flags: ["nodejs_compat"]`, D1 binding `DB` → database id `00000000-0000-4000-8000-000000000000` (from `.openai/hosting.json`);
   - plugins: `vinext()`, `sites({ mockAuth: true })` (local sign-in middleware), `cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] }, persistState?: LEADGEN_PERSIST })`;
   - file watching ignores `**/data/**` and `**/*.log` (the multi-GB Parquet files crashed the watcher with `EBUSY`).
3. Miniflare persists D1 at `.wrangler/state/v3/d1/` (or at `LEADGEN_PERSIST` to work on a copy).
4. A request to `/` → Vite middleware (auth) → workerd runs the Vinext fetch handler → App Router page / route handler. `import { env } from "cloudflare:workers"` gives `env.DB`.

### 7.3 Database connection and migrations

- **Local:** `npm run db:migrate` → `scripts/migrate-local.mjs` writes `.sites-runtime/local-db.json` (a Wrangler config pointing `migrations_dir` to `drizzle/`). It then runs `wrangler d1 migrations apply DB --local --persist-to .wrangler/state`. Wrangler tracks applied files in its `d1_migrations` table. The migrations are additive and safe on existing data. Leads embedded by pre-0001 versions are moved lazily by `loadWorkspace`.
- **Schema changes:** edit `db/schema.ts` → `npm run db:generate` (drizzle-kit) → new SQL in `drizzle/`.
- **Sites / Cloudflare:** the build copies `.openai/hosting.json` and `drizzle/` into `dist/.openai/` (`closeBundle` in `build/sites-vite-plugin.ts`). The hosting control plane injects the real D1 binding and applies migrations.
- **Vercel/Postgres:** apply `deployment/postgres-schema.sql` once to an **empty** database (it uses `CREATE TABLE`, not `IF NOT EXISTS`). `lib/postgres-d1.ts` opens a `pg.Pool` lazily from `LEADGEN_DATABASE_URL` with TLS pinned to `certs/supabase-ca.crt`.

### 7.4 Place-data setup

```
npm run overture:extract                # India, latest release (~470 MB, 20–30 min)
npm run overture:extract -- AE GB       # chosen countries
npm run overture:extract -- --all       # every country, resumable (~9 GB)
npm run fsq:extract                     # Foursquare India (needs HF_TOKEN in .env.local or the environment)
npm run fsq:remap                       # re-map Foursquare categories without re-downloading
npm run overture:taxonomy               # regenerate lib/overture-taxonomy.json and lib/countries.json
```

Everything under `data/` is git-ignored. The service discovers extracts through `data/<source>/manifest.json`.

### 7.5 Production build paths

#### A. Cloudflare / OpenAI Sites (original target)

`npm run build` → `vinext build` (or the bounded `scripts/build-verified.sh` in the managed sandbox) → `dist/server` (Worker modules) + `dist/client` + `dist/.openai/{hosting.json, drizzle}`. `npm start` runs it locally with `wrangler dev --config dist/server/wrangler.json --local`. The `tests/worker-smoke.mjs` test loads `dist/server/*.js` into Miniflare with an in-memory D1 and checks the authenticated routes.

#### B. Vercel (branch `codex/vercel-deployment`)

- `vercel.json`: framework `nextjs`, `buildCommand: next build --webpack`, `installCommand: npm ci`, region `bom1` (Mumbai).
- `next.config.ts`:
  - `serverExternalPackages: ["pg"]`;
  - includes `certs/supabase-ca.crt` in every function bundle;
  - a webpack `NormalModuleReplacementPlugin` swaps `cloudflare:workers` for `lib/vercel-env.ts`, so `env.DB` becomes the Postgres shim and other `env.X` read `process.env`.
- Required env (sensitive):
  - `LEADGEN_HOSTING=vercel`;
  - `LEADGEN_DATABASE_URL`;
  - `LEADGEN_LOGIN_PASSWORD`;
  - `LEADGEN_SESSION_SECRET` (≥32 characters);
  - plus any provider keys.
- `scripts/configure-vercel-env.mjs` pushes the matching env vars with the Vercel CLI (`env add … production --sensitive`). The team scope and project name are hard-coded.
- `scripts/migrate-workspace-postgres.mjs <path-to-local-d1.sqlite>` copies every table (`json_populate_recordset`, 250 rows per insert, `ON CONFLICT DO NOTHING`) inside one transaction and maps owner `local_seedy` → `leadgen-owner`. The local data is kept.
- `scripts/check-vercel.mjs <url>` checks that anonymous `/api/workspace` returns 401, signs in, and hits each API with the cookie.
- `.vercelignore` excludes `.env*`, `.dev.vars*`, `.wrangler`, `data`, `exports`, `node_modules` and so on.

On Vercel, the **sources service is not deployed**. The browser can reach it only if the user runs it locally **and** adds the deployed origin to `LEADGEN_ORIGINS` (the defaults allow only `127.0.0.1:5187` / `localhost:5187`).

### 7.6 Configuration reference (`.env.example`)

| Variable | Used by | Effect |
|---|---|---|
| `OPENAI_API_KEY`, `OPENAI_MODEL` | `/api/generate` | enable AI markets and drafts |
| `PLACES_DISABLED` | places, Instagram | kill switch |
| `PLACES_OSM_CAP`, `PLACES_OVERPASS_URL` | places | OSM daily cap (≤100), custom Overpass endpoint |
| `PLACES_GOOGLE_*`, `GOOGLE_PLACES_API_KEY`, `GOOGLE_MAPS_BROWSER_KEY` | places | Google live research |
| `PLACES_APPLE_*`, `APPLE_MAPS_TEAM_ID/KEY_ID/PRIVATE_KEY` | places | Apple live research |
| `INSTAGRAM_ENABLED`, `INSTAGRAM_ACCOUNT_ID`, `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_GRAPH_VERSION`, `INSTAGRAM_DAILY_CAP`, `INSTAGRAM_APP_SECRET` | Instagram lookup | Meta Business Discovery |
| `BRAVE_SEARCH_API_KEY`, `INSTAGRAM_KEYWORD_ENABLED`, `INSTAGRAM_KEYWORD_DAILY_CAP` | keyword search | Brave search |
| `LEADGEN_HOSTING`, `LEADGEN_DATABASE_URL`, `LEADGEN_LOGIN_PASSWORD`, `LEADGEN_SESSION_SECRET` | Vercel mode | Postgres + password sign-in |
| `LEADGEN_ORIGINS` | sources service | extra CORS origins |
| `LEADGEN_DNS` | sources service | DNS servers for MX checks |
| `LEADGEN_PERSIST` | `vite.config.ts` | alternative local D1 state folder |
| `HF_TOKEN` | `fsq-extract` | Hugging Face access |
| `OVERTURE_DATA`, `FSQ_DATA` | extract scripts | alternative data directories |

On the local Worker, secrets for `env.X` come from `.dev.vars` (Wrangler convention, as the README states). Scripts read `.env.local`.

### 7.7 CI and tests

- `.github/workflows/verify.yml` (push to `main`, PRs): Node 24 → `npm ci` → `npm run typecheck` → `npm test` (`node --experimental-strip-types --test tests/*.test.mjs`) → `npm run build` → `npm run test:worker`.
- Test suites:

  | Suite | Covers |
  |---|---|
  | `leadgen` | schemas, CSV, dedupe |
  | `gloss` | audience rules, fit, drafts |
  | `discovery` | query builders, failover, orchestration with fake fetch |
  | `custom-projects` | allocation, ledger, templates, outcomes, suppression |
  | `project-discovery` | top-up, pool cursors, related categories |
  | `foursquare` | category mapping |
  | `sources-service` | a real DuckDB over a tiny Parquet file: tiers, paging, CORS, checks |
  | `places` | real isolated D1 migrations, quota races, idempotency, evidence rules, handoff, suppression, cross-owner access |
  | `follower-range` | follower range parsing |

  `postgres-database.mjs` runs the places tests against Postgres when `LEADGEN_TEST_POSTGRES=true`.
- Locally: **104 tests pass** (verified in this setup on 29 Nov 2026).

### 7.8 Request handling in production

- **Cloudflare:** each request runs in a Worker isolate. D1 is accessed over the binding, and `db.batch` is transactional. Module-level caches (Nominatim throttle, Apple token) last only for the isolate.
- **Vercel:** each route runs as a Node serverless function in `bom1`. The `pg` pool is per function instance (max 3). Every D1-style call takes a pool client and wraps its statements in `BEGIN/COMMIT` with a 30 s statement timeout. Long discovery steps (Overpass budget up to 85 s, SPARQL up to 70 s × 3) can exceed the function's maximum duration on smaller Vercel plans (see Part 8).


---

## Part 8: Technical assessment

Findings are grouped by area and ranked **High / Medium / Low** by likely impact. Each cites the code it is based on. None of them was fixed: this is an assessment only.

### 8.1 Strengths

- Very disciplined validation: one set of zod schemas shared by client and server, with explicit size limits everywhere.
- Correct optimistic concurrency. The revision + write-token guard makes multi-statement saves atomic and stale tabs safe (`lib/workspace-store.ts:76`, `lib/project-store.ts:85`).
- Delivery state is protected from being overwritten by ordinary saves (the SQL `CASE … json_set` in the upsert).
- Honest failure reporting. Every source search becomes a report row.
- Good outbound-request hygiene: time budgets, mirror failover, `Retry-After`, Nominatim throttling, robots.txt, per-host politeness, SSRF checks on every redirect hop, response size caps.
- Pure, testable domain modules with dependency-injected `fetch`. 104 unit tests plus a compiled-worker smoke test in CI.
- Provider-cost controls: conservative quotas with atomic reservation, idempotency keys, Meta-aware cooldowns, and Google/Apple results never persisted.

### 8.2 Architectural weaknesses

| # | Severity | Finding | Evidence | Suggested improvement |
|---|---|---|---|---|
| A1 | **High** | **The whole workspace is loaded into the browser and partly re-validated on every save.** `GET /api/workspace` returns every lead of every campaign (this workspace already has 8,879). Each save runs `SELECT id, campaign_id FROM leads WHERE owner=?` over all leads, and `stateSchema` allows 200,000 leads. Memory, load time and save cost grow linearly. | `loadWorkspace`, `saveWorkspace` (`lib/workspace-store.ts:132-170`) | Paginated, per-campaign lead endpoints; server-side filtering using the virtual columns that already exist; validate only the campaigns touched by a save. |
| A2 | **High** | **Long-running work lives in the browser tab.** Discovery, top-up, enrichment, checks and the "daily" auto-refresh all stop if the tab closes. There is no scheduler. Auto-refresh runs only when someone opens the app. | `leadgen-app.tsx:495-512`, `lib/discovery-run.ts`, `lib/project-run.ts` | A server-side job runner (Cloudflare Queues/Cron, Vercel Cron + a job table) with resumable cursors; `pool` cursors already make this feasible. |
| A3 | Medium | **Campaigns, drafts and templates are an unindexed JSON blob** (≤1.5 MB). Any campaign edit rewrites the whole document and bumps the revision for the whole workspace, so two tabs editing unrelated campaigns conflict (409). | `workspaces.data` | Normalise campaigns/drafts into tables, or use per-campaign revisions. |
| A4 | Medium | **Two persistence dialects kept in sync by hand.** `deployment/postgres-schema.sql` is a manual port, and `postgres-d1.ts` rewrites SQL with regexes. A new SQLite-only construct (`INSERT OR REPLACE`, `strftime`, `||` on JSON, and so on) will break Vercel silently until runtime. | `lib/postgres-d1.ts:16-33` | Generate the PG schema from Drizzle (`dialect: postgresql`) or move queries to Drizzle with a dialect switch; run the Postgres test suite in CI. |
| A5 | Medium | **No middleware.** Auth, origin checks, size limits and error mapping are copy-pasted into 13 handlers, and they have drifted already: different 401 wording; GET exports skip `sameOrigin` (acceptable for GET) but also skip size and rate limits. | `app/api/*/route.ts` | A shared `withUser(handler, {origin, maxBytes})` wrapper or a Next middleware. |
| A6 | Medium | **`leadgen-app.tsx` is a 1,000-line god component** holding all state, orchestration and callbacks, with prop drilling to every page. | `app/leadgen-app.tsx` | Split into hooks or stores (`useWorkspace`, `useDiscovery`, `useLedger`); a URL router. |
| A7 | Low | Drizzle ORM is a dependency, and `db/index.ts` exposes `getDb()`, but nothing uses it. Raw SQL strings are spread across stores. | `db/index.ts` | Use it or remove it. |
| A8 | Low | The sources service is single-threaded with **one DuckDB connection and a serial queue**. Concurrent tabs or long `/search` scans block `/count` and `/lookup`. | `sources/overture.ts:197-213` | A small connection pool, or separate read connections per request (DuckDB supports concurrent readers). |

### 8.3 Security

| # | Severity | Finding | Evidence | Suggested improvement |
|---|---|---|---|---|
| S1 | Medium | **The sources service has no authentication.** Any local process (or any page whose origin is on the allow-list, including any other app on `localhost:5187`) can call `/update` (spawns a child process, input validated to country codes), `/enrich` (fetch arbitrary public URLs) and the check endpoints. `Access-Control-Allow-Private-Network: true` is sent. | `sources/server.ts:62-71` | A random per-start token shared with the app (for example written to `.sites-runtime/`); require it in a header. |
| S2 | Medium | **SSRF via DNS rebinding.** `isPublicHost()` resolves the name, then `fetch()` resolves it again. A rebinding domain can pass the check and connect to a private IP. | `sources/enrich.ts:30-35`, `sources/checks.ts` | Connect to the resolved IP (custom `lookup` in an undici `Agent`) or re-verify the socket's remote address. |
| S3 | Medium | **CSRF relies only on the `Origin` header, and a missing `Origin` is allowed** (`sameOrigin` returns true). Modern browsers send `Origin` on cross-site POST/PUT, so this is mostly fine. Older clients or some navigations (form POST from `null` origins is rejected, but absent headers are accepted) are weaker. | `lib/server-store.ts:6-11` | Require `Origin` (or `Sec-Fetch-Site: same-origin`) for mutations; SameSite=Lax cookies help in Vercel mode. |
| S4 | Medium | **Stateless owner sessions cannot be revoked individually.** The session is just `expiry.HMAC`, valid for 7 days. Logout only deletes the cookie client-side. A leaked cookie stays valid until expiry or secret rotation. | `lib/owner-auth.ts` | A server-side session table with an id, or a short TTL with rolling refresh. |
| S5 | Medium | **The single shared password is the only credential in Vercel mode.** There is no username, MFA or per-user identity. Every user maps to `leadgen-owner`, so multi-user use shares one workspace. | `app/chatgpt-auth.ts:22-25` | Use Supabase Auth or an OAuth provider; map users to owners. |
| S6 | Low | `x-forwarded-for` is trusted for rate-limit keys when `x-vercel-forwarded-for` is absent. That is fine on Vercel, but spoofable behind other proxies. | `app/api/owner-session/route.ts:16` | Trust only the platform header. |
| S7 | Low | **SQL built with string interpolation in two places.** The write token (a UUID, safe) and `undoBatch`'s `deliveryId` with manual `'`→`''` escaping. They are correct today but fragile. | `lib/project-store.ts:71,118`; `workspace-store.ts:120` | Bind as parameters (`?3`) like `commit()` does for leads. |
| S8 | Low | **Privacy:** with OpenAI configured, the full campaign and lead (email, phone, notes) are sent to OpenAI for each draft. `store:false` is set, but users are not warned in the UI. | `app/api/generate/route.ts:239` | Send only the fields the prompt needs; show a notice. |
| S9 | Low | The Google **browser** key is returned to any signed-in user via `{action:"map"}` (by design; it must be referrer-restricted in Google Cloud). | `app/api/places/route.ts:62` | Document and verify referrer restrictions. |
| S10 | Low | Local mock auth trusts any loopback client with the cookie value `1`. That is correct for dev, but `npm run dev -- --host 0.0.0.0` together with a proxy on the same machine could expose it. | `build/sites-vite-plugin.ts` | Keep dev bound to 127.0.0.1 (the default). |
| S11 | Info | `scripts/configure-vercel-env.mjs` hard-codes a Vercel team id and project name. Running it from another account fails, or targets the wrong project if the user has access. | the script | Take them as arguments. |
| S12 | Info | `.env.local` holds `HF_TOKEN` in plain text in the project folder (git-ignored). | `.gitignore` | Acceptable for local use; never commit it. |

### 8.4 Performance bottlenecks

| # | Finding | Evidence |
|---|---|---|
| P1 | Full-workspace load and in-memory filtering (A1). `filtered` is recomputed over all leads on each keystroke. `deduplicate()` / `mergeDiscovered()` rebuild key sets over **all** leads for every import or merge. | `app/leads.tsx`, `lib/leadgen.ts:565` |
| P2 | Each checkpoint save during discovery re-sends every lead touched since the last save and re-runs the server-wide lead id scan (P1 on the server). | `leadgen-app.tsx:407-433` |
| P3 | `placesSnapshot()` runs four write statements on **every GET** (retention and interruption) plus 3 × 2 provider queries. | `lib/places-store.ts:20-38` |
| P4 | `handoff()` loads the **entire workspace** (all leads) to add one lead, then forces the client to reload the entire workspace. | `lib/places-store.ts:115-136`, `places-discovery.tsx onHandoff → load()` |
| P5 | `eligibleContacts()` runs one `SELECT` per id (up to 1,000 round-trips). | `lib/places-store.ts:141-145` |
| P6 | Overpass country/state crawls are sequential with ≥4 s spacing. A state-by-state crawl takes about an hour, so OSM is skipped for Country/Global when Overture is available. | `lib/project-run.ts` |
| P7 | The sources service's serial DuckDB queue (A8). Radius queries are fast thanks to spatially sorted files, but `region` queries scan the whole country file. | `sources/overture.ts` |
| P8 | Vercel function duration limits: `/api/discover` and `/api/project-discover` can run up to ~85 s (Overpass budget) or longer (Wikidata 3 × 70 s), which exceeds the default limits on Hobby plans. `vercel.json` sets no `maxDuration`. | `lib/discovery-net.ts:48-52, 92-115` |

### 8.5 Incomplete, partial or inconsistent features

| # | Finding | Evidence |
|---|---|---|
| I1 | **Do-not-contact management has no UI.** `POST /api/projects {action:"suppress"}` (manual add, CSV import, remove) is implemented and tested, but never called from `app/`. Users cannot view, import or remove entries. Only the "Do not contact" status adds entries. | search for `"suppress"` in `app/` |
| I2 | **Clearing the workspace leaves orphaned data.** `emptyWorkspace()` + save deletes leads and campaigns, but `deliveries`, `contact_events`, `suppression` and all `places_*` rows stay. Ids are UUIDs, so the leftover rows will not collide with new campaigns, but they keep using storage. The do-not-contact list and Places history also survive a "clear", which users may not expect. | `app/insights.tsx:431`, `saveWorkspace` |
| I3 | **Deleting a project's leads or campaign does not delete its delivery or event rows.** There is no cascade (no FKs). | `lib/workspace-store.ts` |
| I4 | The workspace JSON export omits deliveries, contact events, suppression and Places data. It is not a full backup, and there is **no import** of it. | `app/insights.tsx:396` |
| I5 | **Dead code:** `sampleWorkspace()` (`lib/leadgen.ts:460`) and `Inbox` (`app/insights.tsx:228`) are unreferenced. `demoLeads()` is used only by tests. The "Run discovery" callback in campaign details is still named `onSamples`. | grep |
| I6 | "Notifications" is a dashboard visibility toggle only. Draft `scheduledFor` is a reminder date only. Neither sends anything, which could mislead. | `app/dashboard.tsx:96,218` |
| I7 | **Config-gated integrations are untested live in this repo:** Google, Apple, Meta Instagram, Brave and OpenAI rely on fixture tests (README: "live … integration and billing validation require the owner's accounts"). | `README.md`, `tests/places.test.mjs` |
| I8 | The Vercel deployment cannot use the Overture/Foursquare data unless the user runs the sources service locally **and** allows the deployed origin. In practice, hosted lead projects fall back to OSM and Wikidata only. | `sources/server.ts:17`, `lib/project-sources.ts:10` |
| I9 | `deliverBatch` records `delivered: plan.ids.length` even if some `UPDATE` rows did not apply (for example a lead's status changed between read and write inside the window). The revision guard makes this practically impossible, but the count is not re-derived from `meta.changes`. | `lib/project-store.ts:97-112` |
| I10 | The profile name defaults to "Rini" and the Vercel identity is hard-coded to "Rini Thomas". The app is effectively single-owner, branded "by Rini". | `lib/leadgen.ts:241`, `app/chatgpt-auth.ts:24` |
| I11 | `README.md` still says "No API keys are required" and describes Sites hosting first. It does not mention that `main` lacks the Vercel work, which lives on the `codex/vercel-deployment` branch. | README |
| I12 | The research snapshot (`lib/discovery.ts`) is hard-coded data dated 14 Sep 2026 and applies only to Pune. | `lib/discovery.ts:13-95` |

### 8.6 Code quality notes

- Several files are dense one-liners (`lib/places-store.ts`, `app/places-discovery.tsx`, `lib/places-providers.ts`), which hurts readability and review. The rest of the codebase is well commented.
- Consistent, explicit domain language: "Given", "pool", "tier", "segment", "evidence".
- Error messages are user-facing and actionable. Logging is minimal: no request ids, no metrics.
- Several features share partly duplicated helpers: three CSV parsers (`parseCSV`, `csvRows`, and the export cells) and two dedupe systems (`deduplicate` vs `mergeProjectLeads`).

### 8.7 Prioritised improvement plan

1. **Add the do-not-contact UI** (I1): list, add, CSV import and remove, using the existing endpoint. Low effort, closes a compliance gap.
2. **Fix workspace clear and campaign delete cascades** (I2, I3): delete `deliveries`, `contact_events` (and optionally `suppression` / `places_*`) for removed campaigns or the owner, in the same guarded batch.
3. **Authenticate the sources service** (S1) and **pin resolved IPs** in enrichment and checks (S2).
4. **Scale the lead path** (A1, P1–P2): per-campaign paginated lead APIs, server-side filtering on the virtual columns, saves validated per campaign.
5. **Move discovery to a server job runner** (A2, P8), keeping the browser as a progress viewer.
6. **Unify the database layer** (A4, A7): Drizzle with SQLite and Postgres dialects; Postgres tests in CI.
7. **Harden auth for hosted use** (S4, S5): real identity provider, revocable sessions, a required `Origin` / `Sec-Fetch-Site` on mutations (S3).
8. Refactor `leadgen-app.tsx` into hooks (A6), add a shared route wrapper (A5), and remove dead code (I5).


---

## Part 9: Changes made on 30 Nov 2026

Parts 1–8 describe the code as first read (commit `8b0d830`). These changes were made afterwards, while testing every feature and setting up lead projects for iSource India. Where an earlier section says otherwise, this part is current.

### 9.1 Bugs fixed

| Area | Problem | Fix |
|---|---|---|
| Origin check (`lib/server-store.ts`) | The 18 Nov Vercel commit compared the browser's `Origin` only with the `Host` header. In the Cloudflare Worker runtime that header is not the public host, so **every save and write in the built Cloudflare app returned 403 "Invalid request origin"**. The compiled-worker test failed. | Accept a match with either the `Host` header (Vercel) or the request URL's host (Cloudflare). The worker test passes again (89 checks). |
| Places Discovery (`lib/places-providers.ts`) | Every outgoing request used `fetch(…, { redirect: "error" })`, which the Workers runtime rejects. **OpenStreetMap, Google and Apple searches all failed instantly** with a generic 503. | Use `redirect: "manual"` and treat any redirect as "source unavailable", so redirects are still never followed. |
| Places Discovery OSM server | Only `overpass-api.de` was used. It is often "at capacity" (HTTP 502). | Try the same public mirrors as campaign discovery in turn (`overpassEndpoints`), unless `PLACES_OVERPASS_URL` is set. A rate limit (429) still stops at once. |
| Global-tier countries (`lib/project-net.ts → resolveCountry`) | Nominatim was called without search text and answered HTTP 400 "Nothing to search for" for **every** country. Global plans lost the OSM area id and Wikidata id, and each run waited about 1 s per country for nothing. | Send the English country name (`Intl.DisplayNames`) with the country-code filter, and keep the English name. |
| Global-tier top-up (`lib/project-run.ts`) | The lead target was counted for the whole Global tier, so **the first country in the list filled the quota and the other countries were skipped**. | The target is split across the Global plans and counted per country (`target()`, `available(plan, seg)`). |
| Global-tier batches (`lib/allocation.ts`, `lib/ledger.ts`) | Within the Global tier, batches took the best-scoring (usually nearest) country first. | `spreadByCountry()` interleaves each segment's ordered queue by country for the Global tier. Candidates now carry `country`. Other tiers are unchanged. |
| Overture update (`sources/update.ts`, `app/project-quality.tsx`) | `/update` accepted at most 20 countries, so "Update" failed for projects with more. An error response was stored as if it were the update status. The button listed every country and overflowed small screens. | Limit raised to 250; errors are shown as a toast; long lists read "Update N countries". |
| Leads page for lead projects (`app/leads.tsx`) | Filtering the Leads page by a lead project showed the campaign discovery panel ("Not run yet") and a **Run discovery** button that ran campaign-style discovery on the project. | A lead project now shows a notice pointing to its Lead Projects page with the last discovery date; campaign discovery skips lead projects. |
| Lint errors | 4 errors: impure `Date.now()` in render (`app/insights.tsx`), a ref written during render (`app/project-map.tsx`), setState synchronously in an effect and an `<a href="/">` page link (`app/leadgen-app.tsx`). | Fixed; lint reports 0 errors. |

### 9.2 New: research links (`lib/research-links.ts`)

These are ready-made web and LinkedIn searches for each lead project lead. The team opens them in their own browser; the app fetches and scrapes nothing.

- **Overseas leads** (country ≠ the project's home country):
  - procurement people, as a web search over public LinkedIn profiles and as a LinkedIn people search;
  - sourcing-need signals ("Indian suppliers", "China plus one", RFQ, tender…);
  - signs of an India sourcing set-up (sourcing office, international procurement office, supplier development);
  - LinkedIn posts.
- **Home-country leads** (possible suppliers): capabilities and certifications (ISO 9001, IATF 16949, AS9100), the supplier's own product pages, export track record, and owner or sales contacts.

They appear under **Research** in a project lead's outreach panel (Leads page) and as three columns in every project workbook: `Research: People`, `Research: Need / Capability`, `Research: India Set-up / Exports`. Results are unverified until the team checks them.

### 9.3 New category synonyms

`lib/category-synonyms.json` gained 53 engineering and sourcing terms (forging, foundry, CNC, press parts, electroplating, extrusion, springs, fasteners, heavy machinery, valves, pumps, oil and gas company, defence, aerospace, rolling stock, sourcing agent, procurement consultant, importer, industrial distributor…). Earlier, several of these returned nothing or unrelated categories in the project wizard.

### 9.4 Verification

Typecheck clean, lint 0 errors, 106 unit tests pass (2 new), production build succeeds, compiled-worker test passes (89 checks).
