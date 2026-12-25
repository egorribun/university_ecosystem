export function createPushLedgerObservation(
  project: string,
  retry: number
): {
  report: (
    scenario: "chat" | "reply",
    notificationId: string,
    expectedEndpoint: unknown,
    timeoutMs: number
  ) => Promise<void>
}
