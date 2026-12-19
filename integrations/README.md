# Linking the Analyzer to the Client Portal, AWEN and Clarus

The Analyzer is a service with no screens of its own. Other HiveNest apps talk to it over HTTPS with a **Core service token** (an RS256 JWT that Core signs and the Analyzer checks against Core's public keys).

| Caller | Token `service` | Scopes | Uses |
|---|---|---|---|
| Client Portal | `client-portal` | `analyzer:read:report analyzer:write:scan analyzer:write:plan` | widget, reports, checks, Website Watch, telling the Analyzer the org's package |
| AWEN (builds and deploys R1 client websites) | `awen` | `analyzer:write:scan` | "this client website is now live" → one free automatic check |
| Clarus | `clarus` | `analyzer:read:report analyzer:write:scan` | the same event, and reading results through the API (Clarus keeps its own ratings) |

If the token carries an `org` claim it can only reach that organisation. Every failure returns the same `401`, and the reason is logged only in the Analyzer.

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

`partial` means the website opened but Google's PageSpeed test didn't come back, so the result is incomplete and the grade is capped.

Website Watch alerts are POSTed to `CLIENT_PORTAL_WEBHOOK_URL` as `website_watch.alert` with an `event_id`, so the portal can ignore duplicates.

## Drop-ins in this folder

- `client-portal/`: the PHP Client Portal files: `AnalyzerApiClient`, `WebsiteHealthController`, the Website health page and dashboard widget, and the CSS. They call `/api/v2`, which still works. The install steps are unchanged from the PHP Analyzer. **These are for the current PHP portal only.** The Stack Standard has the Client Portal being rebuilt in Next.js, and that version should call `/api/v1` and poll for results.
- `awen-and-clarus/analyzer-site-published.ts`: a server-only TypeScript helper. AWEN calls it once a deployment has passed verification and the site is really live. It is fire-and-forget with a 10 s timeout, so publishing never fails because the Analyzer is down.
