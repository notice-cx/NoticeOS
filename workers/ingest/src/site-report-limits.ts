// What one site may send and store with its own report token. Its report comes
// from outside this server, and whoever holds the token can send it, so it has
// bounds that a report the server fetches or writes itself does not need. A real
// report names a few dozen metrics at most and raises a few alerts, once a day.
// The guides state these numbers (docs/guides/send-your-own-report.md,
// docs/guides/record-your-releases.md).
export const SITE_REPORT_LIMITS = Object.freeze({
  metrics: 200, flags: 50, nameLength: 100, messageLength: 1000,
  /** How far a sender's clock may run ahead of this one. */
  clockAheadMs: 5 * 60_000,
  /** Stored for one site within a day: retries, and a year of past days at once. */
  reportsPerDay: 400, reportBytesPerDay: 10 * 1024 * 1024,
  releasesPerDay: 200,
});
