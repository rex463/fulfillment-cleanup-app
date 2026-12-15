import { useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useEffect, useRef, useState } from "react";
import { BULK_BATCH_SIZE, createBulkJob, nextBulkBatch, settleBulkBatch, isBulkActive } from "../lib/bulk-cleanup";
import { defaultScanDates } from "../lib/scan-dates";
import {
  useFetcher,
} from "react-router";

import {
  authenticate,
} from "../shopify.server";

import {
  scanTargets,
  verifyTarget,
  fulfillTarget,
  createPreviewToken,
  readPreviewToken,
} from "../lib/fulfillment-cleanup.server";

// ======================================================
// ACTION
// ======================================================

export async function action({ request }) {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const result = await cleanupAction(admin, session, formData);
  return { ...result, batchRequestId: formData.get("batchRequestId") || null };
}

async function cleanupAction(admin, session, formData) {
  const intent =
    formData.get("intent");

  // ====================================================
  // SCAN
  // ====================================================

  if (intent === "scan") {
    const startDate =
      formData.get(
        "startDate"
      );

    const endDate =
      formData.get(
        "endDate"
      );

    const includeNavidium =
      formData.get(
        "includeNavidium"
      ) === "on";

    const includeDropship =
      formData.get(
        "includeDropship"
      ) === "on";

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(startDate || "") || !/^\d{4}-\d{2}-\d{2}$/.test(endDate || "") || !Number.isFinite(Date.parse(startDate)) || !Number.isFinite(Date.parse(endDate)) || new Date(startDate).toISOString().slice(0, 10) !== startDate || new Date(endDate).toISOString().slice(0, 10) !== endDate
    ) {
      return {
        error:
          "Please select both a start and end date.",
      };
    }

    if (
      !includeNavidium &&
      !includeDropship
    ) {
      return {
        error:
          "Select Navidium, Dropship, or both.",
      };
    }

    if (
      new Date(startDate) >
      new Date(endDate)
    ) {
      return {
        error:
          "The start date must be before the end date.",
      };
    }

    const exclusiveEnd =
      new Date(
        `${endDate}T00:00:00Z`
      );

    exclusiveEnd.setUTCDate(
      exclusiveEnd.getUTCDate() +
        1
    );

    const queryEndDate =
      exclusiveEnd
        .toISOString()
        .slice(0, 10);

    let result;
    try {
      result = await scanTargets(
        admin,
        {
          startDate,
          endDate:
            queryEndDate,
          includeNavidium,
          includeDropship,
        }
      );
    } catch (error) {
      console.error(`[cleanup] Scan failed for ${session.shop}:`, error?.message);
      return { error: `Scan failed for ${session.shop}: ${error?.message || "Unknown Shopify API error"}` };
    }

    const previewToken =
      result.eligible.length
        ? createPreviewToken(
            result.eligible, session.shop
          )
        : null;

    return {
      mode: "scan",
      diagnostics: result.diagnostics,
      shop: session.shop,
      scopeWarning: !session.scope?.split(",").includes("read_all_orders") ? "Historical order access (read_all_orders) is not confirmed. Orders older than 60 days may be missing." : null,

      filters: {
        startDate,
        endDate,
        includeNavidium,
        includeDropship,
      },

      eligible:
        result.eligible,

      exceptions:
        result.exceptions,

      previewToken,

      summary: {
        eligible:
          result.eligible.length,

        navidium:
          result.eligible.filter(
            (item) =>
              item.type ===
              "NAVIDIUM"
          ).length,

        dropship:
          result.eligible.filter(
            (item) =>
              item.type ===
              "DROPSHIP"
          ).length,

        exceptions:
          result.exceptions.length,
      },
    };
  }

  // ====================================================
  // FULFILL SELECTED REVIEWED TARGETS
  // ====================================================

  if (
    intent ===
    "fulfill"
  ) {
    const previewToken =
      formData.get(
        "previewToken"
      );

    let reviewedTargets;

    try {
      reviewedTargets =
        readPreviewToken(
          previewToken, session.shop
        );
    } catch (error) {
      return {
        error:
          error.message ||
          "Could not verify preview.",
      };
    }

    if (
      !Array.isArray(
        reviewedTargets
      ) ||
      !reviewedTargets.length
    ) {
      return {
        error:
          "There are no reviewed targets to fulfill.",
      };
    }

    const selectedIds =
      formData.getAll(
        "selectedTarget"
      );

    if (
      !selectedIds.length
    ) {
      return {
        error:
          "Select at least one item to fulfill.",
      };
    }

    const selectedTargets =
      reviewedTargets.filter(
        (target) =>
          selectedIds.includes(
            target
              .fulfillmentLineItemId
          )
      );

    if (selectedIds.length > BULK_BATCH_SIZE || selectedTargets.length > BULK_BATCH_SIZE) return { error: "Select up to 25 items per fulfillment batch." };
    if (new Set(selectedIds).size !== selectedIds.length || selectedTargets.length !== selectedIds.length) return { error: "Selection does not exactly match the signed preview. Scan again." };

    if (
      !selectedTargets.length
    ) {
      return {
        error:
          "None of the selected items matched the reviewed preview.",
      };
    }

    const results = [];

    for (
      const target
      of selectedTargets
    ) {
      try {
      const verification =
        await verifyTarget(
          admin,
          target
        );

      if (
        !verification.ok
      ) {
        results.push({
          ...target,

          result:
            "SKIPPED",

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

      if (
        fulfillment.success
      ) {
        results.push({
          ...target,

          itemName:
            verification.itemName,

          sku:
            verification.sku,

          quantity:
            verification.quantity,

          result:
            "FULFILLED",

          fulfillmentId:
            fulfillment
              .fulfillmentId,

          message:
            "Successfully fulfilled.",
        });
      } else {
        results.push({
          ...target,

          quantity:
            verification.quantity,

          result:
            "ERROR",

          message:
            fulfillment.error,
        });
      }

      } catch (error) {
        results.push({ ...target, result: "ERROR", message: error?.message || "Shopify request failed; rescan before retrying." });
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    return {
      mode:
        "fulfill",

      results,

      summary: {
        reviewed:
          reviewedTargets.length,

        selected:
          selectedTargets.length,

        fulfilled:
          results.filter(
            (item) =>
              item.result ===
              "FULFILLED"
          ).length,

        skipped:
          results.filter(
            (item) =>
              item.result ===
              "SKIPPED"
          ).length,

        errors:
          results.filter(
            (item) =>
              item.result ===
              "ERROR"
          ).length,
      },
    };
  }

  return {
    error:
      "Unknown action.",
  };
}

// ======================================================
// PAGE
// ======================================================

export default function CleanupPage() {
  const fetcher = useFetcher();
  const data = fetcher.data;
  const [dates, setDates] = useState(() => defaultScanDates(new Date(), true));
  useEffect(() => { setDates(defaultScanDates(new Date())); }, []);


  const bulkFetcher = useFetcher();
  const [job, setJob] = useState(null);
  const inFlight = useRef(null);
  const bulkActive = isBulkActive(job);
  const loading = fetcher.state !== "idle" || bulkActive;
  const bulkCounts = { fulfilled: 0, skipped: 0, errors: 0 };
  for (const row of job?.results || []) {
    if (row.result === "FULFILLED") bulkCounts.fulfilled++;
    else if (row.result === "SKIPPED") bulkCounts.skipped++;
    else bulkCounts.errors++;
  }

  useEffect(() => {
    if (!job) return;
    const pending = inFlight.current;
    if (pending) {
      if (bulkFetcher.state !== "idle") { pending.sawBusy = true; return; }
      const response = bulkFetcher.data;
      if (response?.batchRequestId !== pending.id && !pending.sawBusy) return;
      inFlight.current = null;
      setJob(current => settleBulkBatch(current, pending.ids,
        response?.batchRequestId === pending.id ? response : null));
      return;
    }
    if (job.phase !== "running" || bulkFetcher.state !== "idle" || fetcher.state !== "idle") return;
    const ids = nextBulkBatch(job);
    if (!ids.length) return;
    const id = globalThis.crypto.randomUUID();
    inFlight.current = { id, ids, sawBusy: false };
    const form = new FormData();
    form.set("intent", "fulfill");
    form.set("previewToken", job.previewToken);
    form.set("batchRequestId", id);
    ids.forEach(target => form.append("selectedTarget", target));
    const stopUnconfirmed = () => {
      if (inFlight.current?.id !== id) return;
      inFlight.current = null;
      setJob(current => settleBulkBatch(current, ids, null));
    };
    try {
      Promise.resolve(bulkFetcher.submit(form, { method: "post" })).catch(stopUnconfirmed);
    } catch { stopUnconfirmed(); }
  }, [job, bulkFetcher.state, bulkFetcher.data, bulkFetcher.submit, fetcher.state]);

  useEffect(() => {
    if (!bulkActive) return;
    const warn = event => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [bulkActive]);

  function startBulk() {
    if (loading || job || !data?.previewToken || !data?.eligible?.length) return;
    const count = data.eligible.length;
    if (!window.confirm(`Fulfill ALL ${count} reviewed eligible fee lines in ${data.shop}?\n\nThis performs real fulfillments in batches of up to 25. Only approved fee lines are eligible; customer notifications stay disabled. This cannot be undone by cancelling. Keep this page open. Continue?`)) return;
    setJob(createBulkJob(data.eligible, data.previewToken, data.shop));
  }

  function pauseBulk() {
    setJob(current => current?.phase === "running" ? { ...current, phase: inFlight.current ? "pausing" : "paused", message: "Pause requested; an in-flight batch will finish." } : current);
  }
  function cancelBulk() {
    if (!window.confirm("Stop remaining batches? Completed fulfillments will not be undone.")) return;
    setJob(current => isBulkActive(current) ? { ...current, phase: inFlight.current ? "cancelling" : "cancelled", message: "Cancellation requested. Scan again before restarting." } : current);
  }

  const eligible =
    data?.eligible || [];

  const exceptions =
    data?.exceptions || [];

  const results =
    data?.results || [];

  return (
    <s-page
      heading="Historical Fulfillment Cleanup"
    >
      <div
        style={{
          display: "grid",
          gap: "20px",
        }}
      >
        {/* =========================================== */}
        {/* INTRO */}
        {/* =========================================== */}

        <s-section>
          <div
            style={{
              display: "flex",
              justifyContent:
                "space-between",
              alignItems:
                "flex-start",
              gap: "24px",
              flexWrap: "wrap",
            }}
          >
            <div>
              <s-heading>
                Clean up historical fulfillment items
              </s-heading>

              <s-paragraph>
                Scan a date range for Navidium / ROAM Shipping Assurance
                and approved Dropship Fee line items.
              </s-paragraph>

              <div
                style={{
                  marginTop: "10px",
                }}
              >
                <small>
                  Normal merchandise is ignored and is never included in
                  cleanup fulfillment.
                </small>
              </div>
            </div>

            <Badge
              label="Review-first workflow"
              tone="info"
            />
          </div>
        </s-section>

        {/* =========================================== */}
        {/* SCAN FORM */}
        {/* =========================================== */}

        <s-section>
          <s-heading>
            Scan orders
          </s-heading>

          <div
            style={{
              marginTop: "16px",
            }}
          >
            <fetcher.Form method="post" onSubmit={event => {
              if (bulkActive || fetcher.state !== "idle") { event.preventDefault(); return; }
              if (job?.results.length && !window.confirm("Start a fresh scan? Export the bulk results first if you need a copy.")) { event.preventDefault(); return; }
              setJob(null);
            }}>
              <input
                type="hidden"
                name="intent"
                value="scan"
              />

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns:
                    "repeat(auto-fit, minmax(220px, 1fr))",
                  gap: "16px",
                }}
              >
                <FieldCard
                  label="From date"
                >
                  <input
                    type="date"
                    name="startDate"
                    value={dates.startDate}
                    onChange={event => setDates(old => ({ ...old, startDate: event.target.value }))}
                    required
                    style={
                      inputStyle
                    }
                  />
                </FieldCard>

                <FieldCard
                  label="To date"
                >
                  <input
                    type="date"
                    name="endDate"
                    value={dates.endDate}
                    onChange={event => setDates(old => ({ ...old, endDate: event.target.value }))}
                    required
                    style={
                      inputStyle
                    }
                  />
                </FieldCard>
              </div>

              <div style={{ marginTop: 8, fontSize: 12 }}>Defaults to January 1 through today in your browser. Scan dates use UTC and include the selected end date.</div>
              <div
                style={{
                  marginTop:
                    "18px",
                  display:
                    "grid",
                  gap:
                    "10px",
                }}
              >
                <CheckboxRow
                  name="includeNavidium"
                  label="Navidium / ROAM Shipping Assurance"
                  defaultChecked={
                    data?.filters
                      ?.includeNavidium ??
                    true
                  }
                />

                <CheckboxRow
                  name="includeDropship"
                  label="Dropship Fees"
                  defaultChecked={
                    data?.filters
                      ?.includeDropship ??
                    true
                  }
                />
              </div>

              <div
                style={{
                  marginTop:
                    "20px",
                }}
              >
                <PrimaryButton
                  type="submit"
                  disabled={
                    loading
                  }
                >
                  {bulkActive ? "Bulk cleanup in progress" : loading
                    ? "Scanning..."
                    : "Scan Orders"}
                </PrimaryButton>
              </div>
            </fetcher.Form>
          </div>
        </s-section>

        {/* =========================================== */}
        {/* ERROR */}
        {/* =========================================== */}

        {data?.error && (
          <s-section>
            <div
              style={
                alertStyle
              }
            >
              <strong>
                Something needs attention
              </strong>

              <div
                style={{
                  marginTop:
                    "6px",
                }}
              >
                {
                  data.error
                }
              </div>
            </div>
          </s-section>
        )}

        {/* =========================================== */}
        {/* SCAN SUMMARY */}
        {/* =========================================== */}

        {data?.mode ===
          "scan" &&
          data?.summary && (
            <s-section>
              <s-heading>
                Scan Summary
              </s-heading>
              <p>Store: <strong>{data.shop}</strong></p>
              <p>{data.diagnostics?.ordersScanned ?? 0} orders scanned · {data.diagnostics?.fulfillmentOrders ?? 0} visible fulfillment orders · {data.diagnostics?.matchedLines ?? 0} matching pending fee lines · {data.diagnostics?.unapprovedFeeLines ?? 0} unapproved fee-like lines</p>
              {data.scopeWarning && <p style={alertStyle}>{data.scopeWarning}</p>}
              {data.diagnostics?.ordersWithoutVisibleFulfillmentOrders > 0 && <p>{data.diagnostics.ordersWithoutVisibleFulfillmentOrders} order(s) have no visible fulfillment orders. Check fulfillment location access or routing.</p>}
              {data.summary.eligible === 0 && <p>No eligible items were found in the visible data. Review the diagnostic counts and exceptions before concluding there is no backlog.</p>}

              <div
                style={{
                  display:
                    "grid",
                  gridTemplateColumns:
                    "repeat(auto-fit, minmax(150px, 1fr))",
                  gap:
                    "12px",
                  marginTop:
                    "16px",
                }}
              >
                <SummaryCard
                  label="Eligible"
                  value={
                    data.summary
                      .eligible
                  }
                  tone="success"
                />

                <SummaryCard
                  label="Navidium"
                  value={
                    data.summary
                      .navidium
                  }
                />

                <SummaryCard
                  label="Dropship"
                  value={
                    data.summary
                      .dropship
                  }
                />

                <SummaryCard
                  label="Legacy / Closed"
                  value={
                    data.summary
                      .exceptions
                  }
                  tone="warning"
                />
              </div>

              <div
                style={{
                  marginTop:
                    "18px",
                }}
              >
                <SecondaryButton
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      [
                        ...eligible,
                        ...exceptions,
                      ],
                      "fulfillment-cleanup-scan.csv"
                    )
                  }
                >
                  Export Scan CSV
                </SecondaryButton>
              </div>
            </s-section>
          )}

        {/* =========================================== */}
        {/* ELIGIBLE ITEMS */}
        {/* =========================================== */}

        {eligible.length >
          0 && (
          <s-section>
            <div
              style={{
                display:
                  "flex",
                justifyContent:
                  "space-between",
                alignItems:
                  "center",
                gap:
                  "16px",
                flexWrap:
                  "wrap",
              }}
            >
              <div>
                <s-heading>
                  Eligible Items
                </s-heading>

                <s-paragraph>
                  Select the exact reviewed items you want to fulfill.
                </s-paragraph>
              </div>

              <Badge
                label={`${eligible.length} eligible`}
                tone="success"
              />
            </div>

            <div
              style={{
                marginTop:
                  "16px",
                padding:
                  "14px 16px",
                border:
                  "1px solid #e3e3e3",
                borderRadius:
                  "10px",
                background:
                  "#fafafa",
              }}
            >
              <strong>
                Safety rule
              </strong>

              <div
                style={{
                  marginTop:
                    "4px",
                }}
              >
                Only reviewed Navidium / Dropship lines can be fulfilled. Select up to 25 items manually, or fulfill all reviewed eligible items in sequential batches. Each item is revalidated before fulfillment.
                Normal product merchandise is ignored.
              </div>
            </div>

            <fetcher.Form
              method="post"
              onSubmit={(
                event
              ) => {
                if (loading || job) { event.preventDefault(); return; }
                const form =
                  event.currentTarget;

                const selectedCount =
                  form.querySelectorAll(
                    'input[name="selectedTarget"]:checked'
                  ).length;

                if (
                  selectedCount ===
                  0
                ) {
                  event.preventDefault();

                  window.alert(
                    "Select at least one item to fulfill."
                  );

                  return;
                }

                if (selectedCount > 25) {
                  event.preventDefault();
                  window.alert("Select at most 25 items per batch.");
                  return;
                }
                const confirmed =
                  window.confirm(
                    `Fulfill ${selectedCount} selected reviewed item${selectedCount === 1 ? "" : "s"}?\n\nOnly the selected Navidium / Dropship line items will be fulfilled. Normal merchandise will not be included.`
                  );

                if (
                  !confirmed
                ) {
                  event.preventDefault();
                }
              }}
            >
              <input
                type="hidden"
                name="intent"
                value="fulfill"
              />

              <input
                type="hidden"
                name="previewToken"
                value={
                  data.previewToken
                }
              />

              <div
                style={{
                  marginTop:
                    "16px",
                }}
              >
                <SelectableResultsTable
                  key={data.previewToken}
                  rows={
                    eligible
                  }
                />
              </div>

              <div
                style={{
                  marginTop:
                    "18px",
                  display:
                    "flex",
                  gap:
                    "10px",
                  flexWrap:
                    "wrap",
                }}
              >
                <PrimaryButton
                  type="submit"
                  disabled={
                    loading || !!job
                  }
                >
                  {loading
                    ? "Processing..."
                    : "Fulfill Selected Items"}
                </PrimaryButton>

                <PrimaryButton type="button" disabled={loading || !!job} onClick={startBulk}>
                  Fulfill All {eligible.length} Eligible Items
                </PrimaryButton>

                <SecondaryButton
                  type="button"
                  disabled={loading || !!job}
                  onClick={() =>
                    setAllCheckboxes(
                      true
                    )
                  }
                >
                  Select First 25
                </SecondaryButton>

                <SecondaryButton
                  type="button"
                  disabled={loading || !!job}
                  onClick={() =>
                    setAllCheckboxes(
                      false
                    )
                  }
                >
                  Deselect All
                </SecondaryButton>
              </div>
            </fetcher.Form>
          </s-section>
        )}

        {job && (
          <s-section>
            <s-heading>Bulk Cleanup Progress</s-heading>
            <p>Store: <strong>{job.shop}</strong> · Status: <strong>{job.phase}</strong></p>
            <p>{job.offset} of {job.ids.length} reviewed items have confirmed results · {Math.ceil(job.offset / BULK_BATCH_SIZE)} of {Math.ceil(job.ids.length / BULK_BATCH_SIZE)} batches returned.</p>
            <progress max={job.ids.length} value={job.offset} style={{ width: "100%", height: 16 }} />
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(125px, 1fr))", gap: 12, marginTop: 12 }}>
              <SummaryCard label="Fulfilled" value={bulkCounts.fulfilled} tone="success" />
              <SummaryCard label="Skipped" value={bulkCounts.skipped} tone="warning" />
              <SummaryCard label="Errors" value={bulkCounts.errors} tone={bulkCounts.errors ? "critical" : "neutral"} />
              <SummaryCard label="No confirmed result" value={job.ids.length - job.offset} />
            </div>
            <p>{job.message || "Processing one batch at a time. Keep this page open; do not run another cleanup simultaneously."}</p>
            <p>Pause or cancel takes effect after the in-flight batch. If the page reloads or the connection fails, scan again before continuing. This job is not stored on the server.</p>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              {job.phase === "running" && <SecondaryButton type="button" onClick={pauseBulk}>Pause after current batch</SecondaryButton>}
              {job.phase === "paused" && <PrimaryButton type="button" onClick={() => setJob(current => ({ ...current, phase: "running", message: "" }))}>Resume remaining items</PrimaryButton>}
              {bulkActive && job.phase !== "cancelling" && <SecondaryButton type="button" onClick={cancelBulk}>Cancel remaining batches</SecondaryButton>}
              <SecondaryButton type="button" disabled={!job.results.length} onClick={() => downloadCsv(job.results, "fulfillment-cleanup-bulk-results.csv")}>Export Confirmed Results CSV</SecondaryButton>
            </div>
            {!bulkActive && <p>Run a fresh scan to review any remaining eligible items before fulfilling again.</p>}
          </s-section>
        )}

        {/* =========================================== */}
        {/* LEGACY EXCEPTIONS */}
        {/* =========================================== */}

        {exceptions.length >
          0 && (
          <ResultsTable
            title="Legacy / Closed Exceptions"
            rows={
              exceptions
            }
            tone="warning"
          />
        )}

        {/* =========================================== */}
        {/* FULFILLMENT SUMMARY */}
        {/* =========================================== */}

        {data?.mode ===
          "fulfill" &&
          data?.summary && (
            <s-section>
              <s-heading>
                Fulfillment Summary
              </s-heading>

              <div
                style={{
                  display:
                    "grid",
                  gridTemplateColumns:
                    "repeat(auto-fit, minmax(150px, 1fr))",
                  gap:
                    "12px",
                  marginTop:
                    "16px",
                }}
              >
                <SummaryCard
                  label="Reviewed"
                  value={
                    data.summary
                      .reviewed
                  }
                />

                <SummaryCard
                  label="Selected"
                  value={
                    data.summary
                      .selected
                  }
                />

                <SummaryCard
                  label="Fulfilled"
                  value={
                    data.summary
                      .fulfilled
                  }
                  tone="success"
                />

                <SummaryCard
                  label="Skipped"
                  value={
                    data.summary
                      .skipped
                  }
                  tone="warning"
                />

                <SummaryCard
                  label="Errors"
                  value={
                    data.summary
                      .errors
                  }
                  tone={
                    data.summary
                      .errors >
                    0
                      ? "critical"
                      : "neutral"
                  }
                />
              </div>

              {results.length >
                0 && (
                <div
                  style={{
                    marginTop:
                      "18px",
                  }}
                >
                  <SecondaryButton
                    type="button"
                    onClick={() =>
                      downloadCsv(
                        results,
                        "fulfillment-cleanup-results.csv"
                      )
                    }
                  >
                    Export Results CSV
                  </SecondaryButton>
                </div>
              )}
            </s-section>
          )}

        {/* =========================================== */}
        {/* RESULTS */}
        {/* =========================================== */}

        {results.length >
          0 && (
          <ResultsTable
            title="Fulfillment Results"
            rows={
              results
            }
          />
        )}
      </div>
    </s-page>
  );
}

