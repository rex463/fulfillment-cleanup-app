// Browser-only orchestration helpers. No Shopify credentials or mutations here.
export const BULK_BATCH_SIZE = 25;

export function createBulkJob(rows, previewToken, shop) {
  const ids = [...new Set(rows.map(row => row.fulfillmentLineItemId))];
  if (!shop || !previewToken || !ids.length || ids.some(id => typeof id !== 'string' || !id)) {
    throw new Error('Scan again before starting bulk fulfillment.');
  }
  return { ids, previewToken, shop, offset: 0, results: [], phase: 'running', message: '' };
}

export function nextBulkBatch(job) {
  return job.ids.slice(job.offset, job.offset + BULK_BATCH_SIZE);
}

export function settleBulkBatch(job, ids, response) {
  const rows = response?.results;
  const expected = nextBulkBatch(job);
  const validIds = ids.length > 0 && ids.length === expected.length && ids.every((id, i) => id === expected[i]);
  const validRows = Array.isArray(rows) && rows.length === ids.length && new Set(rows.map(row => row?.fulfillmentLineItemId)).size === ids.length && rows.every(row => ids.includes(row?.fulfillmentLineItemId) && ['FULFILLED', 'SKIPPED', 'ERROR'].includes(row?.result));
  if (!validIds || response?.mode !== 'fulfill' || !validRows) {
    return { ...job, phase: 'stopped', message: response?.error || 'Batch result could not be verified. Some items may already have been fulfilled. Export confirmed results and scan again; do not replay this batch.' };
  }
  const offset = job.offset + ids.length;
  const results = [...job.results, ...rows];
  const failed = rows.some(row => row.result === 'ERROR');
  let phase = 'running';
  let message = '';
  if (failed) {
    phase = 'stopped';
    message = 'A batch reported an error. No further batches will start. Export results and scan again to review current Shopify quantities before retrying.';
  } else if (offset === job.ids.length) {
    phase = 'completed';
    message = 'All reviewed items were attempted. Scan again to confirm remaining eligibility and review skipped items.';
  } else if (job.phase === 'cancelling') {
    phase = 'cancelled';
    message = 'Remaining batches cancelled. Completed fulfillments are not undone. Scan again before restarting.';
  } else if (job.phase === 'pausing') {
    phase = 'paused';
    message = 'Paused after the current batch. Resume here or cancel and scan again.';
  }
  return { ...job, offset, results, phase, message };
}

export function isBulkActive(job) {
  return !!job && ['running', 'pausing', 'paused', 'cancelling'].includes(job.phase);
}
