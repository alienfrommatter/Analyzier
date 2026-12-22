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

Two checks come from it: `ease.no_errors` and `trust.files_load`. With the browser test the report has 89 checks. Rules version `2026.12.2` added them; `2026.12.3` added the Lighthouse fallback.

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
- Each detail line says the numbers came from Lighthouse on our own server.
- It isn't Google's data, so the "no Google data, max A" cap still applies.
- It starts only if the scan has used less than 140 s, and stops after 75 s.
- Reports record `lighthouse_test` (ran, engine, error).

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

The caller needs a Core service token from `staff-crm` or `analyzer-dashboard` with scope `analyzer:read:findings`. A token limited to one organisation is refused.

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

Production: `npm run build && npm start` for the API (`output: "standalone"`), plus `npm run worker:start` for one or more workers. Health checks: `/api/health` and `/api/health/ready` (the second also checks the database).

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
- service-token checks
- **tenant isolation** (one organisation can't read another's sites, scans or alerts), at both the API and the **row-level security** layer, run as an ordinary database role
- the public guest scanner (rate limit, IP never stored)
- the guarded browser proxy, real Chromium and real Lighthouse (no route to loopback, private or metadata addresses or other ports; budget; credentials), and grading from browser results
- the findings history (open, worse/better, resolved only on a conclusive pass, reopened, safe replays) and the staff API (who may call, filters, literal search, audit)

## Not done yet (honest list)

- **Staff sign-in for the Findings screen.** The staff API is protected by a Core service token. The dashboard keeps that token on its server, and its staff view is off unless `ANALYZER_STAFF_VIEW=on`. Signing in individual staff through Core, and per-role permissions (blueprint 14 ANALYZER-S19), aren't built yet. Until they are, switch the view on only where staff alone can reach the dashboard.
- **CRM tasks from findings.** The blueprint (§6.6) lets a finding become a CRM task through the CRM's approved interface. That interface isn't defined yet, so findings link to no tasks.

- **Signed-in users of the public scanner.** Guests work, counted per hashed IP. Linking checks to a Core Identity login, and buying the paid plan directly, need Core and Payments and aren't built yet.
- **Lighthouse for desktop.** Our own Lighthouse fills in only the phone result. Desktop scores come from Google only.
- **Live crawl not exercised here.** The build sandbox has no internet, so real websites weren't fetched. The pipeline was checked end to end against a real PostgreSQL 16 (API, then pg-boss, then worker, then result).