// ======================================================
// UI HELPERS
// ======================================================

function SummaryCard({
  label,
  value,
  tone = "neutral",
}) {
  const styles = {
    neutral: {
      background:
        "#f7f7f7",
      border:
        "#dedede",
    },

    success: {
      background:
        "#f1f8f4",
      border:
        "#b7dfc4",
    },

    warning: {
      background:
        "#fff8e6",
      border:
        "#f0d48a",
    },

    critical: {
      background:
        "#fff1f0",
      border:
        "#efb4ae",
    },
  };

  const selected =
    styles[tone] ||
    styles.neutral;

  return (
    <div
      style={{
        padding:
          "14px 16px",

        border:
          `1px solid ${selected.border}`,

        borderRadius:
          "10px",

        background:
          selected.background,
      }}
    >
      <div
        style={{
          fontSize:
            "13px",

          opacity:
            0.7,
        }}
      >
        {label}
      </div>

      <div
        style={{
          marginTop:
            "4px",

          fontSize:
            "24px",

          fontWeight:
            700,
        }}
      >
        {value}
      </div>
    </div>
  );
}

function Badge({
  label,
  tone = "neutral",
}) {
  const tones = {
    neutral: {
      background:
        "#eeeeee",
      color:
        "#303030",
    },

    info: {
      background:
        "#eaf3ff",
      color:
        "#174ea6",
    },

    success: {
      background:
        "#e6f4ea",
      color:
        "#166534",
    },

    warning: {
      background:
        "#fff3cd",
      color:
        "#7a5200",
    },

    critical: {
      background:
        "#fde8e7",
      color:
        "#a61b1b",
    },
  };

  const selected =
    tones[tone] ||
    tones.neutral;

  return (
    <span
      style={{
        display:
          "inline-block",

        padding:
          "5px 9px",

        borderRadius:
          "999px",

        background:
          selected.background,

        color:
          selected.color,

        fontSize:
          "12px",

        fontWeight:
          600,
      }}
    >
      {label}
    </span>
  );
}

