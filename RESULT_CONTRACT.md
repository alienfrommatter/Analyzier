# Analyzer result contract, version 1 (for CLARUS and other services)

**Status:** PROPOSED. It needs acceptance by the CLARUS owner. `31_V1_TASK_FLOW_001_TO_LIVE.md` says: "Define and accept the Analyzer result contract before accepting the CLARUS integration."
**Covers:** the items in `14_ANALYZER_ARCHITECTURE_BLUEPRINT.md` §12 (hivenest-control), one per section below.
**Describes:** the code as it is on branch `claude/gifted-ptolemy-m1sbcy` (rules `2026.12.5`, report version 2). Where the code doesn't do something yet, this says so.

The Analyzer owns the original checks and results. CLARUS owns its marketing ratings and analysis. CLARUS reads Analyzer results through this contract. It doesn't copy the Analyzer's grade as its own rating, and it never invents a result when the Analyzer can't supply one.

---

## 1. Address and versions

- **Base:** `https://<analyzer host>/api/v1`.
- `/api/v2` is **not** a newer version. It is an alias kept for the PHP Client Portal: the same data, but `POST /scans` waits up to 120 s for the report. New callers use `/api/v1`.
- **Version fields in every report** (§7):
  - `provenance.report_version`: the shape of the stored report, currently `2`.
  - `provenance.rules_version`: the grading rules that produced it, for example `2026.12.5`.
  - The same scan always keeps the rules version it was graded with. New rules never regrade old scans.
- **Compatibility (proposed):**
  - Within `/api/v1` the Analyzer only adds fields and values. Callers must ignore fields they don't know.
  - Removing or renaming a field, or changing its meaning, needs a new path. The next free one is `/api/v3`, because `/api/v2` is taken by the alias. The old path keeps working for at least 90 days after the new one is announced in hivenest-control.

## 2. Who may call, and how (authentication and permissions)

- **Key:** a Core service key (`hnsp_...`) for the service principal `clarus`. Send it in `X-Service-Principal-Key`, or as `Authorization: Bearer hnsp_...`.
- **Checking:** the Analyzer checks each key with Core (`/v1/auth/service-principals/validate`) and caches the answer for 60 s.
- **When it fails:**
  - Every refused key gets the same `401`. The reason is logged only in the Analyzer.
  - If Core can't be reached, the answer is `503` with `Retry-After: 30`, never a guess.
- **Scopes for `clarus`:**
  - `analyzer:read:report`: every `GET`.
  - `analyzer:write:scan`: `POST /orgs/{org}/scans` and `POST /events/site-published`.
- Only the Client Portal may set a plan (`PUT /orgs/{org}/plan`). The Findings history (`/staff/...`) is for HiveNest staff only.

## 3. Organisation and target scope

- `{org}` is the **Core organisation id** (a UUID). The pattern also accepts short legacy ids for the PHP portal, but CLARUS must send the Core UUID.
- Every result is limited to that organisation, enforced twice: in the code, and by row-level security in PostgreSQL (tests: `tests/rls.test.ts`, `tests/portal-api.test.ts`).
- **A `clarus` key is not tied to one organisation.** Core service keys carry no organisation, so CLARUS can read any organisation's results, and is trusted to ask only for the clients it serves. **Owner decision (DECISION-008 §2.14, 2026-12-23):** keep it this way for now, and revisit if CLARUS is ever run by someone else.
- **Reads create accounts.** Reading an organisation the Analyzer hasn't seen before creates an empty account for it. That is harmless, but it isn't free of side effects.

## 4. Entitlement: what the client's plan unlocks

Reports are shown at the organisation's **current** plan. Upgrading unlocks the detail of earlier reports.

| Field | Free | Paid |
|---|---|---|
| grade, points, areas, Google numbers, problem labels, priority and hint | yes | yes |
| `what_is_wrong`, `how_to_fix`, `pages` on each problem | no | yes |
| `by_page` (faults grouped page by page) | no | yes |
| `locked` (how much is hidden, and an upgrade message) | yes | no |

`plan` in each report says which view was given. **Owner decision (DECISION-008 §2.12, 2026-12-23):** CLARUS sees what the client's plan allows, never more.

## 5. Result types

