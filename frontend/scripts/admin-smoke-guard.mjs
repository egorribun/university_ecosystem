/**
 * Fails the admin smoke on what a screenshot cannot show: an API call answered
 * with 4xx/5xx, a request that never got an answer, and an uncaught page error.
 *
 * Violations hold the smoke page label, the method and a redacted path only:
 * no query strings, headers, bodies, identifiers or addresses.
 */

const MESSAGE_LIMIT = 200

const REDACTIONS = [
  [/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/giu, "[email]"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/gu, "[token]"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "[id]"],
  [/(https?:\/\/[^\s?#]+)[?#]\S*/gu, "$1"],
  [/\b(?=[\w-]*\d)[\w-]{24,}/gu, "[token]"],
]

export function redactAdminSmokeText(value) {
  let text = typeof value === "string" ? value : ""
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement)
  return text.replace(/\s+/gu, " ").trim().slice(0, MESSAGE_LIMIT)
}

export function formatAdminSmokeViolation({ kind, page, method, path, detail }) {
  return [kind, `page=${page}`, method, path, detail].filter(Boolean).join(" ")
}

export function createAdminNetworkGuard({ origin }) {
  const expectedOrigin = new URL(origin).origin
  const violations = []
  const answered = new Set()
  const pending = new Set()
  const idleWaiters = new Set()
  let label = "bootstrap"

  function describe(request) {
    const url = new URL(request.url())
    const sameOrigin = url.origin === expectedOrigin
    return {
      isApi: sameOrigin && url.pathname.startsWith("/api/"),
      pathname: url.pathname,
      method: request.method(),
      path: redactAdminSmokeText(sameOrigin ? url.pathname : `${url.origin}${url.pathname}`),
    }
  }

  function record(kind, { method, path, detail } = {}) {
    violations.push({ kind, page: label, method, path, detail })
  }

  function settled(request) {
    pending.delete(request)
    if (pending.size === 0) for (const resolve of [...idleWaiters]) resolve()
  }

  return {
    violations,
    record,
    setPage(value) {
      label = value
    },
    answered: (pathname) => answered.has(pathname),
    attach(context) {
      context.on("request", (request) => {
        if (describe(request).isApi && request.resourceType() !== "eventsource") {
          pending.add(request)
        }
      })
      context.on("requestfinished", settled)
      context.on("response", (response) => {
        const { isApi, pathname, method, path } = describe(response.request())
        if (!isApi) return
        const status = response.status()
        if (status >= 400) record("http_error", { method, path, detail: `HTTP ${status}` })
        else if (status === 200) answered.add(pathname)
      })
      context.on("requestfailed", (request) => {
        const { method, path } = describe(request)
        record("request_failed", {
          method,
          path,
          detail: redactAdminSmokeText(request.failure()?.errorText),
        })
        settled(request)
      })
      context.on("weberror", (webError) => {
        const error = webError.error()
        record("page_error", { detail: redactAdminSmokeText(`${error.name}: ${error.message}`) })
      })
    },
    /**
     * Resolves once no API call is in flight, so that leaving the page cannot
     * cancel one and every answer is attributed to the page that asked. A call
     * still unanswered at the deadline is a violation.
     */
    async settle(timeoutMs) {
      if (pending.size === 0) return
      let finish
      let deadline
      await new Promise((resolve) => {
        finish = () => resolve()
        idleWaiters.add(finish)
        deadline = setTimeout(() => {
          for (const request of pending) {
            const { method, path } = describe(request)
            record("request_unanswered", { method, path })
          }
          pending.clear()
          resolve()
        }, timeoutMs)
      })
      clearTimeout(deadline)
      idleWaiters.delete(finish)
    },
  }
}