function FieldCard({
  label,
  children,
}) {
  return (
    <label>
      <div
        style={{
          fontWeight:
            600,

          marginBottom:
            "6px",
        }}
      >
        {label}
      </div>

      {children}
    </label>
  );
}

function CheckboxRow({
  name,
  label,
  defaultChecked,
}) {
  return (
    <label
      style={{
        display:
          "flex",

        alignItems:
          "center",

        gap:
          "8px",
      }}
    >
      <input
        type="checkbox"
        name={name}
        defaultChecked={
          defaultChecked
        }
      />

      <span>
        {label}
      </span>
    </label>
  );
}

function PrimaryButton({
  children,
  ...props
}) {
  return (
    <button
      {...props}
      style={{
        appearance:
          "none",

        border:
          "1px solid #1f1f1f",

        borderRadius:
          "8px",

        padding:
          "9px 14px",

        background:
          "#1f1f1f",

        color:
          "#ffffff",

        fontWeight:
          600,

        cursor:
          props.disabled
            ? "not-allowed"
            : "pointer",

        opacity:
          props.disabled
            ? 0.6
            : 1,
      }}
    >
      {children}
    </button>
  );
}

function SecondaryButton({
  children,
  ...props
}) {
  return (
    <button
      {...props}
      style={{
        appearance:
          "none",

        border:
          "1px solid #c7c7c7",

        borderRadius:
          "8px",

        padding:
          "9px 14px",

        background:
          "#ffffff",

        color:
          "#202020",

        fontWeight:
          600,

        cursor:
          "pointer",
      }}
    >
      {children}
    </button>
  );
}

