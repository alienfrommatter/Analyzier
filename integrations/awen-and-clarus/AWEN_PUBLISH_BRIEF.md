# Brief for the AWEN team: tell the Analyzer every time a website is published

**From:** the Analyzer (Analyzier). **Owner decisions:** DECISION-008 §2.16–2.19 (hivenest-control). **Tracked in:** FOLLOWUP-022.

## What the owner wants

The owner's words: "when Awen platform generates a websites we need analyzer and audit the websites generate a report and send to the clients client portal crm."

Every time AWEN publishes a client's website, the Analyzer checks it, free, and the report shows straight away in the client's portal. AWEN's part is one call after each successful publish. Everything after that (the check, the portal widget, the "report ready" notice, staff CRM tasks) is the Analyzer's job and is already built.

## What AWEN has today (read from `awen` master `3f735a3`, 2026-12-26)

- **The Next.js app is AWEN's future** (Stack Standard §8: "Legacy PHP copy being removed"). It has `website_projects` with `domain`, `published_version` and `last_publish`, but **no step that deploys a website yet**. `publishCanvasDesign` publishes a design to Downloads, not a website.
- **The legacy PHP copy does deploy** (`services/BuilderEngine.php` `buildSite()`, which calls the Hosting service). Don't add the call there: that code is being removed.
  - Two things to know if you look at it: `controllers/BuilderController.php` calls `buildSite($siteId, $outputDir)`, but the engine takes one argument.
  - The controller then sets the published address from `$result['pages'][0]['file']`, which the engine doesn't return. The engine returns `url`.
- **Brands have no Core organisation id.** `brands` has no column linking a brand to the client's Core organisation. The Analyzer needs one, because that's how the report reaches the right client's portal.

## What to build in AWEN (Next.js)

1. **Link each brand to its client's Core organisation.** Add a column such as `core_organisation_id` (a UUID, the same id the Client Portal uses), set when the brand is created for a client.
   - Without it, the Analyzer can't put the report in the right portal, so skip the call for brands that don't have one, and log that.
2. **Website publishing**, when AWEN builds it: deploy through the Hosting service, wait until the site is really live, then record `published_version` and `last_publish`.
3. **After every successful publish, call the Analyzer.** This means every publish, not only the first: a republish is checked again, for free.
   - Copy `analyzer-site-published.ts` (next to this file) to `src/lib/analyzer.ts` and call it from the server action that publishes:

```ts
import { notifyAnalyzerSitePublished } from "@/lib/analyzer";

// after the deployment is verified live:
if (brand.coreOrganisationId) {
  const r = await notifyAnalyzerSitePublished({
    orgId: brand.coreOrganisationId,
    url: liveUrl,              // e.g. https://www.example.co.za: the public address, not an internal one
    source: "awen",
    projectId: website.id,
    displayName: brand.tradingName ?? brand.name,
  });
  if (!r.ok) console.warn("[analyzer] not told about publish:", r.reason); // never fail the publish
}
```

   - **Server-side only.** The helper reads a secret key from the environment.
   - **Never let it fail or slow the publish.** It has a short timeout and returns `{ok:false}` instead of throwing. Log it and move on.

4. **Settings**, kept in the secret store, never committed:

| Setting | Value |
|---|---|
| `ANALYZER_API_BASE_URL` | The Analyzer's address on that server, e.g. `https://analyzer.hivenest.co.za` |
| `ANALYZER_SERVICE_TOKEN` | A Core service key (`hnsp_...`) for principal **`awen`**, with scope **`analyzer:write:scan`**. Core issues it. |

## What the Analyzer answers

| Answer | Meaning |
|---|---|
| `202 {status: "scan_started"}` | A new check started. The report appears in the portal in about a minute. |
| `202 {status: "check_in_progress"}` | A check of this website is already running (e.g. two publishes close together). That check covers this publish. |
| `401` / `403` | The key is wrong or lacks `analyzer:write:scan`. |
| `422` | A bad organisation id or website address, or an address the Analyzer won't check (for example a private or internal one). Use the website's public address. |

## How to test it (staging)

1. Publish a test brand's website.
2. Within a minute, the Analyzer's audit log shows `scan.auto_first` (or `scan.auto_publish` for a republish) and `widget.activate`.
3. The client's portal widget says "Your website is being checked", then shows the grade.
4. Publish again: a new check runs. The client's free-check count stays the same.
5. Stop the Analyzer and publish: the publish still succeeds, and AWEN logs the warning.

## Not AWEN's job

- Fixing the problems the report finds: that's a later step (blueprint 14 §14, "AWEN fix requests"), not designed yet.
- Sending the report to the portal or creating CRM tasks: the Analyzer does both.
