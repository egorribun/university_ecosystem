/**
 * A queued report as the replay queue stores it: a replay pass sends `payload` to `reportUrl`,
 * which follows `url` unless a test sets it.
 */
export function reportRecord<T extends { url: string }>(record: T) {
  return {
    reportUrl: record.url,
    method: "POST",
    idempotencyKey: crypto.randomUUID(),
    timestamp: Date.now(),
    retryCount: 0,
    sessionNonce: null,
    ...record,
  }
}