// ======================================================
// CSV DOWNLOAD
// ======================================================

function downloadCsv(
  rows,
  filename
) {
  if (
    !rows ||
    rows.length === 0
  ) {
    window.alert(
      "There are no rows to export."
    );

    return;
  }

  const headers = [
    "Result",
    "Classification",
    "Type",
    "Order",
    "Order Date",
    "Item",
    "SKU",
    "Fulfillment Order Status",
    "Remaining Quantity",
    "Current Quantity",
    "Fulfillable Quantity",
    "Fulfillment Order ID",
    "Fulfillment Line Item ID",
    "Fulfillment ID",
    "Message",
  ];

  function escapeCsv(
    value
  ) {
    if (
      value === null ||
      value === undefined
    ) {
      return "";
    }

    const text =
      String(value);

    if (
      text.includes(",") ||
      text.includes('"') ||
      text.includes("\n")
    ) {
      return `"${text.replace(
        /"/g,
        '""'
      )}"`;
    }

    return text;
  }

  const lines = [
    headers.join(","),

    ...rows.map(
      (row) =>
        [
          row.result ||
            "",

          row.classification ||
            "",

          row.type ||
            "",

          row.orderName ||
            "",

          row.createdAt ||
            "",

          row.itemName ||
            "",

          row.sku ||
            "",

          row.fulfillmentOrderStatus ||
            "",

          row.remainingQuantity ??
            "",

          row.currentQuantity ??
            "",

          row.fulfillableQuantity ??
            "",

          row.fulfillmentOrderId ||
            "",

          row.fulfillmentLineItemId ||
            "",

          row.fulfillmentId ||
            "",

          row.message ||
            "",
        ]
          .map(
            escapeCsv
          )
          .join(",")
    ),
  ];

  const csv =
    lines.join("\n");

  const blob =
    new Blob(
      [csv],
      {
        type:
          "text/csv;charset=utf-8;",
      }
    );

  const url =
    URL.createObjectURL(
      blob
    );

  const link =
    document.createElement(
      "a"
    );

  link.href =
    url;

  link.download =
    filename;

  document.body.appendChild(
    link
  );

  link.click();

  document.body.removeChild(
    link
  );

  URL.revokeObjectURL(
    url
  );
}

