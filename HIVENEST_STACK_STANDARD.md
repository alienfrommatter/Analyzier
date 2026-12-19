# HiveNest Stack Standard

**Version:** 2.0 — 19 December 2026
**Status:** OWNER-APPROVED. Applies to every HiveNest repository.
**Authority records:**
- `hivenest-control/Project-Control/Task-Records/DECISION-007_TYPESCRIPT_EVERYWHERE.md` (one language, Next.js, no new Python)
- `hivenest-control/Project-Control/Task-Records/DECISION-006_STACK_STANDARD_TYPESCRIPT_PYTHON_POSTGRESQL.md` (PostgreSQL, PHP and Laravel retired; its Python part is superseded by DECISION-007)

**Supersedes:** version 1.0 of this file (which kept Python for platform APIs), the database part of `DECISION-001` (MySQL), and the "Laravel" backend line in `02_TECHNICAL_REQUIREMENTS.md` §3.1.

This file is identical in every HiveNest repository. Change it only in `hivenest-control` first, then copy it to every repo.

> **For anyone (person or AI) building in this repository:** read this file before writing code. New work must follow it. If this repository does not match it yet, see §8 for its migration path. Do not add new code in a stack this standard retires.

---

## 1. The stack in one table

**One language: TypeScript. One framework: Next.js. One database engine: PostgreSQL.**

| Layer | Standard | Notes |
|---|---|---|
| User interfaces (all of them) | **Next.js (App Router) + React + TypeScript** | Client Portal, Staff CRM, AWEN, Storefront, Analyzer dashboard, Core login pages, everything a person looks at |
| Platform APIs | **Next.js route handlers + TypeScript** | Core Identity, CRM, Payments, Provisioning, Accounting, Domains, Hosting, Email Hosting, Communications, Monitoring. A service with no screens is still a Next.js app that serves only `/api/...` routes |
| Background work | **TypeScript worker process** in the same repository, jobs queued in PostgreSQL (`pg-boss`) | Site scans, AI tasks, emails, provisioning steps: anything slower than a web request. No separate queue server |
| Analysis and AI engines | **TypeScript** | Analyzer scan engine (Playwright and Lighthouse are native to Node), CLARUS methodology, AI Workforce (official TypeScript AI SDKs) |
| Database | **PostgreSQL** | One database per service. No MySQL for new work (§3) |
| Validation | **zod** | Every input, every API, every server action |
| Styling and UI system | **Tailwind CSS + the AWEN design system** (tokens and components) | Shared components, not one-off styles |
| Orchestration | n8n, calling approved APIs only | Unchanged |
| Deployment | Docker Compose on Ubuntu LTS; Next.js built with `output: "standalone"` | Unchanged (Q-11) |

**Retired:**
- **Python:** no new Python services or features. Existing Python services are kept running, with bug and security fixes only, until their TypeScript replacement passes the same tests (§8). A specific need that truly has no workable TypeScript option (for example a machine-learning library) needs its own owner-approved decision record, and runs as an isolated service behind an API.
- **Plain PHP:** no new features in PHP. Existing PHP code is maintained only for security fixes until its replacement ships.
- **Laravel:** removed from the baseline. No Laravel service exists, and none is to be started.

Why one language: one set of rules, one type system shared from database to screen, one set of tools to secure, patch and test, and every developer (and AI) can work in every repository.

---

## 2. Versions

Use the current supported release of each, and keep it updated.

| Tool | Minimum |
|---|---|
| Node.js | 24 LTS (22 LTS is acceptable until its end of life in April 2027) |
| TypeScript | 5.x with `"strict": true` |
| Next.js | 16.x, kept on the latest patch |
| React | 19.x |
| PostgreSQL | 17 |

Next.js and React have had serious security fixes (for example, 2025 fixes for skipping middleware login checks and for server-side code execution). **Apply security patches within 7 days of release.**

---

## 3. Database rules (PostgreSQL)

1. **One database per service.** No cross-database foreign keys and no service writing to another service's database (locked Q-12). Services talk through APIs and events.
2. **Drivers and migrations:** Drizzle ORM, `pg` driver, `drizzle-kit` migrations.
   - Every schema change is a versioned migration file in git (`drizzle-kit generate`), applied by `drizzle-kit migrate`.
   - `drizzle-kit push` is for local development and CI test databases only, never production.
   - Never change a production schema by hand.
3. **Two database accounts per service:**
   - an **app** account that can read and write data but not change the schema;
   - a **migration** account used only by the migration step.
4. **Row-level security** on every table that holds customer (tenant) data, as a second wall behind the application's own checks.
5. **Use the right types:**
   - `jsonb` for document data (designs, settings);
   - `timestamptz` for all times;
   - `uuid` for identifiers that cross service boundaries;
   - `numeric` for money (never floating point).
6. **Backups are tested.** Automated daily backups, plus a restore test at least monthly, with the result recorded. A backup that has never been restored is not a backup.
7. **MySQL is legacy.** Existing MySQL services keep running until their planned migration (§8). New tables, services and features go on PostgreSQL. A service moving from Python to TypeScript moves to PostgreSQL in the same step.

---

## 4. Security rules (every repository)

A feature is not finished until all of these hold:

1. **One identity:** Core Identity is the only login authority. No local password tables in other services.
2. **Server-side permission check on every action.** Hidden buttons and middleware alone are not security. Check the session and permission inside each server action and route handler.
3. **Tenant isolation is tested:** an automated test proves one customer cannot read or change another's data.
4. **Validate all input** at the boundary with `zod`, including service-to-service calls.
5. **Parameterised queries only.** Never build SQL by joining strings. Drizzle does this for you; raw SQL must use the `sql` template tag.
6. **Secrets never enter git.** Use environment variables; keep `.env.example` with empty values. The same database password has already leaked in three repositories, so treat any secret found in code as compromised and rotate it.
7. **Sessions:** opaque high-entropy tokens, stored server-side only as a SHA-256 hash (locked); cookies `HttpOnly`, `Secure`, `SameSite`.
8. **Uploads:** check type and size, store outside the web root, serve through a controlled route.
9. **Rate limits** on login, signup, password reset, uploads and public APIs.
10. **Audit log** for every consequential action (who, what, when, before/after).
11. **Safe errors:** no stack traces, SQL or secrets shown to users or API callers.
12. **Security headers:** Content-Security-Policy, HSTS, `X-Content-Type-Options`, `frame-ancestors`.
13. **Server-only code stays on the server:** database, secrets and service keys live in modules marked `import "server-only"`, so they can never be bundled into a browser page.

---

## 5. Repository rules (every repository)

1. **Lockfile committed and in sync:** `package-lock.json`. CI installs with `npm ci`.
2. **CI runs on the repository's real default branch** and on every pull request: typecheck, lint, tests, build. A failing check blocks the merge.
3. **Protected default branch:** no force-push; changes arrive through reviewed pull requests once the team grows beyond one developer.
4. **Automatic dependency alerts** (GitHub Dependabot or equivalent) switched on.
5. **Tests:** Vitest for unit and API tests, Playwright for end-to-end tests. Every bug fix adds a test that would have caught it.
6. **Structure:** small focused modules (no giant files), comments that explain *why*, and the HiveNest build rules in `AGENTS.md` / `Agents.md`.

---

## 6. Service boundaries (unchanged)

- Core owns identity, organisations, memberships and entitlements.
- Staff CRM owns commercial configuration: products, plans, prices.
- Each service owns its own operational data.
- The Client Portal has no database of its own; it shows data from the services through their APIs.
- Full ownership rules are in `hivenest-control/Project-Control/30_PRODUCT_BASELINE_MATRIX.md`.

---

## 7. How to start a new service

| Kind | Start from |
|---|---|
| New user interface | Next.js App Router + TypeScript strict + Tailwind + AWEN design system components; Core Identity login; Vitest + Playwright |
| New platform API | Next.js App Router serving route handlers under `/api/v1/...` only; zod for every request and response; Drizzle + PostgreSQL; `/api/health` and `/api/health/ready`; Core Identity token checks on every route; an OpenAPI document generated from the zod schemas; Vitest API tests |
| Background jobs | A `worker` entry point in the same repository (`tsx src/worker.ts` in development, compiled in production) using `pg-boss` on the service's own PostgreSQL database; jobs are idempotent and retried with backoff |
| New database | PostgreSQL 17+, app and migration accounts, row-level security on tenant tables, migrations in git, backup and restore test |

---

## 8. Where each repository stands and where it is going

| Repository | Today | Target | Path |
|---|---|---|---|
| Awen | Next.js + PostgreSQL | Next.js + PostgreSQL | On target. Legacy PHP copy being removed (19 Dec 2026) |
| analyzer-dashboard | Next.js | Next.js | Keep; connect to the Analyzer API |
| crm-staff | Next.js | Next.js | Keep |
| clarus | Next.js + PostgreSQL; some PHP | Next.js + PostgreSQL | Retire PHP parts; methodology engine in TypeScript; fix migrations to run cleanly on PostgreSQL |
| analyzer | Plain PHP + MySQL | Next.js API + TypeScript scan worker + PostgreSQL | Rebuild; scans use Playwright and Lighthouse in the worker; its screens are `analyzer-dashboard` |
| storefront | Plain PHP + MySQL (`hivenest_main`) | Next.js + PostgreSQL | Rebuild; payment, provisioning, domain and hosting logic moves to those services' APIs |
| eye-website | Plain PHP (client website and CRM) | Next.js, or built in AWEN | Rebuild when next changed |
| clientportalcrm | Static HTML | Next.js | Rebuild as the Client Portal app |
| crm.hivenest.co.za | Static HTML | Next.js | Rebuild as the Staff CRM interface (align with `crm-staff`) |
| core-auth.hivenest.co.za | Static HTML (login, MFA, sessions pages) | Next.js | Rebuild the Core login interface |
| payments, provisioning, accounting, domains, hosting, emailhosting, communications, monitoring | Python FastAPI + MySQL | Next.js API + PostgreSQL | Rewrite in TypeScript, smallest first. Port each service's tests first, so the new service must pass the same checks before it replaces the old one |
| core-identity-api | Python FastAPI + MySQL (72 tests) | Next.js API + PostgreSQL | Rewrite last of the APIs. Its 72 tests become the contract; switch over only when all pass against the new service, with a rollback plan |
| crm-api | Python FastAPI + MySQL (239 tests) | Next.js API + PostgreSQL | Rewrite last, after Core Identity. Its 239 tests become the contract, same switch-over rule |
| hivenest-control | Documentation | Documentation | Holds the master copy of this file |
| practice | Practice CRM documents (separate product) | Same stack when built | Follows this standard if and when it is built |
| ai-solutions | Documents | TypeScript for AI work | Follows this standard |

**Until a Python service is rewritten:** it keeps running and gets bug and security fixes only. A significant new feature for it is the trigger to rewrite it first.

---

## 9. Changing this standard

Change it only with an owner-approved decision record in `hivenest-control/Project-Control/Task-Records/`. Update the master copy there, then copy it to every repository.
