# Linking the Analyzer to the Client Portal, AWEN and Clarus

The Analyzer is a service with no screens of its own. Other HiveNest apps talk to it over HTTPS with a **Core service key** (`hnsp_...`), which Core issues to each service principal.
- Send it as `X-Service-Principal-Key: hnsp_...`, or as `Authorization: Bearer hnsp_...`, which the PHP drop-in uses.
- The Analyzer checks the key with Core (`/v1/auth/service-principals/validate`) and caches the answer for a minute. If Core can't be reached, the answer is `503`, never a guessed yes.

| Caller | Principal name | Scopes | Uses |
|---|---|---|---|
| Client Portal | `client-portal` | `analyzer:read:report analyzer:write:scan analyzer:write:plan` | widget, reports, checks, Website Watch, telling the Analyzer the org's package |
| AWEN (builds and deploys R1 client websites) | `awen` | `analyzer:write:scan` | "this client website is now live" → one free automatic check |
| Clarus | `clarus` | `analyzer:read:report analyzer:write:scan` | the same event, and reading results through the API (Clarus keeps its own ratings) |

Every refused key gets the same `401`, and the reason is logged only in the Analyzer.

## API (`/api/v1`, with `/api/v2` kept as an alias)

| Method and path | What it does |
|---|---|
| `POST /events/site-published` `{org, url, site_ref?, kind?, display_name?}` | First check of a new client website. It is free and doesn't count toward the 10. Returns `202 scan_started` (with `scan_id`), or `200 already_checked`. |
| `GET /orgs/{org}/widget` | The dashboard widget. Before activation it shows "Get a report on your current website standing". |
| `POST /orgs/{org}/activate` | The client switched the widget on. |
| `GET /orgs/{org}/sites` | Websites with their grade and Website Watch status. |
| `POST /orgs/{org}/scans` `{url}` | Starts a check. **v1:** returns `202` with `scan_id`; poll `GET /scans/{id}`. **v2:** waits up to 120 s and returns the report, like the PHP Analyzer did. Returns `402 limit_reached` when the free checks are used up. |
| `GET /orgs/{org}/scans/{id}` | `scan_status` (queued, running, done, partial, failed, blocked or timed_out), plus the report once it's ready. |
| `GET /orgs/{org}/sites/{id}/report` | Latest report, history, Website Watch status and options, allowance. |
| `PUT /orgs/{org}/sites/{id}/watch` `{on, frequency}` | Website Watch on or off. Returns `402 plan_limit` if the package doesn't allow that frequency. |
| `GET /orgs/{org}/sites/{id}/alerts` | The last 50 alerts. |
| `PUT /orgs/{org}/plan` `{package, expires_at?}` | Client Portal only. A business package unlocks the paid plan. |
| `POST /orgs/{org}/sites/{id}/findings/{check}/crm-task` | "Add to our task list". The Analyzer creates a CRM task for that problem **as the signed-in person**: send their Core session in `X-Core-User-Session`, because CRM only creates tasks for people. `{org}` must be the **Core organisation id**. The first call answers `201 {crm_task_id, created: true}`; repeats answer `200 {created: false}`. CRM's refusals are passed on in plain words: no permission (`403`), approval needed (`403`), organisation not set up in CRM (`404`). The site report's `crm` field shows whether this is available and which problems are already on the list. |

`partial` means the website opened but Google's PageSpeed test didn't come back, so the result is incomplete and the grade is capped.

Website Watch alerts are POSTed to `CLIENT_PORTAL_WEBHOOK_URL` as `website_watch.alert` with an `event_id`, so the portal can ignore duplicates.

## Drop-ins in this folder

- `client-portal/`: the PHP Client Portal files: `AnalyzerApiClient`, `WebsiteHealthController`, the Website health page and dashboard widget, and the CSS. They call `/api/v2`, which still works. The install steps are unchanged from the PHP Analyzer, plus one new route, `POST /website-health/task` (`task`), for the "Add to our task list" button. `ANALYZER_SERVICE_TOKEN` now holds the portal's Core service key. **These are for the current PHP portal only.** The Stack Standard has the Client Portal being rebuilt in Next.js, and that version should call `/api/v1` and poll for results.
- **Known portal problem (portal team, not this folder).** The current PHP portal checks sessions with `POST /v1/auth/me` and reads an `organisation_id` from the answer (`app/Auth/AuthService.php`). Core answers only `GET /v1/auth/me`, and has no `organisation_id` in it. Against the real Core, nobody would count as signed in, so the Website health page couldn't load. The portal needs to:
  - use `GET`;
  - pick the organisation from `GET /v1/organisations`, using Core's organisation id, which the task-list button also needs.
- `awen-and-clarus/analyzer-site-published.ts`: a server-only TypeScript helper. AWEN calls it once a deployment has passed verification and the site is really live. It is fire-and-forget with a 10 s timeout, so publishing never fails because the Analyzer is down.
