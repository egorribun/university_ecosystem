import * as Sentry from "@sentry/react"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import "@/app/logger"
import { hideSearchText, hideSearchTextInEvent } from "@/utils/searchPrivacy"

const TYPED = "zzanna"

describe("hideSearchText", () => {
  it.each([
    [`/api/v1/search?q=${TYPED}&type=all`, "/api/v1/search?q=REDACTED&type=all"],
    [`/api/v1/events?limit=8&search=${TYPED}#top`, "/api/v1/events?limit=8&search=REDACTED#top"],
    [`/api/v1/news/search?query=${TYPED}`, "/api/v1/news/search?query=REDACTED"],
    [`/api/v1/users?full_name=${TYPED}%20p`, "/api/v1/users?full_name=REDACTED"],
    [`q=${TYPED}&limit=8`, "q=REDACTED&limit=8"],
    [
      `/api/v1/events?location=${TYPED}&loc=${TYPED}`,
      "/api/v1/events?location=REDACTED&loc=REDACTED",
    ],
    [`/events?Q=${TYPED}&Full_Name=${TYPED}`, "/events?Q=REDACTED&Full_Name=REDACTED"],
    [`GET '/news?q=${TYPED}' failed`, "GET '/news?q=REDACTED' failed"],
    [`/news?q=${TYPED} /events?q=${TYPED}`, "/news?q=REDACTED /events?q=REDACTED"],
    [
      `/login?redirect=%2Fnews%3Fq%3D${TYPED}%26page%3D2`,
      "/login?redirect=%2Fnews%3Fq%3DREDACTED%26page%3D2",
    ],
    [
      `/login?redirect=%2Fnews%3fpage%3d2%26q%3d${TYPED}%23a`,
      "/login?redirect=%2Fnews%3fpage%3d2%26q%3dREDACTED%23a",
    ],
  ])("hides only the searched words in %s", (address, hidden) => {
    expect(hideSearchText(address)).toBe(hidden)
  })

  it.each(["/news?faq=anna&sequence=2", "research=anna", "/search", "/news?q"])(
    "keeps %s",
    (address) => {
      expect(hideSearchText(address)).toBe(address)
    }
  )
})

describe("hideSearchTextInEvent", () => {
  it("copies the event and leaves what the application still holds alone", () => {
    const address = `/news?q=${TYPED}`
    const failure = new Error(address)
    const held: Record<string, unknown> = { address, list: [address, 8, null, true] }
    held.self = held
    const bare: unknown = Object.assign(Object.create(null), { address })

    const hidden = hideSearchTextInEvent({ extra: { held, failure, bare } })

    expect(hidden.extra.held.address).toBe("/news?q=REDACTED")
    expect(hidden.extra.held.list).toEqual(["/news?q=REDACTED", 8, null, true])
    expect(hidden.extra.held.self).toBe(hidden.extra.held)
    expect(hidden.extra.bare).toEqual({ address: "/news?q=REDACTED" })
    expect(hidden.extra.failure).toBe(failure)
    expect(held.address).toBe(address)
  })
})

describe("reports the Sentry SDK sends", () => {
  const sent: string[] = []
  const referrer = `${window.location.origin}/events?q=${TYPED}`

  beforeAll(() => {
    Object.defineProperty(document, "referrer", { configurable: true, value: referrer })
    Sentry.init({
      dsn: "https://public@sentry.invalid/1",
      transport: () => ({
        send: async (envelope) => {
          sent.push(JSON.stringify(envelope))
          return {}
        },
        flush: async () => true,
      }),
    })
  })

  afterAll(async () => {
    await Sentry.close()
    Reflect.deleteProperty(document, "referrer")
    window.history.replaceState(null, "", "/")
  })

  it("hold no searched words in the page, referrer, breadcrumbs, names or spans", async () => {
    window.history.pushState(null, "", `/news?q=${TYPED}`)
    Sentry.addBreadcrumb({
      category: "xhr",
      data: { url: `/api/v1/search?q=${TYPED}&type=all` },
    })
    Sentry.captureMessage("search failed")
    Sentry.captureEvent({
      type: "transaction",
      transaction: `/news?q=${TYPED}`,
      contexts: { trace: { trace_id: "0".repeat(32), span_id: "1".repeat(16) } },
      spans: [
        {
          trace_id: "0".repeat(32),
          span_id: "2".repeat(16),
          start_timestamp: 1,
          timestamp: 2,
          status: "ok",
          description: `GET /api/v1/search?q=${TYPED}`,
          data: { "url.query": `q=${TYPED}`, "http.url": `/api/v1/users?full_name=${TYPED}` },
        },
      ],
    })
    await Sentry.flush()

    const reports = sent.join("\n")
    expect(reports).toContain("search failed")
    expect(reports).toContain("/news?q=REDACTED")
    expect(reports).toContain("/events?q=REDACTED")
    expect(reports).toContain("/api/v1/search?q=REDACTED&type=all")
    expect(reports).toContain("GET /api/v1/search?q=REDACTED")
    expect(reports).toContain("q=REDACTED")
    expect(reports).toContain("full_name=REDACTED")
    expect(reports).not.toContain(TYPED)
  })
})
