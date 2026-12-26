# Deploying the Analyzer (staging and production)

The Analyzer runs with Docker Compose on one Ubuntu LTS server (HiveNest Stack Standard). The Compose project in this repo has four services:

| Service | Image target | What it does | Network |
|---|---|---|---|
| `postgres` | `postgres:17-alpine` | the database; never published | `db` only (no route out) |
| `migrate` | `migrate` | applies `./drizzle` with the migration account, then exits | `db` |
| `app` | `app` | the API, on `127.0.0.1:3100` | `db`, `out` |
| `worker` | `worker` | checks, Lighthouse and Website Watch, with sandboxed Chromium | `db`, `out` |

The **analyzer-dashboard** repo has its own `compose.yaml` and is deployed on its own, on `127.0.0.1:3200`.

**Setting up phase 2 staging?** Start with `PHASE2_CHECKLIST.md`: the decisions and keys needed from each team, in order, and the checks that prove each piece works. This file has the commands.

## Server checklist (once)

- Ubuntu LTS with Docker Engine and the Compose plugin.
- Firewall: only SSH, 80 and 443 open. The app ports are bound to 127.0.0.1.
- A reverse proxy with TLS in front of both, for example Caddy:
  ```
  analyzer.example.co.za { reverse_proxy 127.0.0.1:3100 }
  check.example.co.za    { reverse_proxy 127.0.0.1:3200 }
  ```
  Set `TRUST_PROXY=1` in `deploy/analyzer.env`. The app is reachable only through this proxy, so without it every guest seems to come from Docker's gateway address and all of them share one rate limit. The proxy must **replace** any `X-Forwarded-For` it receives, not add to it. Caddy's `reverse_proxy` does this by default.
- A service user that owns the checkout. Settings files are readable by that user only.

## First deployment

```bash
git clone <Analyzier> /opt/hivenest-analyzer && cd /opt/hivenest-analyzer
deploy/make-env.sh          # deploy/postgres.env, migrate.env, analyzer.env: random DB passwords, mode 600
$EDITOR deploy/analyzer.env # fill in the list below
export ANALYZER_VERSION=$(git rev-parse --short HEAD)
docker compose up -d --build
docker compose ps           # migrate "exited (0)", app "healthy", worker running
docker compose logs worker  # must say: "browser ok: chromium ... (sandboxed)"
```

What to fill in `deploy/analyzer.env` (each line is explained in `.env.example`):

