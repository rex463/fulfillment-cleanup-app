import crypto from "node:crypto";

// ======================================================
// TARGET SKU RULES
// ======================================================

const APPROVED_DROPSHIP_SKUS = new Set([
  "DROP-SHIP-FEE",
  "DROP-SHIP-FEE-5",
  "DROP-SHIP-FEE-10",
  "DROP-SHIP-FEE-20",
  "DROP-SHIP-FEE-1",
  "DROP-SHIP-FEE-2",
  "DROP-SHIP-FEE-3",
]);

export function classifySku(rawSku = "") {
  const sku = String(rawSku)
    .trim()
    .toUpperCase();

  if (sku.startsWith("NVDPROTECTION")) {
    return "NAVIDIUM";
  }

  if (APPROVED_DROPSHIP_SKUS.has(sku)) {
    return "DROPSHIP";
  }

  return null;
}


// ======================================================
// SCAN A SINGLE ORDER (AUTOMATION)
// ======================================================

const PAGE_INFO = `pageInfo { hasNextPage endCursor }`;
const LINE_FIELDS = `id remainingQuantity lineItem { id name sku currentQuantity fulfillableQuantity }`;

// Retry read-only throttled requests, never blindly retry a fulfillment mutation.
export async function readGraphql(admin, query, variables = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let json;
    try {
      const response = await admin.graphql(query, { variables });
      json = await response.json();
    } catch (error) {
      const throttled = error?.body?.errors?.graphQLErrors?.some(e => e.extensions?.code === "THROTTLED") || /throttled|429/i.test(error?.message || "");
      if (!throttled || attempt === 3) throw error;
    }
    if (json?.errors?.length && !json.errors.every(e => e.extensions?.code === "THROTTLED")) {
      throw new Error(json.errors.map(e => e.message).join("; "));
    }
    if (json?.data && !json.errors?.length) return json.data;
    if (attempt === 3) throw new Error("Shopify API throttled or returned no data; retry the scan.");
    await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
  }
}

function nextCursor(connection) {
  if (!connection?.pageInfo) throw new Error("Shopify returned an incomplete connection.");
  if (connection.pageInfo.hasNextPage && !connection.pageInfo.endCursor) throw new Error("Shopify pagination cursor missing.");
  return connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
}

function collectTargets(order, fo, items, options, eligible, exceptions, diagnostics) {
  for (const item of items) {
    const sku = item.lineItem?.sku || "";
    const type = classifySku(sku);
    if (!type) {
      if (!sku && /^drop\s*ship fee(?:\s*-.*)?$/i.test(item.lineItem?.name || "") && item.remainingQuantity > 0 && options.includeDropship) {
        diagnostics.unapprovedFeeLines++;
        exceptions.push({ type: "DROPSHIP", orderId: order.id, orderName: order.name, createdAt: order.createdAt, fulfillmentOrderId: fo.id, fulfillmentOrderStatus: fo.status, fulfillmentLineItemId: item.id, itemName: item.lineItem.name, sku, remainingQuantity: item.remainingQuantity, fulfillableQuantity: item.lineItem.fulfillableQuantity, classification: "UNAPPROVED_SKU", message: "Fee-like item has no approved SKU; review manually." });
      }
      continue;
    }
    if ((type === "NAVIDIUM" && !options.includeNavidium) || (type === "DROPSHIP" && !options.includeDropship) || item.remainingQuantity <= 0) continue;
    diagnostics.matchedLines++;
    const record = { type, orderId: order.id, orderName: order.name, createdAt: order.createdAt, fulfillmentOrderId: fo.id, fulfillmentOrderStatus: fo.status, fulfillmentLineItemId: item.id, itemName: item.lineItem?.name || "", sku, remainingQuantity: item.remainingQuantity, currentQuantity: item.lineItem?.currentQuantity ?? 0, fulfillableQuantity: item.lineItem?.fulfillableQuantity ?? 0 };
    if (!order.cancelledAt && order.displayFinancialStatus !== "REFUNDED" && ["OPEN", "IN_PROGRESS"].includes(fo.status) && record.currentQuantity > 0 && record.fulfillableQuantity > 0) {
      eligible.push({ ...record, classification: "ELIGIBLE" });
    } else {
      exceptions.push({ ...record, classification: "LEGACY_EXCEPTION", message: order.cancelledAt || order.displayFinancialStatus === "REFUNDED" ? "Cancelled or refunded order; skipped." : "Fulfillment order or quantity is not actionable." });
    }
  }
}