| Method and path | Result |
|---|---|
| `GET /orgs/{org}/sites` | `{sites: [{id, url, grade, points, checked_at, watch}], allowance}`. Latest grade per website. |
| `GET /orgs/{org}/sites/{id}/report` | `{site, report, history, watch, watch_options, allowance, crm}`. Latest report and the 12 most recent results. |
| `GET /orgs/{org}/scans/{id}` | One check: its state (§8), and the report once there is one. |
| `GET /orgs/{org}/sites/{id}/alerts` | Up to 50 Website Watch alerts: `{id, kind, severity, url, message, details, created_at, acknowledged_at}`. |
| `POST /orgs/{org}/scans` `{url}` | Starts a check. Answers `202` with `scan_id`; poll `GET /scans/{id}`. |
| `POST /events/site-published` `{org, url, site_ref?, kind?, display_name?}` | A free automatic check, run on **every** publish (DECISION-008 §2.18). Answers `202 scan_started`, or `202 check_in_progress` when that website is already being checked. |

**Important:** a check CLARUS starts with `POST /scans` uses one of the client's 10 free checks. The answer is `402 limit_reached` once they're used up. Prefer reading existing results; start a check only when the client has asked for one.

## 6. The report

Field by field (`report` in a site report, or the body of `GET /scans/{id}`):

| Field | Meaning |
|---|---|
| `url` | The website address checked |
| `checked_at` | When the check ran (ISO 8601, UTC) |
| `plan` | `free` or `paid`: which view this is (§4) |
| `grade`, `grade_meaning` | F, E, D, C, B, A, S, SS or SSS, and one sentence explaining it |
| `points`, `max_points` | Out of 1,000 |
| `grade_scale` | `[{grade, from_points}]`, the bands used |
| `why_not_higher` | Plain-language reasons a cap held the grade down |
| `website_could_be_opened` | `false` means nothing could be checked (grade F) |
| `warning_hacked` | Signs of tampering were found (grade F) |
| `areas` | The 10 areas in a fixed order: `{label, question, points, max, percent, status}`. `points` and `percent` are `null` when nothing in that area could be measured; the grade then counts it as zero |
| `problem_counts` | `fix_now`, `important`, `should_fix`, `nice_to_fix` and `passed` |
| `problems` | Most damaging first: `{id, area, label, priority, severity, hint}`, plus paid fields (§4) |
| `passed` | `[{area, label}]` |
| `google` | `{measured, source, mobile, desktop, error}`. Google's scores and timings, or our own Lighthouse run (phone, and desktop when there was time) when Google's test didn't answer. `source` says which: `google` or `lighthouse_on_our_server`; reports made before rules `2026.12.5` don't have it (§7) |
| `pages_checked` | How many pages were looked at (free 5, paid 25 at most) |
| `provenance` | §7 |
| `scan_id`, `site_id`, `scan_status` | Present on scan and site reports |

`problems[].id` (for example `seo.descriptions`) is stable within a rules version. It is the key for following a problem over time.

## 7. Provenance and timestamps

```json
"provenance": {
  "report_version": 2,
  "rules_version": "2026.12.5",
  "measured_by": { "google": true, "lighthouse_on_our_server": false, "real_browser": true }
}
```

- `measured_by.google`: Google's PageSpeed test answered.
- `measured_by.lighthouse_on_our_server`: Google's test didn't answer, so the speed numbers come from Lighthouse on the Analyzer's server. That is lab data, and the grade can't reach S, SS or SSS (cap: "Google's speed test did not run, so we cannot award an S grade.").
- `measured_by.real_browser`: the real-browser test ran (script errors, files that fail to load).
- Reports stored before these fields existed read as "not run" (`false`), never as missing.
- **Timestamps:** `checked_at` is when the check ran, and `history[].created_at` is when each earlier one was requested, both in UTC. CLARUS records these against its own outputs, so it can show which Analyzer result an output was based on.

## 8. Check states: complete, partial, failed

`scan_status` is one of:

| State | Report? | Meaning for CLARUS |
|---|---|---|
| `queued`, `running` | no | Not finished. Poll again (a check usually takes about a minute). |
| `done` | yes | Complete. |
| `partial` | yes | The website opened, but Google's speed test didn't answer. The report is usable but incomplete, and the grade is capped. Don't treat it as complete. |
| `failed` | no | The check broke on our side. The body has a plain `message`. |
| `blocked` | no | The address was refused as unsafe: internal, private or metadata addresses (SSRF rules). |
| `timed_out` | no | The website took too long. |

Only `done` and `partial` carry a report, and only they appear in `history`.

## 9. Severity and confidence

- `severity` is `critical`, `high`, `medium` or `low`. `priority` gives the same in plain words: "Fix now", "Important", "Should fix", "Nice to fix".
- Checks that pass are listed in `passed`. A check that couldn't be measured has severity `not_measured` inside the Analyzer. It isn't shown as a problem or a pass, and it adds nothing to its area.
- **No confidence values are produced.** A finding is either observed or not shown.

