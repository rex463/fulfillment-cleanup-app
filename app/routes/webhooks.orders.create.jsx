import { authenticate } from "../shopify.server";
import { autoFulfillOrder, readGraphql } from "../lib/fulfillment-cleanup.server";
import { getAutoFulfillSettings, recordAutoFulfillRun } from "../lib/auto-fulfill-settings.server";

// Keep the existing endpoint URL so the production app can update its subscription
// without introducing a second endpoint. The routing event carries a fulfillment-order GID.
const running = new Map();
async function serialize(key, task) {
  const previous = running.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  running.set(key, current);
  try { return await current; } finally { if (running.get(key) === current) running.delete(key); }
}

export const action = async ({ request }) => {
  const { admin, payload, session, shop, topic } = await authenticate.webhook(request);
  const event = String(topic).toUpperCase().replaceAll("/", "_");
  console.log(`[auto-fulfill] Received ${topic} for ${shop}`);
  // Do not run at orders/create: fulfillment orders may not exist yet.
  if (event !== "FULFILLMENT_ORDERS_ORDER_ROUTING_COMPLETE") return new Response();
  if (!session || !admin) {
    console.warn(`[auto-fulfill] ${shop}: no stored session; retry requested.`);
    return new Response("Shop session unavailable", { status: 503 });
  }
  let orderId = null;
  let orderName = null;
  try {
    const settings = await getAutoFulfillSettings(shop);
    if (!settings.enabled) return new Response();
    const fulfillmentOrderId = payload?.fulfillment_order?.id;
    if (typeof fulfillmentOrderId !== "string" || !fulfillmentOrderId.startsWith("gid://shopify/FulfillmentOrder/")) {
      throw new Error("Routing webhook did not contain a fulfillment-order GID.");
    }
    const data = await readGraphql(admin, `#graphql query AutoFulfillResolveOrder($id: ID!) { fulfillmentOrder(id: $id) { order { id name } } }`, { id: fulfillmentOrderId });
    orderId = data.fulfillmentOrder?.order?.id;
    orderName = data.fulfillmentOrder?.order?.name || null;
    if (!orderId) throw new Error("Routed fulfillment order is not visible; check fulfillment scopes.");
    return await serialize(`${shop}:${orderId}`, async () => {
      const current = await getAutoFulfillSettings(shop);
      if (!current.enabled) return new Response();
      const result = await autoFulfillOrder(admin, orderId, { includeNavidium: current.includeNavidium, includeDropship: current.includeDropship });
      const { summary } = result;
      const status = summary.errors ? "ERROR" : summary.fulfilled ? "SUCCESS" : summary.exceptions ? "REVIEW" : "NO_MATCH";
      const failures = result.results.filter(item => item.result === "ERROR").map(item => `${item.sku}: ${item.message}`);
      const message = failures.length ? failures.join("; ") : `${summary.fulfilled} fulfilled; ${summary.skipped} skipped; ${summary.exceptions} require review.`;
      await recordAutoFulfillRun({ shop, orderId, orderName: result.order.name, status, fulfilled: summary.fulfilled, skipped: summary.skipped, errors: summary.errors, exceptions: summary.exceptions, message });
      console.log(`[auto-fulfill] ${shop} ${orderId}: ${status} ${message}`);
      // A failed delivery allows Shopify to retry. The next run reads fresh remaining quantities.
      return summary.errors ? new Response("Fulfillment error; retry requested", { status: 503 }) : new Response();
    });
  } catch (error) {
    console.error(`[auto-fulfill] ${shop} ${orderId || "unknown order"}:`, error?.message);
    try { await recordAutoFulfillRun({ shop, orderId, orderName, status: "ERROR", errors: 1, message: error?.message || "Unknown automation error" }); } catch (logError) { console.error("[auto-fulfill] Could not save activity log:", logError?.message); }
    return new Response("Automation error; retry requested", { status: 503 });
  }
};