async function inspectOrder(admin, order, options, eligible, exceptions, diagnostics) {
  let connection = order.fulfillmentOrders;
  if (!connection) throw new Error(`Fulfillment orders unavailable for ${order.name}. Check access scopes.`);
  if (!connection.nodes.length) diagnostics.ordersWithoutVisibleFulfillmentOrders++;
  while (true) {
    for (const fo of connection.nodes) {
      diagnostics.fulfillmentOrders++;
      let lines = fo.lineItems;
      while (true) {
        collectTargets(order, fo, lines.nodes, options, eligible, exceptions, diagnostics);
        const after = nextCursor(lines);
        if (!after) break;
        const data = await readGraphql(admin, `#graphql
          query CleanupMoreLines($id: ID!, $after: String!) {
            fulfillmentOrder(id: $id) { lineItems(first: 50, after: $after) { nodes { ${LINE_FIELDS} } ${PAGE_INFO} } }
          }`, { id: fo.id, after });
        lines = data.fulfillmentOrder?.lineItems;
        if (!lines) throw new Error(`Fulfillment order ${fo.id} became unavailable; rescan.`);
      }
    }
    const after = nextCursor(connection);
    if (!after) break;
    const data = await readGraphql(admin, `#graphql
      query CleanupMoreFulfillmentOrders($id: ID!, $after: String!) {
        order(id: $id) { fulfillmentOrders(first: 5, after: $after) { nodes { id status lineItems(first: 10) { nodes { ${LINE_FIELDS} } ${PAGE_INFO} } } ${PAGE_INFO} } }
      }`, { id: order.id, after });
    connection = data.order?.fulfillmentOrders;
    if (!connection) throw new Error(`Order ${order.name} became unavailable; rescan.`);
  }
}

function emptyDiagnostics() {
  return { ordersScanned: 0, fulfillmentOrders: 0, matchedLines: 0, unapprovedFeeLines: 0, ordersWithoutVisibleFulfillmentOrders: 0 };
}

const ORDER_FIELDS = `id name createdAt cancelledAt displayFinancialStatus fulfillmentOrders(first: 3) { nodes { id status lineItems(first: 5) { nodes { ${LINE_FIELDS} } ${PAGE_INFO} } } ${PAGE_INFO} }`;

