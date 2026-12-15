// UTC on the server for deterministic SSR; browser-local on mount.
export function defaultScanDates(now = new Date(), utc = false) {
  const year = utc ? now.getUTCFullYear() : now.getFullYear();
  const month = (utc ? now.getUTCMonth() : now.getMonth()) + 1;
  const day = utc ? now.getUTCDate() : now.getDate();
  return { startDate: `${year}-01-01`, endDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` };
}
