import type { Page } from "@playwright/test"

export function createPushLedgerObservation(
  project: string,
  retry: number
): {
  watchWorker: (page: Page) => Promise<void>
  report: (
    scenario: "chat" | "reply",
    notificationId: string,
    expectedEndpoint: unknown,
    timeoutMs: number
  ) => Promise<void>
}