export async function scanOrderTargets(admin, orderId, { includeNavidium = true, includeDropship = true } = {}) {
  const data = await readGraphql(admin, `#graphql query ScanCleanupOrder($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, { id: orderId });
  const order = data.order;
  if (!order) throw new Error(`Order not found: ${orderId}`);
  const eligible = [], exceptions = [], diagnostics = emptyDiagnostics();
  diagnostics.ordersScanned = 1;
  await inspectOrder(admin, order, { includeNavidium, includeDropship }, eligible, exceptions, diagnostics);
  return { order: { id: order.id, name: order.name, createdAt: order.createdAt }, eligible, exceptions, diagnostics };
}

// ======================================================
// PROCESS A SINGLE ORDER (AUTOMATION)
// ======================================================

export async function autoFulfillOrder(
  admin,
  orderId,
  {
    includeNavidium = true,
    includeDropship = true,
  } = {}
) {
  const scan =
    await scanOrderTargets(
      admin,
      orderId,
      {
        includeNavidium,
        includeDropship,
      }
    );

  const results = [];

  for (
    const target
    of scan.eligible
  ) {
    try {
    const verification =
      await verifyTarget(
        admin,
        target
      );

    if (!verification.ok) {
      results.push({
        ...target,
        result: "SKIPPED",
        message:
          verification.reason,
      });
      continue;
    }

    const fulfillment =
      await fulfillTarget(
        admin,
        target,
        verification.quantity
      );

    if (fulfillment.success) {
      results.push({
        ...target,
        itemName:
          verification.itemName,
        sku: verification.sku,
        quantity:
          verification.quantity,
        result: "FULFILLED",
        fulfillmentId:
          fulfillment.fulfillmentId,
        message:
          "Automatically fulfilled.",
      });
    } else {
      results.push({
        ...target,
        quantity:
          verification.quantity,
        result: "ERROR",
        message:
          fulfillment.error,
      });
    }

    } catch (error) {
      results.push({ ...target, result: "ERROR", message: error?.message || "Shopify request failed" });
    }
    // Keep mutations comfortably separated.
    await new Promise(
      (resolve) =>
        setTimeout(resolve, 250)
    );
  }

  return {
    order: scan.order,
    results,
    exceptions: scan.exceptions,
    summary: {
      eligible:
        scan.eligible.length,
      fulfilled:
        results.filter(
          (item) =>
            item.result === "FULFILLED"
        ).length,
      skipped:
        results.filter(
          (item) =>
            item.result === "SKIPPED"
        ).length,
      errors:
        results.filter(
          (item) =>
            item.result === "ERROR"
        ).length,
      exceptions:
        scan.exceptions.length,
    },
  };
}

// ======================================================
// SIGNED PREVIEW TOKEN
// ======================================================

function getSigningSecret() {
  if (!process.env.SHOPIFY_API_SECRET) throw new Error("SHOPIFY_API_SECRET is not configured.");
  return process.env.SHOPIFY_API_SECRET;
}

export function createPreviewToken(rows, shop) {
  if (!shop) throw new Error("Missing authenticated shop.");
  const payload = Buffer.from(
    JSON.stringify({ rows, shop, expiresAt: Date.now() + 60 * 60 * 1000 })
  ).toString("base64url");

  const signature = crypto
    .createHmac(
      "sha256",
      getSigningSecret()
    )
    .update(payload)
    .digest("base64url");

  return `${payload}.${signature}`;
}

export function readPreviewToken(token, shop) {
  if (
    !token ||
    !token.includes(".")
  ) {
    throw new Error(
      "Invalid or missing preview token."
    );
  }

  const [payload, signature] =
    token.split(".");

  const expectedSignature = crypto
    .createHmac(
      "sha256",
      getSigningSecret()
    )
    .update(payload)
    .digest("base64url");

  const actualBuffer =
    Buffer.from(signature);

  const expectedBuffer =
    Buffer.from(expectedSignature);

  if (
    actualBuffer.length !==
      expectedBuffer.length ||
    !crypto.timingSafeEqual(
      actualBuffer,
      expectedBuffer
    )
  ) {
    throw new Error(
      "Preview verification failed."
    );
  }

  const json = Buffer.from(
    payload,
    "base64url"
  ).toString("utf8");

  const preview = JSON.parse(json);
  if (!shop || preview.shop !== shop || !Number.isFinite(preview.expiresAt) || preview.expiresAt < Date.now()) throw new Error("Preview expired or belongs to another store. Scan again.");
  return preview.rows;
}

// ======================================================
// SCAN TARGETS
// ======================================================

export async function scanTargets(admin, { startDate, endDate, includeNavidium = true, includeDropship = true }) {
  const eligible = [], exceptions = [], diagnostics = emptyDiagnostics();
  let cursor = null;
  const queryString = `created_at:>='${startDate}T00:00:00Z' created_at:<'${endDate}T00:00:00Z'`;
  do {
    // Small nested connections keep requested GraphQL cost bounded; paginate all levels.
    const data = await readGraphql(admin, `#graphql
      query ScanCleanupOrders($after: String, $query: String!) {
        orders(first: 10, after: $after, query: $query, sortKey: CREATED_AT) {
          nodes { ${ORDER_FIELDS} } ${PAGE_INFO}
        }
      }`, { after: cursor, query: queryString });
    for (const order of data.orders.nodes) {
      diagnostics.ordersScanned++;
      await inspectOrder(admin, order, { includeNavidium, includeDropship }, eligible, exceptions, diagnostics);
    }
    cursor = nextCursor(data.orders);
  } while (cursor);
  return { eligible, exceptions, diagnostics };
}

// ======================================================
// VERIFY EXACT REVIEWED TARGET
// ======================================================

export async function verifyTarget(
  admin,
  target
) {
  const response =
    await admin.graphql(
      `#graphql
        query VerifyCleanupTarget(
          $id: ID!
        ) {
          fulfillmentOrder(
            id: $id
          ) {
            id
            status

            order {
              id
              name
              createdAt
              cancelledAt
              displayFinancialStatus
            }

            lineItems(first: 100) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                remainingQuantity

                lineItem {
                  id
                  name
                  sku
                  currentQuantity
                  fulfillableQuantity
                }
              }
            }
          }
        }
      `,
      {
        variables: {
          id:
            target.fulfillmentOrderId,
        },
      }
    );

  const json =
    await response.json();

  if (json.errors) throw new Error(json.errors.map(error => error.message).join("; "));

  const fo =
    json.data.fulfillmentOrder;

  if (!fo) {
    return {
      ok: false,
      reason:
        "Fulfillment order no longer exists.",
    };
  }

  if (
    fo.order?.id !==
    target.orderId
  ) {
    return {
      ok: false,
      reason:
        "Order verification failed.",
    };
  }

  if (
    fo.status !== "OPEN" &&
    fo.status !==
      "IN_PROGRESS"
  ) {
    return {
      ok: false,
      reason:
        `Fulfillment order is ${fo.status}.`,
    };
  }

  if (fo.order.cancelledAt || fo.order.displayFinancialStatus === "REFUNDED") return { ok: false, reason: "Cancelled or refunded order." };

  let line =
    fo.lineItems.nodes.find(
      (item) =>
        item.id ===
        target.fulfillmentLineItemId
    );

  let page = fo.lineItems;
  while (!line && page.pageInfo?.hasNextPage) {
    const data = await readGraphql(admin, `#graphql query VerifyMoreLines($id: ID!, $after: String!) { fulfillmentOrder(id: $id) { lineItems(first: 100, after: $after) { nodes { ${LINE_FIELDS} } ${PAGE_INFO} } } }`, { id: fo.id, after: nextCursor(page) });
    page = data.fulfillmentOrder?.lineItems;
    if (!page) break;
    line = page.nodes.find(item => item.id === target.fulfillmentLineItemId);
  }

  if (!line) {
    return {
      ok: false,
      reason:
        "Reviewed fulfillment line no longer exists.",
    };
  }

  const sku =
    line.lineItem?.sku || "";

  const type =
    classifySku(sku);

  if (!type) {
    return {
      ok: false,
      reason:
        `SKU is no longer approved: ${sku}`,
    };
  }

  if (
    type !== target.type
  ) {
    return {
      ok: false,
      reason:
        "Target type changed since preview.",
    };
  }

  if (
    sku
      .trim()
      .toUpperCase() !==
    String(target.sku)
      .trim()
      .toUpperCase()
  ) {
    return {
      ok: false,
      reason:
        "SKU changed since preview.",
    };
  }

  if (
    line.remainingQuantity <= 0
  ) {
    return {
      ok: false,
      reason:
        "Nothing remains to fulfill.",
    };
  }

  if (!(line.lineItem?.currentQuantity > 0)) {
    return {
      ok: false,
      reason:
        "Current quantity is zero.",
    };
  }

  if (!(line.lineItem?.fulfillableQuantity > 0)) {
    return {
      ok: false,
      reason:
        "Fulfillable quantity is zero.",
    };
  }

  const quantity =
    Math.min(
      line.remainingQuantity,
      line.lineItem
        .fulfillableQuantity,
      line.lineItem.currentQuantity,
      target.remainingQuantity || 1
    );

  if (!Number.isInteger(quantity) || quantity <= 0) {
    return {
      ok: false,
      reason:
        "No valid quantity remains.",
    };
  }

  return {
    ok: true,

    quantity,

    type,

    sku,

    itemName:
      line.lineItem?.name || "",

    fulfillmentOrderStatus:
      fo.status,
  };
}

