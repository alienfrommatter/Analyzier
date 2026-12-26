# Phase 2 checklist: putting the Analyzer on the staging server

Work through this in order. Each step names who supplies it. **The commands are in `deploy/README.md`**; this list says what must be in place, and how to prove each piece works.

Tick a box only when you have seen the result yourself. Record what you saw (date, who, the output line) in the deployment log (Stack Standard §15.2) and in TASK-098 in hivenest-control.

## 1. Decisions the owner must make first

- [ ] **The staff organisation:** which Core organisation counts as HiveNest staff. This becomes `ANALYZER_STAFF_ORG_ID`.
- [ ] **The off-server backup copy:** where backups are copied. This becomes `BACKUP_COPY_CMD`, for example `rclone copy` to off-site storage.
- [ ] **The central log store:** where container logs are shipped.
- [ ] **Paid plan with R1?** Is the paid plan included with R1 websites? If yes, list those portal packages in `GRADER_PORTAL_PAID_PACKAGES`.
- [ ] **Working defaults approved:** the grade bands, pages per check (free 5, paid 25), Website Watch limits, and results kept 2 years.

## 2. What to collect from other teams

Keep every key in the secret store or `deploy/analyzer.env` (mode 600). Never put one in git, a chat or a ticket.

| From | What | Where it goes |
|---|---|---|
| Infrastructure | The staging server (Ubuntu LTS, Docker), two DNS names (API and dashboard), TLS | `deploy/README.md` "Server checklist" |
| Google Cloud owner | A PageSpeed Insights API key | `PAGESPEED_API_KEY` |
| **Core** | The Core address | `CORE_AUTH_URL` |
| Core | A service key for the **Analyzer itself** (principal `analyzer`), for calling Communications, Monitoring and CRM. For CRM it needs the scope `crm.task.from_finding` | `ANALYZER_SERVICE_KEY` |
| Core | A service key for **Client Portal** (`analyzer:read:report`, `analyzer:write:scan`, `analyzer:write:plan`) | Given to the portal team, not the Analyzer |
| Core | A service key for **AWEN** (`analyzer:write:scan`) | Given to the AWEN team (`ANALYZER_SERVICE_TOKEN`) |
| Core | One service key for **CLARUS** (`analyzer:read:report`), for all clients (DECISION-008 §2.14) | Given to the CLARUS team |
| Core | The permission `analyzer.findings.view` added and put on a staff role | Needed for the staff Findings screen |
| Client Portal | The address of its receiver for Analyzer events, and a shared token | `CLIENT_PORTAL_WEBHOOK_URL`, `ANALYZER_PORTAL_TOKEN` |
| Communications | Its address, and a template for Website Watch alerts | `COMMUNICATIONS_URL`, `ANALYZER_ALERT_TEMPLATE` |
| Monitoring | Its address, and a component key | `MONITORING_URL`, `MONITORING_COMPONENT_KEY` |
| CRM | Its address, and each client organisation set up in CRM | `CRM_URL` |

A connection that isn't ready yet can stay empty: that part is switched off, and the rest still works.

## 3. Deploy

- [ ] Server checklist done: firewall, reverse proxy with TLS, service user (`deploy/README.md`).
- [ ] `deploy/make-env.sh` run, and `deploy/analyzer.env` filled in from section 2.
- [ ] `docker compose up -d --build`: `migrate` exited (0), `app` is healthy, `worker` is running.
- [ ] The worker log says `browser ok: chromium ... (sandboxed)`.
- [ ] The dashboard is deployed (analyzer-dashboard `compose.yaml`).
- [ ] The backup is in cron, `BACKUP_COPY_CMD` is set, and the script no longer warns.
- [ ] Logs are shipped to the central store.

## 4. Prove each piece works

### The Analyzer on its own
- [ ] `/api/health/ready` gives `{"status":"ready"}`.
- [ ] **A real website is graded:** check a real public website as a guest on the dashboard. A grade comes back, the pages are listed, and the report says Google, the browser test and (if Google failed) Lighthouse ran.
- [ ] **Strictness check:** grade 3 or 4 websites you know (one good, one poor). Write down each grade and whether it feels right. Owner decision 2.1 asked for strict.
- [ ] **Without Google:** blank `PAGESPEED_API_KEY` for one check. The report shows phone and computer scores from "our own server", and the grade is A at most. Then put the key back.
- [ ] **Free limit:** an account's 11th check is refused with the upgrade message.

### Signing in and the paid plan (needs Core)
- [ ] A real Core account with the Analyzer service sees "Full reports, unlimited checks" and page-by-page faults.
- [ ] Staff Findings screen: a staff member with two-step sign-in sees findings; someone else gets the reason; the audit log names the person.

### Client Portal (needs the portal fixes)
- [ ] The widget call with the portal's real key gives 200; a wrong key or no key gives 401.
- [ ] The Website health page loads in the portal for a test client. This needs the portal's sign-in fix (TASK-098 §17).
- [ ] The portal receives `analyzer.report_ready` and shows the client a notice (FOLLOWUP-022 §2).

### AWEN websites (needs AWEN, see `integrations/awen-and-clarus/AWEN_PUBLISH_BRIEF.md`)
- [ ] Publish a test website from AWEN. The client's portal says "being checked", then shows the grade within a few minutes.
- [ ] Publish it again: a new check runs, and the client's free-check count doesn't change.
- [ ] With the Analyzer stopped, an AWEN publish still succeeds.

### CRM tasks (needs CRM's address and the key's CRM scope)
- [ ] A website with a "Fix now" problem gets one CRM task (worker log: `[auto-check] ... 1 CRM task(s)`). It doesn't get a second one on the next publish.
- [ ] "Add to our task list" from the portal creates a task for the signed-in person.

### CLARUS (needs the CLARUS owner to accept `RESULT_CONTRACT.md`)
- [ ] With its own key, CLARUS reads a client's latest result and sees the client's plan view (DECISION-008 §2.12).
- [ ] The CLARUS key can't start a check (403).

### Website Watch and alerts
- [ ] Switch Watch on for a test website you control and take it down. The alert reaches the portal and, for people who signed up on the public page, Communications. (Email only arrives once Communications has an email provider.)
- [ ] Monitoring shows `scan_engine`, `worker_heartbeat` and `browser` as healthy.

### Data safety
- [ ] **Backup and restore:** run `deploy/backup.sh`, then `deploy/restore-test.sh <file>`, and record `RESTORE TEST PASSED`. Confirm the copy reached off-server storage.
- [ ] **2-year clean-up:** the next morning, the worker log shows `[retention] ... deleted N check(s)` (N is 0 on a new server), and the audit log has `retention.purge`.
- [ ] **Upgrade and rollback:** deploy the next release, then roll back to the previous one (`deploy/README.md`). The site keeps working.

## 5. Sign-off

- [ ] Every box above is ticked, or written down as waiting on a named team.
- [ ] Results are recorded in TASK-098, with status READY FOR REVIEW.
- [ ] The owner has reviewed it. Production comes after that.
