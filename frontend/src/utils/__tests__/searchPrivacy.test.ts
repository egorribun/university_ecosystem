import * as Sentry from "@sentry/react"
import axios from "axios"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import "@/utils/searchPrivacySpans"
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
    // The closing quote of a log text goes with the value: an apostrophe can be typed.
    [`GET '/news?q=${TYPED}' failed`, "GET '/news?q=REDACTED failed"],
    [`/news?q=${TYPED} /events?q=${TYPED}`, "/news?q=REDACTED /events?q=REDACTED"],
    [
      `/login?redirect=%2Fnews%3Fq%3D${TYPED}%26page%3D2`,
      "/login?redirect=%2Fnews%3Fq%3DREDACTED%26page%3D2",
    ],
    [
      `/login?redirect=%2Fnews%3fpage%3d2%26q%3d${TYPED}%23a`,
      "/login?redirect=%2Fnews%3fpage%3d2%26q%3dREDACTED%23a",
    ],
    // A return address encoded twice and four times over.
    [
      `/login?redirect=%252Fnews%253Fq%253D${TYPED}%252526b%2526page%253D2`,
      "/login?redirect=%252Fnews%253Fq%253DREDACTED",
    ],
    [
      `/login?redirect=%2525252Fnews%2525253Fq%2525253D${TYPED}%26page%3D2`,
      "/login?redirect=%2525252Fnews%2525253Fq%2525253DREDACTED%26page%3D2",
    ],
    // The "=" may have stayed as it is inside a return address.
    [
      `/login?redirect=%2Fnews%3Fq=${TYPED}%26page%3D2`,
      "/login?redirect=%2Fnews%3Fq=REDACTED%26page%3D2",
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

describe("hideSearchText with the secrets of mailed links", () => {
  const mailed = "zzsecret-token_1.x~y"

  it.each([
    [`/reset-password#token=${mailed}`, "/reset-password#token=REDACTED"],
    [`/settings/email-confirm#token=${mailed}&a=1`, "/settings/email-confirm#token=REDACTED&a=1"],
    [
      `https://host.test/settings/email-confirm?token=${mailed}`,
      "https://host.test/settings/email-confirm?token=REDACTED",
    ],
    [`/reset-password?lang=ru&Token=${mailed}#top`, "/reset-password?lang=ru&Token=REDACTED#top"],
    [`/reset-password#legacy-token=${mailed}`, "/reset-password#legacy-token=REDACTED"],
    // The query or fragment alone, as a span attribute holds it.
    [`token=${mailed}`, "token=REDACTED"],
    [`#token=${mailed}`, "#token=REDACTED"],
    // A request body kept as text.
    [`{"token":"${mailed}","lang":"ru"}`, '{"token":"REDACTED","lang":"ru"}'],
    [`body: { "legacy-Token" : "${mailed}" }`, 'body: { "legacy-Token" : "REDACTED" }'],
    // A link sent long ago carries it as a part of the path.
    [`/reset-password/${mailed}`, "/reset-password/REDACTED"],
    [
      `GET https://host.test/reset-password/${mailed}?lang=en`,
      "GET https://host.test/reset-password/REDACTED?lang=en",
    ],
    // Inside a return address, once and twice encoded.
    [
      `/login?redirect=%2Fsettings%2Femail-confirm%3Ftoken%3D${mailed}%26a%3D1`,
      "/login?redirect=%2Fsettings%2Femail-confirm%3Ftoken%3DREDACTED%26a%3D1",
    ],
    [
      `/login?redirect=%2Freset-password%23token%3D${mailed}`,
      "/login?redirect=%2Freset-password%23token%3DREDACTED",
    ],
    [
      `/login?redirect=%252Freset-password%252F${mailed}`,
      "/login?redirect=%252Freset-password%252FREDACTED",
    ],
  ])("hides only the secret in %s", (address, hidden) => {
    expect(hideSearchText(address)).toBe(hidden)
  })

  it.each([
    "/reset-password",
    "/_public/reset-password/",
    "access_token_expired=1",
    "/forgot-password#tokens",
  ])("keeps %s", (address) => {
    expect(hideSearchText(address)).toBe(address)
  })
})

describe("hideSearchText with punctuation the clients send as it is", () => {
  // What encodeURIComponent leaves as it is, and `: $ ,` which axios turns back.
  const typed = "O'Brien(b)!c*d~e-f_g.h:i$j,k+l m"
  const sent = axios.getUri({ url: "/api/v1/search", params: { q: typed, type: "all" } })

  it("hides the whole value of a request address", () => {
    expect(sent).toContain("q=O'Brien(b)!c*d~e-f_g.h:i$j,k%2Bl+m&")
    expect(hideSearchText(sent)).toBe("/api/v1/search?q=REDACTED&type=all")
  })

  it("hides the whole value of an address encoded into another one", () => {
    const address = `/login?redirect=${encodeURIComponent(sent)}`

    expect(address).toContain("q%3DO'Brien(b)!c*d~e-f_g.h%3Ai%24j%2Ck")
    expect(hideSearchText(address)).toBe(
      "/login?redirect=%2Fapi%2Fv1%2Fsearch%3Fq%3DREDACTED%26type%3Dall"
    )
  })
})

describe("hideSearchText with an over-long text", () => {
  const limit = 64 * 1024

  it.each(["a", "%25"])("cuts a value of millions of characters made of %s", (unit) => {
    const hidden = hideSearchText(`x=%3Fq%3D${unit.repeat((8 * 1024 * 1024) / unit.length)}`)

    expect(hidden).toBe("x=%3Fq%3DREDACTED[TRUNCATED]")
  })

  it.each(["&q=", "&full_name=", "%26q%3D", "%253Floc%253D", "%3Fq="])(
    "lets no typed character past a cut around %s",
    (parameter) => {
      const tail = `?page=1${parameter}${TYPED}`
      const leaked: number[] = []
      for (let before = limit - tail.length - 1; before <= limit + 1; before += 1) {
        const hidden = hideSearchText(`${"a".repeat(before)}${tail}${"a".repeat(100)}`)
        if (hidden.replace("[TRUNCATED]", "").includes(TYPED.charAt(0))) leaked.push(before)
      }

      expect(leaked).toEqual([])
    }
  )

  it("keeps a text of the limit whole", () => {
    const text = "a".repeat(limit)

    expect(hideSearchText(text)).toBe(text)
  })
})

describe("hideSearchTextInEvent with a shared value", () => {
  it("hands the same copy to every place that holds one list or record", () => {
    const list = [`/news?q=${TYPED}`]
    const record = { address: `/news?q=${TYPED}` }

    const hidden = hideSearchTextInEvent({ list, listAgain: list, record, recordAgain: record })

    expect(hidden.listAgain).toBe(hidden.list)
    expect(hidden.recordAgain).toBe(hidden.record)
    expect(hidden.list).toEqual(["/news?q=REDACTED"])
    expect(hidden.record).toEqual({ address: "/news?q=REDACTED" })
  })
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

describe("hideSearchTextInEvent with shared and self-containing lists", () => {
  it("copies a list once, however often the event holds it", () => {
    const list: unknown[] = [`/news?q=${TYPED}`]
    list.push(list)

    const hidden = hideSearchTextInEvent({ first: list, again: list })

    expect(hidden.first[0]).toBe("/news?q=REDACTED")
    expect(hidden.first[1]).toBe(hidden.first)
    expect(hidden.again).toBe(hidden.first)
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

  it("hold no secret of a mailed link in the page, referrer, breadcrumbs, names or spans", async () => {
    const mailed = "zzsecret"
    const first = sent.length
    window.history.pushState(null, "", `/settings/email-confirm?token=${mailed}1#token=${mailed}2`)
    window.history.replaceState(null, "", "/settings/email-confirm")
    window.history.pushState(null, "", `/reset-password#token=${mailed}3`)
    const before = document.referrer
    Object.defineProperty(document, "referrer", {
      configurable: true,
      value: `${window.location.origin}/reset-password/${mailed}4`,
    })
    Sentry.captureMessage("reset failed")
    Sentry.captureEvent({
      type: "transaction",
      transaction: `/reset-password/${mailed}5`,
      contexts: { trace: { trace_id: "0".repeat(32), span_id: "1".repeat(16) } },
      spans: [
        {
          trace_id: "0".repeat(32),
          span_id: "3".repeat(16),
          start_timestamp: 1,
          timestamp: 2,
          status: "ok",
          description: `navigation /settings/email-confirm#token=${mailed}6`,
          data: { "url.fragment": `token=${mailed}7`, "url.path": `/reset-password/${mailed}8` },
        },
      ],
    })
    await Sentry.flush()
    Object.defineProperty(document, "referrer", { configurable: true, value: before })

    const reports = sent.slice(first).join("\n")
    expect(reports).toContain("reset failed")
    expect(reports).toContain("/reset-password#token=REDACTED")
    expect(reports).toContain("/settings/email-confirm?token=REDACTED#token=REDACTED")
    expect(reports).toContain("/reset-password/REDACTED")
    expect(reports).toContain("token=REDACTED")
    expect(reports).not.toContain(mailed)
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
