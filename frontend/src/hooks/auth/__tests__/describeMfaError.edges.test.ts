import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios"
import type { TFunction } from "i18next"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import i18n from "@/i18n/config"
import { describeMfaError } from "../describeMfaError"

const t = i18n.t.bind(i18n) as TFunction
const REJECTED = "The verification code did not match"

function responseError(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() }
  const response = {
    status,
    statusText: "",
    data,
    headers: new AxiosHeaders(),
    config,
  } as AxiosResponse
  return new AxiosError("Request failed", "ERR_BAD_RESPONSE", config, {}, response)
}

describe("describeMfaError edges", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces(["auth", "common"])
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    await i18n.changeLanguage("en")
  })

  it("words a too_many_sessions refusal with the localized session limit copy", () => {
    const error = responseError(403, { detail: "too_many_sessions" })

    expect(describeMfaError(error, t, REJECTED)).toBe(
      "You've reached the limit of active sessions. Sign out on another device and try again."
    )
  })
})