- **Always:**
  - `CORE_AUTH_URL`
  - `TRUST_PROXY=1`
  - `PUBLIC_ALLOWED_ORIGINS` (the dashboard's https address)
  - `PAGESPEED_API_KEY` (without it every check is graded at most A)
  - `ANALYZER_STAFF_ORG_ID` (HiveNest's own Core organisation, for staff sign-in to the findings view)
- **Connections:**
  - `ANALYZER_SERVICE_KEY` (the Analyzer's own Core key)
  - `COMMUNICATIONS_URL`, `MONITORING_URL` and `CRM_URL`
  - `CLIENT_PORTAL_WEBHOOK_URL` and `ANALYZER_PORTAL_TOKEN`
- **What each service's owner must set up first** is listed in the main README, under "How it connects to the rest of HiveNest".

Dashboard (in the analyzer-dashboard checkout):

```bash
cp deploy.env.example deploy.env && chmod 600 deploy.env && $EDITOR deploy.env
docker compose --env-file deploy.env up -d --build
```

## Staging smoke test (before calling it done)

1. `curl https://analyzer.../api/health/ready` gives `{"status":"ready"}`.
2. The worker log says `browser ok ... (sandboxed)`. If Monitoring is connected, the `browser` check is healthy.
3. A call to `/api/v1/orgs/<org>/widget` with the portal's real key gives 200, a wrong key gives 401, and no key gives 401.
4. On the dashboard: check a real public website as a guest. A grade comes back, the pages are listed, and Google and the browser test both ran (the report's "how we tested" section).
5. Sign in with a real Core account that has the Analyzer service. The plan shows "Full reports, unlimited checks".
   Then check the findings page:
   - a staff member with two-step sign-in sees findings;
   - someone without two-step sign-in, or not in HiveNest's organisation, gets the reason;
   - the audit log names the person.
6. Switch Website Watch on for a test site you control, take the site down, and confirm the alert reached Communications.
7. Run a backup and a restore test (below), and record the result.

## Upgrades and rollback

```bash
deploy/backup.sh                                  # always before an upgrade: migrations only go forward
git fetch && git checkout <release>
export ANALYZER_VERSION=$(git rev-parse --short HEAD)
docker compose up -d --build                      # migrate runs first; app and worker wait for it
```

- **Rollback without a database change:** check out the previous release, set `ANALYZER_VERSION` to it, and run `docker compose up -d`. The old images are still tagged.
- **Rollback after a migration:** restore the backup taken just before the upgrade:
  1. `docker compose stop app worker`
  2. `docker compose exec -T postgres pg_restore -U postgres -d analyzer --clean --if-exists < file.dump`
  3. Start the old release.
- **Record** every deployed version, with its date and who deployed it, in the deployment log (Stack Standard §15.2).

## Backups

- **Daily backup.** `deploy/backup.sh` writes a `pg_dump` (custom format) to `/var/backups/hivenest-analyzer` and keeps 14 days. Run it from cron, for example `17 2 * * *`.
  - It must also copy each file **off the server**. Set `BACKUP_COPY_CMD`, for example `rclone copy` to off-site storage. Until that's set, the script warns on every run.
  - It runs as the PostgreSQL superuser, because the tables have forced row-level security and even their owner would back up nothing.
- **Results are kept 2 years** (DECISION-008 §2.13). The worker deletes older checks, alerts and finding history every day at 03:17 UTC, and logs `[retention] ... deleted N check(s)`. Each run is also written to the audit log as `retention.purge`. Backups keep their own 14 days, so deleted results disappear from backups 14 days later. The period is `ANALYZER_RETENTION_DAYS` (default 730).
- **Monthly restore test.** `deploy/restore-test.sh <file.dump>` restores into a throwaway container, counts the rows, and prints `RESTORE TEST PASSED`. Record that line.

## Why the worker's container settings look like this

The worker opens strangers' websites in Chromium, so it is the most exposed part. Its defences, in layers:

1. **Network:** the egress proxy (main README, "Real-browser test") refuses private, loopback and metadata addresses, and ports other than 80 and 443.
2. **Chromium's own sandbox:** it is kept **on**, which is why the worker runs as `pwuser`, not root. Chromium refuses its sandbox as root. To build the sandbox inside Docker, it needs:
   - `deploy/chromium-seccomp.json`: Docker's own default rules ([moby/profiles](https://github.com/moby/profiles)), plus one rule allowing `clone` and `unshare` for user namespaces. Nothing else is widened.
   - `CAP_SYS_CHROOT`, which is in Docker's defaults. Every other capability is dropped.
   - Under Docker that is all; no host setting is needed. Running the worker *outside* Docker on Ubuntu 23.10 or later as a normal user also needs `kernel.apparmor_restrict_unprivileged_userns=0`, or Chromium's sandbox won't start. The CI workflow sets this for its tests.
3. **Container:** read-only files, no new privileges, memory and CPU limits, and `init` to reap Chromium's processes.

- **Start-up check:** at start, the worker launches Chromium once. If that fails, it logs `BROWSER CANNOT START` and reports `browser` unhealthy to Monitoring.
- **Image notes:**
  - The worker image is about 1.4 GB, down from 4.4 GB.
    - It is Ubuntu 24.04 with Node 22, the same version as the other images.
    - It holds only Chromium's headless shell, copied from Microsoft's Playwright image for the exact `playwright-core` version. Full Chromium, Firefox, WebKit and ffmpeg are left out.
    - Lighthouse runs on the headless shell too. Full Chrome, even headless, calls Google on its own (account sign-in, push-messaging check-in), and CI caught that traffic going through the proxy.
    - It installs only the system libraries Playwright lists for Chromium.
    - It leaves out Next.js, which the worker never loads.
  - When upgrading `playwright-core`, change `PLAYWRIGHT_IMAGE` in the Dockerfile to the same version.
  - The image is about 4.4 GB, because it also holds Firefox and WebKit. A slimmer Chromium-only image is a later improvement.
- **Behind a TLS-inspecting proxy?** Pass its CA as a build secret: `docker build --secret id=build_ca,src=ca.crt ...`. It is used for `npm ci` only, and is never stored in an image.

## Logs and monitoring

- Each container logs to Docker's `json-file`, rotated at 5 × 20 MB. Ship these to the central log store.
- Health signals go to the Monitoring service: `scan_engine`, `worker_heartbeat` and `browser`.
