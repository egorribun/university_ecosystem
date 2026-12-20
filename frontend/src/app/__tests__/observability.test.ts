import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@sentry/react", () => ({
  init: vi.fn(),
}))
vi.mock("../telemetry", () => ({
  initTelemetry: vi.fn(),
}))
vi.mock("../logger", () => ({
  logInfo: vi.fn(),
}))

import * as Sentry from "@sentry/react"
import { initObservability, resetObservabilityForTesting } from "../observability"

describe("initObservability Sentry HTTP header redaction", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetObservabilityForTesting()
  })

  afterEach(() => {
    resetObservabilityForTesting()
  })

  it("configures request and response HTTP header deny lists in Sentry data collection", () => {
    const env: ImportMetaEnv = {
      BASE_URL: "/",
      MODE: "production",
      DEV: false,
      PROD: true,
      SSR: false,
      VITE_SENTRY_DSN: "https://dsn.example.invalid/123",
      VITE_ENVIRONMENT: "production",
    }
    const expectedDenyList = ["forwarded", "-ip", "remote-", "via", "-user"]

    expect(initObservability(env)).toBe(true)
    expect(Sentry.init).toHaveBeenCalledOnce()
    expect(Sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dataCollection: expect.objectContaining({
          httpHeaders: {
            request: { deny: expectedDenyList },
            response: { deny: expectedDenyList },
          },
        }),
      })
    )
  })
})