// ======================================================
// CHECKBOX HELPERS
// ======================================================

function setAllCheckboxes(
  checked
) {
  const checkboxes =
    document.querySelectorAll(
      'input[name="selectedTarget"]'
    );

  checkboxes.forEach(
    (checkbox, index) => {
      checkbox.checked =
        checked && index < 25;
    }
  );
}

// ======================================================
// SELECTABLE TABLE
// ======================================================

function SelectableResultsTable({
  rows,
}) {
  return (
    <div
      style={{
        overflowX:
          "auto",
      }}
    >
      <table
        style={
          tableStyle
        }
      >
        <thead>
          <tr>
            <th
              style={
                thStyle
              }
            >
              Select
            </th>

            <th
              style={
                thStyle
              }
            >
              Order
            </th>

            <th
              style={
                thStyle
              }
            >
              Date
            </th>

            <th
              style={
                thStyle
              }
            >
              Type
            </th>

            <th
              style={
                thStyle
              }
            >
              SKU
            </th>

            <th
              style={
                thStyle
              }
            >
              Item
            </th>

            <th
              style={
                thStyle
              }
            >
              FO Status
            </th>

            <th
              style={
                thStyle
              }
            >
              Remaining
            </th>

            <th
              style={
                thStyle
              }
            >
              Fulfillable
            </th>
          </tr>
        </thead>

        <tbody>
          {rows.map(
            (row, index) => (
              <tr
                key={
                  row
                    .fulfillmentLineItemId
                }
              >
                <td
                  style={
                    tdStyle
                  }
                >
                  <input
                    type="checkbox"
                    name="selectedTarget"
                    value={
                      row
                        .fulfillmentLineItemId
                    }
                    defaultChecked={index < 25}
                  />
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  <strong>
                    {
                      row.orderName
                    }
                  </strong>
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  {
                    row.createdAt
                      ?.slice(
                        0,
                        10
                      )
                  }
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  <Badge
                    label={
                      row.type
                    }

                    tone={
                      row.type ===
                      "NAVIDIUM"
                        ? "info"
                        : "warning"
                    }
                  />
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  <code>
                    {
                      row.sku
                    }
                  </code>
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  {
                    row.itemName
                  }
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  <Badge
                    label={
                      row
                        .fulfillmentOrderStatus
                    }

                    tone="success"
                  />
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  {
                    row
                      .remainingQuantity
                  }
                </td>

                <td
                  style={
                    tdStyle
                  }
                >
                  {
                    row
                      .fulfillableQuantity
                  }
                </td>
              </tr>
            )
          )}
        </tbody>
      </table>
    </div>
  );
}

