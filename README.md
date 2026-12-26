# HiveNest Analyzer (Next.js)

This service checks a website and grades it strictly, from **F to SSS on 1000 points**. It covers:

- speed (Google PageSpeed and the site's own response times)
- SEO and GEO (AI search)
- content, images, design, ease of use, trust and safety
- business growth and future-readiness

It also runs **Website Watch**, which alerts the client when their site goes down, may have been hacked, or changes unexpectedly.

This is the TypeScript rebuild of the PHP Analyzer, following `HIVENEST_STACK_STANDARD.md` v2.0 (DECISION-007):

- Next.js route handlers for the API
- a TypeScript worker with pg-boss for checks and Website Watch
- PostgreSQL with Drizzle

The PHP Analyzer stays as a reference and gets security fixes only until this version replaces it.

The service has **no screens of its own**. People use it through:
- **analyzer-dashboard**: the public "check my website" page (`/api/v1/public/...`)
- **the Client Portal**: the widget and Website health page (`/api/v1/orgs/...`)
- **AWEN**: when a client website (R1) goes live, the Analyzer runs one free first check
- **HiveNest staff**: the Findings screen in analyzer-dashboard (`/api/v1/staff/...`), later Staff CRM

## How it connects to the rest of HiveNest

Core Identity decides who is calling. Every other service is optional, and the Analyzer keeps working when it isn't set up or is down.

The result contract for CLARUS and other services (fields, versions, states, errors, retention) is in [`RESULT_CONTRACT.md`](RESULT_CONTRACT.md).

| Direction | Service | What happens | How it is protected |
|---|---|---|---|
| in | Client Portal, Clarus, AWEN | widget, reports, Watch, first check when an R1 site goes live (`/api/v1/orgs/...`) | Core service key (`X-Service-Principal-Key`, or `Authorization: Bearer hnsp_...`), checked with Core and cached 60 s; scopes `analyzer:read:report`, `analyzer:write:scan`, `analyzer:write:plan` |
| in | analyzer-dashboard, Staff CRM | Findings history (`/api/v1/staff/...`) | Core service key, scope `analyzer:read:findings`; from the dashboard **also** a signed-in HiveNest staff member (their Core session in `X-Core-User-Session`) |
| in | analyzer-dashboard | public check page, for guests and signed-in people (`/api/v1/public/...`) | guests: per-IP rate limit (the IP is hashed); signed in: the person's Core session, sent by the dashboard's server |
| out | Core Identity | checks service keys (`/v1/auth/service-principals/validate`) and signed-in people (`/v1/auth/me`, their organisations and services) | if Core can't be reached, callers get **503** with `Retry-After`; never a guessed yes |
| out | Communications | Website Watch alert emails for people who signed up on the public page (portal organisations are told through the Client Portal) | Analyzer's own key, `communications.send`; idempotency key `analyzer-watch-<event id>` |
| out | Monitoring | `scan_engine` and `worker_heartbeat` health | Analyzer's own key, `monitoring.ingest`; never stops a check |
| out | CRM | "add this problem to our task list"; and, for AWEN websites, a task for each "Fix now" problem automatically (`CRM_AUTO_TASKS`, through CRM's Analyzer intake route `/v1/crm/api/tasks/from-finding`) | "add" uses the **signed-in person's** Core session; automatic tasks use the Analyzer's own key, with scope `crm.task.from_finding`. The finding keeps the task id, so it can't be added twice |
| none | Payments | — | the Analyzer never takes money. A purchase becomes a Core subscription (service code `analyzer`) or the entitlement `analyzer.unlimited`, and the Analyzer reads that from Core |

### What each service's owner sets up

- **Core Identity**
  - Add the permission `analyzer.findings.view` to the catalogue, and give it to a staff role in the HiveNest organisation. Staff need two-step sign-in. Set that organisation's id as `ANALYZER_STAFF_ORG_ID`.
  - Service principals with keys:
    - `client-portal`: `analyzer:read:report analyzer:write:scan analyzer:write:plan`
    - `clarus` and `awen`: `analyzer:read:report analyzer:write:scan`
    - `analyzer-dashboard` and `staff-crm`: `analyzer:read:findings`
    - `analyzer` (the Analyzer's own key, `ANALYZER_SERVICE_KEY`): `communications.send monitoring.ingest`
  - Add the dashboard's address to `HN_CORS_ALLOWED_ORIGINS`, because people sign in from the browser straight to Core.
  - Paid plan: a service with code `analyzer` (or an entitlement `analyzer.unlimited`) that the organisation subscribes to.
- **Communications:** an approved template `analyzer.website_watch_alert` (email, `en`) using `{{website}}`, `{{what_happened}}`, `{{severity}}` and `{{page}}`.
- **Monitoring:** component `analyzer` with the checks `scan_engine` and `worker_heartbeat`.
- **CRM:** nothing extra. The person needs `organisation.update` in Core. If the organisation has an approval policy for creating tasks, CRM applies it and the Analyzer passes on its message.
- **Client Portal:** to offer "add to task list", call `POST /api/v1/orgs/{core organisation id}/sites/{site id}/findings/{check id}/crm-task` with its service key, plus the signed-in person's Core session in `X-Core-User-Session`.
- **Storefront:** the page in `NEXT_PUBLIC_ANALYZER_UPGRADE_URL` (in the dashboard) where people buy the paid plan.

## Packages

| | Free | Paid (unlimited) |
|---|---|---|
| Website checks | 10 | Unlimited |
| Pages per check | 5 | 25 |
| Report | Grade, Google numbers, a hint for each problem | Plus exactly what is wrong, on which page, and how to fix it |
| Website Watch | Weekly, home page | Hourly, daily or weekly, up to 10 pages |

- A client-portal **business package** unlocks the paid plan for that organisation.
- The automatic first check after a site goes live is free.
- Checks on sites that can't be opened never count toward the 10.
- On the free plan, the exact faults are removed **on the server**, not just hidden in the page.

## Grading (strict on purpose)

Ten areas add up to 1000 points:

| Area | Points |
|---|---|
| Speed | 150 |
| SEO | 130 |
| GEO / AI search | 110 |
| Content | 110 |
| Images | 80 |
| Design | 80 |
| Ease of use | 100 |
| Trust and safety | 90 |
| Business growth | 100 |
| Future-ready | 50 |

There are 87 checks, and partial coverage is squared, so 90% of pages correct scores 81%.

Grade bands: SSS 970, SS 930, S 880, A 800, B 700, C 600, D 480, E 350, F below 350.

Caps then limit the grade:

| Condition | Highest grade |
|---|---|
| Unreachable, or looks hacked | F |
| No HTTPS | D |
| 3 or more "fix now" problems | D |
| 1 "fix now" problem | C |
| Any "important" problem | A |
| No Google data | A |
| Any area below 90% | S |
| Any "should fix" problem, or any area below 95% | SS |

Every report stores its `rules_version`, so old results are never re-read under new rules.

## How a check runs

1. `POST` saves a **queued** scan. This step checks the allowance, refuses non-public addresses, and joins a check that is already running for the same site.
2. The worker picks up the job. It crawls the site (address re-checked with DNS, connections pinned to the checked address, every redirect re-checked, 3 MB and 20 s limits per page), runs Google PageSpeed, and grades the result.
   - **Hostile pages.** A page's HTML is untrusted, so before parsing it the worker measures how deeply the page is nested, in one fast pass (`src/lib/grader/html-depth.ts`).
     - Pages nested deeper than 512 levels, Chromium's own limit, are not parsed. The check `future.sound_structure` names them instead.
     - Without this, a 30 KB page could crash the parser, and a 3 MB one could hold the worker for minutes. Both HTML parsers available here slow down sharply on deep nesting.
     - The scan reads tags the way the HTML standard does, so tricks such as quoted `>`, `<div/>`, early-ending comments and HTML inside SVG can't hide nesting. `tests/html-depth.test.ts` compares the scan with the real depth parse5 builds.
     - The text patterns run on page text (email, street address) have bounded lengths, so long runs of text can't slow them down.
3. The scan finishes with one of these statuses:

| Status | Meaning |
|---|---|
| `done` | Full result |
| `partial` | Opened, but Google's test didn't return |
| `blocked` | The address isn't a public website |
| `timed_out` | Took longer than 4 minutes |
| `failed` | Something went wrong; the job is retried twice |

Queued checks already count toward the free limit, so sending many requests at once can't get past it.

## Real-browser test

Alongside Google's test, the worker opens the site in Chromium (`playwright-core`, `src/lib/grader/browser.ts`). It opens the home page first, then up to 4 inner pages one after another in the same tab, as a phone visitor clicking through would.

It measures:
- page-to-page load time (warm cache, scripts and pictures included)
- main content time (LCP), layout shift and blocking time, which are used only when Google's test didn't run
- words visible after scripts run
- uncaught script errors
- the site's own files that fail to load

Two checks come from it: `ease.no_errors` and `trust.files_load`. With the browser test the report has 90 checks. Rules version `2026.12.2` added them; `2026.12.3` added the Lighthouse fallback; `2026.12.4` added `future.sound_structure` (below); `2026.12.5` added our own desktop Lighthouse result.

**SSRF design (blueprint 14 §10).** The browser has no network of its own:
- All its traffic goes through a proxy inside the worker (`src/lib/net/egress-proxy.ts`). The proxy:
  - allows ports 80 and 443 only;
  - checks every address with the same public-address rule as the crawler, then connects to that exact address (no second lookup);
  - stops at a request and byte budget;
  - accepts only its own browser (random credentials), on 127.0.0.1.
- Chromium's own DNS is switched off (`--host-resolver-rules`), loopback isn't exempt from the proxy, and WebRTC can't use non-proxied UDP. Service workers and downloads are off.
- If a page sends the tab to another website, measuring that page stops.

`tests/browser.test.ts` runs real Chromium against a local site. Loopback, `localhost`, `::1`, private, metadata and non-web-port requests are all refused, and a separate server that counts hits stays at zero.

**Lighthouse on our own worker** (`src/lib/grader/lighthouse.ts`) runs only when Google's online PageSpeed test returns no phone result: no key, quota used up, or no answer. It uses the same Chromium, flags and guarded proxy. Puppeteer drives the tab, because it can answer the proxy's login for the tab Lighthouse opens.
- It has the same mobile settings and categories as PageSpeed. Its result is read the same way, so the Google-based checks can be measured.
- If Google gave no desktop result either, it then runs a second test with Google's desktop settings (Lighthouse's own `desktopConfig`), in the same browser. That fills in the computer score and the "phones as good as computers" check. It only starts if it can finish by 225 s into the scan (the scan is stopped at 240 s); the phone result is never risked for it.
- The report's `google` block holds these numbers, with `source: "lighthouse_on_our_server"` (Google's own: `"google"`), so the portal and dashboard can label them.
- Each detail line says the numbers came from Lighthouse on our own server.
- It isn't Google's data, so the "no Google data, max A" cap still applies.
- It starts only if the scan has used less than 140 s. The phone test stops after 75 s, the desktop test after 60 s or at the 225 s mark, whichever is sooner.
- Reports record `lighthouse_test` (ran, desktop_ran, engine, error).

Settings: `ANALYZER_BROWSER=on|off` (default on), `ANALYZER_LIGHTHOUSE=on|off` (default on; needs the browser) and `ANALYZER_BROWSER_PATH`.
- The worker needs Chromium: `npx playwright-core install chromium`, or point `ANALYZER_BROWSER_PATH` at an existing install.
- If the browser is missing or fails, the scan still finishes, and the browser checks show as not measured.
- Each running scan holds one Chromium (roughly 300–500 MB). Size the worker for its scan concurrency (3 by default).

## Findings history (staff view)

After each finished check, the worker updates the site's findings in the same transaction as the report (`src/lib/service/findings.ts`). There is one finding per site and check:

| Status | When |
|---|---|
| `open` | A check failed for the first time |
| `resolved` | A later check ran the same test and it **passed**, on at least as many pages as the check that last saw the problem |
| `reopened` | The problem showed up again after being resolved |

Each change is kept in `grader_finding_events` with the scan that showed it: opened, worse, better, resolved or reopened. Scan reports are never rewritten.

An inconclusive result never counts as a fix (blueprint 14 §6.8): the site was down, the check wasn't measured, or a smaller check (for example 5 free pages after 25 paid pages) passed. Replaying an older or the same scan changes nothing, so worker retries are safe.

Staff API, read-only, with system scope across all accounts:

| Route | What it returns |
|---|---|
| `GET /api/v1/staff/findings` | The list. Filters: `status` (open, reopened, resolved, unresolved), `severity`, `area`, `search`, `site`, `date_from`, `date_to`, `limit`, `offset` |
| `GET /api/v1/staff/findings/{id}` | Evidence (hint, detail, fix, pages), history, website and client. Every view is written to the audit log |

The caller needs a Core service key from `staff-crm` or `analyzer-dashboard` with scope `analyzer:read:findings`. A key limited to one organisation is refused.

The dashboard must **also** send the signed-in person's Core session (`X-Core-User-Session`). Staff CRM may send one too, and it is then checked. The Analyzer asks Core whether this person:
- is active;
- has **two-step sign-in switched on** (Core then accepts their session only after the code);
- is an active member of the HiveNest organisation (`ANALYZER_STAFF_ORG_ID`) with a role that holds `ANALYZER_STAFF_PERMISSION` (default `analyzer.findings.view`).

Each refusal says why (`signed_out`, `two_step_required` or `not_staff`), and the dashboard shows that reason. With no organisation set, nobody is staff (`not_configured`). Every finding a person opens is audited as `staff:<their Core id> via service:analyzer-dashboard`.

## Database accounts and row-level security

Tenant tables use **forced row-level security** (`drizzle/0001_row_level_security.sql`):
- Customer-facing API work runs in a transaction that sets `app.account_id`, so the database itself hides other accounts' rows, even from a query that forgets its account filter.
- The worker and account lookups use a connection started with `app.scope=system`.
- With neither set, the tables show nothing.

Use two accounts (Stack Standard §3.3). The app account must **not** be a superuser, because PostgreSQL skips row-level security for superusers. `/api/health/ready` returns 503 if it is one.

```sql
create role analyzer_migrate login password '...';   -- owns the schema, runs migrations
create role analyzer_app     login password '...';   -- the app and worker (DATABASE_URL)
create database analyzer owner analyzer_migrate;
\c analyzer
alter default privileges for role analyzer_migrate in schema public grant select, insert, update, delete on tables to analyzer_app;
alter default privileges for role analyzer_migrate in schema public grant usage, select on sequences to analyzer_app;
grant create on database analyzer to analyzer_app;     -- pg-boss creates its own "pgboss" schema on first start
```

Run `DATABASE_URL=<migrate account> npm run db:migrate`, then start the app and worker with the app account.

## Running it

```bash
cp .env.example .env               # fill in DATABASE_URL, CORE_AUTH_URL, GUEST_HASH_SECRET...
npm ci
npm run db:migrate                 # drizzle-kit migrate (versioned SQL in ./drizzle)
npm run dev                        # API on :3000
npm run worker                     # background checks + Website Watch (every 5 minutes)
```

Production runs in Docker Compose: see **[deploy/README.md](deploy/README.md)** for the images, settings, TLS, backups, upgrades and rollback.
Without Docker: `npm run build && npm start` for the API (`output: "standalone"`), and `npm run build:worker && npm run worker:start` for one or more workers. Migrations: `DATABASE_URL=<migrate account> npm run db:migrate:prod` (after `build:worker`).
Health checks: `/api/health` and `/api/health/ready` (the second also checks the database).

## Tests

```bash
npm run typecheck && npm test && npm run build
```

The tests use an in-memory PostgreSQL (PGlite) with the real migrations, and make no network calls. They cover:

- SSRF refusals (private, loopback, link-local, metadata, IPv4-mapped and encoded addresses)
- the crawler and grading caps
- the free allowance and burst protection
- idempotent jobs
- free versus paid report content
- Website Watch alerts
- Core service keys (cached, refused, Core down gives 503), signed-in people and paid plans from Core subscriptions and entitlements, Communications alerts, Monitoring reports, and CRM tasks (made once, even when asked twice at the same time)
- **tenant isolation** (one organisation can't read another's sites, scans or alerts), at both the API and the **row-level security** layer, run as an ordinary database role
- the public guest scanner (rate limit, IP never stored)
- the guarded browser proxy, real Chromium and real Lighthouse (no route to loopback, private or metadata addresses or other ports; budget; credentials), and grading from browser results
- the findings history (open, worse/better, resolved only on a conclusive pass, reopened, safe replays) and the staff API (who may call, filters, literal search, audit)

## Websites AWEN builds

Every time AWEN publishes a client website, the Analyzer checks it for free (DECISION-008 §2.16–2.19).
- The client sees the report in their Client Portal straight away. Their widget is switched on for them, and the portal is sent `analyzer.report_ready`.
- "Fix now" problems become staff CRM tasks automatically (`CRM_AUTO_TASKS`, on by default). The Analyzer's Core key needs the CRM scope `crm.task.from_finding`.

Details: `integrations/README.md`; code: `src/lib/service/auto-check.ts`.

## Keeping results (2 years)

Once a day the worker deletes results older than `ANALYZER_RETENTION_DAYS` (default 730 days, the owner's decision in DECISION-008 §2.13):
- finished checks and their reports;
- Website Watch alerts;
- finding history;
- findings neither seen nor fixed in that time.

It never deletes accounts, websites, Watch settings, the audit log, or checks still running. Checks that used the free allowance are remembered on the account first (`expired_counted_scans`), so deleting old results never gives free checks back. It works in batches of 1,000 and refuses any period under 30 days (`src/lib/service/store.ts`, `purgeOlderThan`; tests in `tests/retention.test.ts`).

## Not done yet (honest list)

- **The staff permission must be added in Core.** Staff sign in through Core, but Core's permission list is fixed in its code (`app/authorization.py`) and has no Analyzer permission yet. Until Core adds `analyzer.findings.view`, it can't go on a role, so nobody can open the findings view. That's safe, but it needs the Core team. The finer per-role design (blueprint 14 ANALYZER-S19) is still open.
- **Buying the paid plan.** People sign in through Core, and a Core subscription or entitlement unlocks the paid plan. But Payments is at Phase 1 (no card provider), and nothing yet turns a payment into a Core subscription. That is Storefront, Commerce and Payments work.
- **Alert emails actually arriving.** The Analyzer hands alerts to Communications correctly, but Communications Phase 1 has no email provider, so it marks them failed (the worker logs this). Portal organisations still get alerts through the Client Portal.
- **Core JWTs.** Core issues opaque keys and sessions, not signed tokens, so there's nothing to check offline. `CORE_JWKS_URL` stays empty until Core publishes one.
- **Live crawl not exercised here.** The build sandbox has no internet, so real websites weren't fetched. The pipeline was checked end to end against a real PostgreSQL 16 (API, then pg-boss, then worker, then result).