// ======================================================
// FULFILL EXACT LINE ITEM
// ======================================================

export async function fulfillTarget(
  admin,
  target,
  quantity
) {
  const response =
    await admin.graphql(
      `#graphql
        mutation FulfillCleanupTarget(
          $fulfillment: FulfillmentInput!
        ) {
          fulfillmentCreate(
            fulfillment:
              $fulfillment
          ) {
            fulfillment {
              id
              status
              createdAt
            }

            userErrors {
              field
              message
            }
          }
        }
      `,
      {
        variables: {
          fulfillment: {
            notifyCustomer:
              false,

            lineItemsByFulfillmentOrder:
              [
                {
                  fulfillmentOrderId:
                    target
                      .fulfillmentOrderId,

                  fulfillmentOrderLineItems:
                    [
                      {
                        id:
                          target
                            .fulfillmentLineItemId,

                        quantity,
                      },
                    ],
                },
              ],
          },
        },
      }
    );

  const json =
    await response.json();

  if (json.errors) {
    return {
      success: false,
      error:
        JSON.stringify(
          json.errors
        ),
    };
  }

  const payload =
    json.data.fulfillmentCreate;

  if (
    payload.userErrors?.length
  ) {
    return {
      success: false,

      error:
        payload.userErrors
          .map(
            (error) =>
              error.message
          )
          .join("; "),
    };
  }

  if (
    !payload.fulfillment?.id
  ) {
    return {
      success: false,

      error:
        "Shopify did not return a fulfillment.",
    };
  }

  return {
    success: true,

    fulfillmentId:
      payload.fulfillment.id,

    fulfillmentStatus:
      payload.fulfillment.status,
  };
}