// ======================================================
// STANDARD TABLE
// ======================================================

function ResultsTable({
  title,
  rows,
}) {
  return (
    <s-section>
      <s-heading>
        {title}
      </s-heading>

      <div
        style={{
          overflowX:
            "auto",

          marginTop:
            "16px",
        }}
      >
        <table
          style={
            tableStyle
          }
        >
          <thead>
            <tr>
              <th
                style={
                  thStyle
                }
              >
                Order
              </th>

              <th
                style={
                  thStyle
                }
              >
                Date
              </th>

              <th
                style={
                  thStyle
                }
              >
                Type
              </th>

              <th
                style={
                  thStyle
                }
              >
                SKU
              </th>

              <th
                style={
                  thStyle
                }
              >
                Item
              </th>

              <th
                style={
                  thStyle
                }
              >
                FO Status
              </th>

              <th
                style={
                  thStyle
                }
              >
                Remaining
              </th>

              <th
                style={
                  thStyle
                }
              >
                Fulfillable
              </th>

              <th
                style={
                  thStyle
                }
              >
                Result
              </th>
            </tr>
          </thead>

          <tbody>
            {rows.map(
              (
                row,
                index
              ) => (
                <tr
                  key={
                    row
                      .fulfillmentLineItemId ||
                    `${row.orderName}-${index}`
                  }
                >
                  <td
                    style={
                      tdStyle
                    }
                  >
                    <strong>
                      {
                        row.orderName
                      }
                    </strong>
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    {
                      row.createdAt
                        ?.slice(
                          0,
                          10
                        )
                    }
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    <Badge
                      label={
                        row.type
                      }

                      tone={
                        row.type ===
                        "NAVIDIUM"
                          ? "info"
                          : "warning"
                      }
                    />
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    <code>
                      {
                        row.sku
                      }
                    </code>
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    {
                      row.itemName
                    }
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    {
                      row
                        .fulfillmentOrderStatus
                    }
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    {
                      row
                        .remainingQuantity
                    }
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    {
                      row
                        .fulfillableQuantity
                    }
                  </td>

                  <td
                    style={
                      tdStyle
                    }
                  >
                    <Badge
                      label={
                        row.result ||
                        row.classification ||
                        "-"
                      }

                      tone={
                        row.result ===
                        "FULFILLED"
                          ? "success"
                          : row.result ===
                              "ERROR"
                            ? "critical"
                            : row.classification ===
                                "LEGACY_EXCEPTION"
                              ? "warning"
                              : "neutral"
                      }
                    />

                    {row.message && (
                      <div
                        style={{
                          marginTop:
                            "5px",

                          fontSize:
                            "12px",

                          opacity:
                            0.75,
                        }}
                      >
                        {
                          row.message
                        }
                      </div>
                    )}
                  </td>
                </tr>
              )
            )}
          </tbody>
        </table>
      </div>
    </s-section>
  );
}

// ======================================================
// STYLES
// ======================================================

const inputStyle = {
  width: "100%",
  boxSizing:
    "border-box",
  padding:
    "9px 10px",
  border:
    "1px solid #c9c9c9",
  borderRadius:
    "8px",
  background:
    "#ffffff",
};

const alertStyle = {
  padding:
    "14px 16px",
  border:
    "1px solid #efb4ae",
  borderRadius:
    "10px",
  background:
    "#fff1f0",
  color:
    "#8a1c17",
};

const tableStyle = {
  width:
    "100%",
  borderCollapse:
    "separate",
  borderSpacing:
    0,
  border:
    "1px solid #e3e3e3",
  borderRadius:
    "10px",
  overflow:
    "hidden",
};

const thStyle = {
  textAlign:
    "left",
  padding:
    "11px 12px",
  borderBottom:
    "1px solid #e3e3e3",
  background:
    "#f7f7f7",
  fontSize:
    "13px",
  whiteSpace:
    "nowrap",
};

const tdStyle = {
  padding:
    "12px",
  borderBottom:
    "1px solid #eeeeee",
  verticalAlign:
    "top",
};
export function ErrorBoundary() { return boundary.error(useRouteError()); }
export const headers = (args) => boundary.headers(args);
