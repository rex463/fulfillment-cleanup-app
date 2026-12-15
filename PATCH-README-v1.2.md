# Historical Fulfillment Cleanup — v1.2 patch

Apply to `shopify-fulfillment-cleanup/app-ui/fulfillment-cleanup-app/` (the folder containing package.json). This is a replacement-files patch, not a standalone app. Back up your current files and commit state first. Merge the included `app/` and `tests/` folders into the existing project; do not delete other existing files. Replace the three included TOML files only if your current local configurations still match the uploaded archive, otherwise merge only the webhook topic change into your current configs.

## What changed
- Existing four approved Dropship SKUs retained; `DROP-SHIP-FEE-1`, `-2`, `-3` added to the shared classifier. The Dealer Portal export contained 251 pending lines with these approved SKUs and one SKU-less pending fee. The SKU-less fee is flagged for manual review, not automatically fulfilled.
- Manual scan defaults to January 1 of the browser's current year through its current local date, with editable fields. The scan uses UTC calendar-day boundaries, including the entire selected end date. This is a scan filter, not a fulfillment timestamp override.
- Smaller GraphQL queries, pagination at all three scan levels, read throttling retries, store and scan diagnostics, and visible API errors. Missing historical access generates a warning; inaccessible fulfillment orders are counted separately.
- Review tokens signed with the existing app secret, tied to the authenticated store, and expire after one hour. Rescan after each batch. First 25 eligible items selected by default, with maximum 25 per manual fulfillment request to reduce long-running requests. Exact line verification and customer-notification suppression retained. Cancelled and fully refunded orders skipped.
- Auto Fulfill uses Shopify's `fulfillment_orders/order_routing_complete` webhook instead of `orders/create`, which can run before routing. The existing `/webhooks/orders/create` endpoint is reused for compatibility. It resolves the fulfillment-order GID to its parent order and rechecks saved shop settings. Failed attempts return HTTP 503 for Shopify delivery retries; duplicate/overlapping work is serialized per shop/order within a running process and remaining quantities are rechecked. This is not a durable queue or distributed lock. Shopify's webhook time limits/retries still apply; check delivery logs, especially on Render cold starts. No automatic catch-up of old orders is added.
- React Router fetcher forms and route-level Shopify authentication boundaries reduce navigation/reload issues. Actual repeated-open redirects may still be caused by production credentials/session storage and must be verified live. Existing authentication distribution, API credentials, database schema, scopes, URLs and dependency versions are preserved.

## Deploy (existing production app, no new app)
1. Disable Auto Fulfill in both stores before rollout if currently enabled; keep it disabled until a successful controlled test. If settings cannot be saved, inspect Render logs first. Ensure the production SQLite database is backed up and Render persists it across deploys/restarts; do not overwrite it with a local database. Verify the Render app key matches the production registration's client ID without sharing secrets. If SQLite is on an ephemeral filesystem, configure persistent storage and a migration plan before relying on automation. No database migration is included in this patch.
2. From the existing app directory, merge the files, then run:

   ```sh
   node --test tests/fulfillment-cleanup.test.mjs
   npm run build
   git status --short
   git add app/lib/fulfillment-cleanup.server.js app/lib/scan-dates.js app/routes/app.cleanup.jsx app/routes/app.auto-fulfill.jsx app/routes/webhooks.orders.create.jsx shopify.app.historical-fulfillment-cleanup.toml shopify.app.fulfillment-cleanup-app.toml shopify.app.toml tests/fulfillment-cleanup.test.mjs PATCH-README-v1.2.md
   git commit -m "Fix Dealer Portal fulfillment and YTD scan"
   git push origin main
   ```

3. Confirm Render has successfully deployed the new commit. The two named production configs in the supplied archive have the SAME client ID and Render URL; the plain `shopify.app.toml` is a different development registration with a placeholder URL. Verify this is still true locally. From the same directory, release the production webhook configuration (this is required in addition to the Render deployment):

   ```sh
   shopify app deploy --config historical-fulfillment-cleanup
   ```

   Confirm the CLI displays the correct existing production app before releasing. Do not deploy the default placeholder config or create a new app. Verify the released webhook topic in the Dev Dashboard. If Shopify reports unsupported API version or configuration, stop and review the current production config rather than guessing.
4. In Dealer Portal, open Cleanup, uncheck Navidium and scan Dec 1 through today first. The diagnostic store must be Dealer Portal. Check orders scanned, visible fulfillment orders and matching lines, and compare with the current Shopify admin. Then scan Jan 1 through today. If the full-year scan times out, use monthly ranges. Inspect permissions and locations if results are unexpectedly empty; access to fulfillment orders can vary by assigned location and scope.
5. Review a small batch, preferably one known paid order, before clicking Fulfill Selected Items. Confirm only the fee changed, no merchandise was fulfilled, and no customer notification was sent. Rescan and repeat up to 25 at a time. Check unpaid or partially refunded records separately before selecting them.
6. After manual testing, enable Auto Fulfill for Dropship only in Dealer Portal, save, reopen the app to verify settings persist, and monitor the next appropriate real or controlled test order. Check recent activity and Shopify/Render webhook delivery logs. Verify the retail store separately; do not enable new automation there without approval.

## Verification performed here
Seven mocked Node unit tests passed: approved SKUs, dynamic date rollover, order and nested-line pagination, single-order fulfillment-order pagination, preview store isolation/tampering, exact-line verification and mutation notification suppression, API error handling. Changed JSX files passed TypeScript transpile syntax checks. TOML files parsed successfully. No live Shopify or Render calls were made; full dependency build, webhook registration, browser authentication and production persistence are not verified. The existing archive contains credentials and a private key; this patch does not include those. Rotate any exposed active credentials in a coordinated manner.

References:
- https://shopify.dev/docs/api/webhooks/latest (fulfillment_orders/order_routing_complete)
- https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits
- https://shopify.dev/docs/api/shopify-app-react-router/latest/guide-admin
