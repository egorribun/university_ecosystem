import type { Page, Request } from "@playwright/test"

/** Observe only this page's same-origin event creation without recording payloads. */
export function observeEventCreation(page: Page, baseUrl: string) {
  const origin = new URL(baseUrl).origin
  const completions: Promise<boolean>[] = []
  const onRequest = (request: Request) => {
    const url = new URL(request.url())
    if (request.method() !== "POST" || url.origin !== origin || url.pathname !== "/api/v1/events") {
      return
    }
    completions.push(
      request
        .response()
        .then(async (response) => response !== null && (await response.finished()) === null)
        .catch(() => false)
    )
  }
  page.on("request", onRequest)

  return {
    async settledOnce(timeoutMs: number): Promise<boolean> {
      if (completions.length !== 1 || !Number.isFinite(timeoutMs) || timeoutMs < 1) return false
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const expired = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs)
        })
        const completed = await Promise.race([completions[0]!, expired])
        return completed && completions.length === 1
      } finally {
        clearTimeout(timer)
      }
    },
    stop(): void {
      page.off("request", onRequest)
    },
  }
}
