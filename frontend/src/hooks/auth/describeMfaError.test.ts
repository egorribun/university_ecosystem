import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios"
import type { TFunction } from "i18next"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import i18n from "@/i18n/config"
import { describeMfaError } from "./describeMfaError"

const t = i18n.t.bind(i18n) as TFunction
const REJECTED = "The verification code did not match"

function responseError(
  status: number,
  data: unknown,
  headers: Record<string, string> = {}
): AxiosError {
  const config = { headers: new AxiosHeaders() }
  const response = {
    status,
    statusText: "",
    data,
    headers: new AxiosHeaders(headers),
    config,
  } as AxiosResponse
  return new AxiosError("Request failed", "ERR_BAD_RESPONSE", config, {}, response)
}

describe("describeMfaError", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces("auth")
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    await i18n.changeLanguage("en")
  })

  it.each(["en", "ru"])(
    "shows the caller's %s copy instead of the English API detail",
    async (lang) => {
      await i18n.changeLanguage(lang)
      const copy = `copy in ${lang}`

      expect(
        describeMfaError(responseError(400, { detail: "MFA verification failed" }), t, copy)
      ).toBe(copy)
    }
  )

  it("words a 429 with the localized limit and the wait", async () => {
    await i18n.changeLanguage("ru")
    const error = responseError(429, { detail: "MFA verification failed" }, { "Retry-After": "42" })

    expect(describeMfaError(error, t, REJECTED)).toBe(
      "Слишком много попыток. Попробуйте снова через 42 секунды."
    )
  })

  it.each([
    ["a 503", responseError(503, { detail: "MFA service unavailable" })],
    ["a network failure", new AxiosError("Network Error", "ERR_NETWORK")],
  ])("asks to try later after %s", (_label, error) => {
    expect(describeMfaError(error, t, REJECTED)).toBe(
      "The service is temporarily unavailable. Try again later."
    )
  })

  it("keeps the message of an error the client raised itself", () => {
    expect(describeMfaError(new Error("Session changed in another tab"), t, REJECTED)).toBe(
      "Session changed in another tab"
    )
  })

  it.each([new Error(""), "unavailable", null])(
    "falls back to the caller's copy for %s",
    (error) => {
      expect(describeMfaError(error, t, REJECTED)).toBe(REJECTED)
    }
  )

  it("treats HTTP 500 as service unavailable and HTTP 499 as a rejection", () => {
    expect(
      describeMfaError(responseError(500, { detail: "Internal server error" }), t, REJECTED)
    ).toBe("The service is temporarily unavailable. Try again later.")
    expect(describeMfaError(responseError(499, { detail: "Client closed" }), t, REJECTED)).toBe(
      REJECTED
    )
  })
})