## 10. Rule and method identifiers

- `provenance.rules_version` names the rules.
- Each problem's `id` names the check.
- The rules and their weights are in `src/lib/grader/checks.ts` and `grade.ts`, and the product decisions are in `DECISION-008` (hivenest-control).

## 11. Evidence and its limits

Reports give findings, the pages they were found on (paid), and Google's numbers. They don't include raw page copies, screenshots or response bodies: the Analyzer doesn't keep them. Staff can see findings history across organisations through `/staff/...`; CLARUS can't.

## 12. Paging and size limits

| Result | Limit |
|---|---|
| `sites` | All of the organisation's websites, not paged (small in practice) |
| `history` | The 12 most recent results |
| `alerts` | The 50 most recent |
| `problems` | At most one per check (90 checks) |
| Pages per check | Free 5, paid 25 |
| Pages listed on one problem | 50 at most |
| Request body | 16 KB (`400` if larger) |

## 13. Errors

Every error is JSON: `{error, message}`. `message` is plain language, safe to show a person.

| Status | `error` | When |
|---|---|---|
| 400 | `Invalid request` | The body isn't JSON or is over 16 KB |
| 401 | `Unauthorized` | Missing or refused key, wrong service, or missing scope (always the same answer) |
| 402 | `limit_reached` or `plan_limit` | The free checks are used up, or the plan doesn't allow that Website Watch option. Includes `allowance` |
| 403 | `Forbidden` | The key is for a different organisation |
| 404 | `Not found` | No such website or check for this organisation |
| 422 | `Invalid request` or `bad_address` | Missing or invalid fields, or an address that can't be checked |
| 500 | `Server error` | Unexpected. Nothing secret is returned |
| 503 | `Unavailable` | Core couldn't confirm the key. Retry after `Retry-After` seconds |

## 14. Knowing when there is a newer result

- **Version 1 has no push to CLARUS** (owner decision, DECISION-008 §2.15, 2026-12-23). To see whether a website has a newer result, poll `GET /orgs/{org}/sites` and compare `checked_at` with the one CLARUS last used. Once an hour is plenty.
- A newer result supersedes, but doesn't change, the older one. Older results stay readable by `scan_id`.
- Website Watch alerts reach the client by email or message through Communications (template `analyzer.website_watch_alert`), and are readable by any caller through `GET .../alerts`. Nothing is pushed to CLARUS.
- A "new result" event for CLARUS is possible later, as an addition (§1).

## 15. Retention and deletion

**Owner decision (DECISION-008 §2.13, 2026-12-23): results are kept for 2 years.**
- Once a day (03:17 UTC) the worker deletes:
  - finished checks and their reports created more than 2 years ago;
  - Website Watch alerts and finding history older than that;
  - findings neither seen nor fixed in that time.
- Older results then answer `404`, and leave `history` and `sites`. CLARUS should keep its own record of which result it used (§7).
- **Kept:** accounts, websites, Watch settings, and the audit log. Checks still queued or running are never deleted.
- Deleting never gives free checks back: deleted checks that used the free allowance are remembered on the account.
- The period is the setting `ANALYZER_RETENTION_DAYS` (default 730, at least 30).

## 16. Open items before acceptance

1. The CLARUS owner accepts this contract, or asks for changes.
2. ~~Plan view for CLARUS~~: decided, the client's own view (§4).
3. ~~Retention period~~: decided and built, 2 years (§15).
4. ~~Organisation-bound keys~~: decided, one key for now (§3).
5. **A real CLARUS test:** run representative requests with CLARUS's own key against a staging Analyzer, including the failure cases (401, 404, partial, failed). That needs the staging server.

## 17. Tests behind this contract

| Contract area | Tests (in this repository) |
|---|---|
| Keys, scopes, 401 and 503 | `tests/service-key.test.ts`, `tests/portal-api.test.ts` |
| Organisation isolation | `tests/rls.test.ts`, `tests/portal-api.test.ts` |
| Plan views and provenance | `tests/plans-reports.test.ts` |
| Check states and limits | `tests/plans-reports.test.ts`, `tests/browser-grading.test.ts` |
| Unsafe addresses (`blocked`) | `tests/ssrf.test.ts`, `tests/browser.test.ts` |
| Hostile pages | `tests/html-depth.test.ts` |

These run on every push (`.github/workflows/ci.yml`).
