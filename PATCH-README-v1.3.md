# Historical Fulfillment Cleanup v1.3 — bulk cleanup

Requires the working v1.2 deployment (all original app files restored). This is a four-file overlay, not a complete app. No new dependencies, database migrations, Shopify scopes, webhook registrations, or configuration changes.

## Install safely on macOS

Stop any cleanup currently executing and export the current results. From your existing `fulfillment-cleanup-app` terminal directory, check `git status --short` and back up/commit unrelated changes separately. Confirm `test -f app/root.jsx` succeeds. Do not replace folders in Finder.

Assuming the downloaded ZIP is in Downloads:

```sh
unzip -o "$HOME/Downloads/historical-fulfillment-cleanup-v1.3-patch.zip" -d .
node --test tests/fulfillment-cleanup.test.mjs tests/bulk-cleanup.test.mjs
npm run build
git status --short
```

Expected changes: `app/routes/app.cleanup.jsx`, new `app/lib/bulk-cleanup.js`, new `tests/bulk-cleanup.test.mjs`, new `PATCH-README-v1.3.md`. If unrelated changes or deleted files appear, stop and inspect. Only after both tests and build pass:

```sh
git add app/routes/app.cleanup.jsx app/lib/bulk-cleanup.js tests/bulk-cleanup.test.mjs PATCH-README-v1.3.md
git diff --cached --stat
git commit -m "Add sequential bulk fulfillment cleanup"
git push origin main
```

Verify Render deployment. No Shopify CLI deploy is required for this patch alone; v1.2 webhook configuration still needs its own deployment if not previously completed.

## Usage

Open the intended store, rescan after any manual cleanup, select only the relevant fee type, review/export the eligible list, then click Fulfill All. Confirm the store and count in the dialog. The app submits one authenticated request at a time with up to 25 items from the signed preview. The same server verification and fulfillment mutation as v1.2 are used, with notification disabled. Manual selection remains available when there is no bulk run. Do not run cleanup in another tab or process the same orders concurrently; temporarily disable overlapping automation if needed.

Pause and Cancel stop future batches, not a request already running. Resume works on the same open page with the original signed preview (one-hour expiry). Progress reflects confirmed responses only, and an error or unconfirmed response stops the queue. No blind mutation retries. Some requests may already have succeeded before a connection failure; wait until the request has settled and rescan in Shopify before restarting. Export the confirmed results before rescanning or closing the page. This is a foreground browser workflow, not a durable server job; a reload/navigation/restart loses the run report and requires a new scan. Do not close the app or switch stores while it runs. A fresh scan is required after completion, cancellation or error. Existing v1.2 eligibility (including financial-status rules) is unchanged. Review unpaid/partially refunded orders as appropriate before using Fulfill All; use manual selection or narrower scans when necessary.

## Verification

Seven existing v1.2 mocked tests and seven new bulk helper tests passed in Node 22. The modified JSX and helper parse successfully. The original project dependencies are from a macOS archive; no production build or live browser/Shopify/Render execution was performed for v1.3 here. Run the build locally before pushing. Test a small reviewed scan first, ideally with more than 25 items to verify a second batch; do not use production orders merely as test data without approval.
