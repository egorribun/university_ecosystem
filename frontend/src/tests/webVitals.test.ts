import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("web-vitals", () => ({
  onCLS: vi.fn(),
  onFCP: vi.fn(),
  onINP: vi.fn(),
  onLCP: vi.fn(),
  onTTFB: vi.fn(),
}))

import { initWebVitals, resetWebVitalsForTesting } from "../app/webVitals"

type MutableEnv = ImportMetaEnv & {
  VITE_ENABLE_WEB_VITALS?: string
  VITE_WEB_VITALS_ENDPOINT?: string
}

function createEnv(overrides: Partial<MutableEnv> = {}): MutableEnv {
  return {
    BASE_URL: "http://localhost",
    DEV: false,
    PROD: true,
    MODE: "production",
    VITE_ENABLE_WEB_VITALS: "true",
    ...overrides,
  } as MutableEnv
}

// General initWebVitals coverage lives in src/app/__tests__/webVitals.test.ts.
// Retain only the unique `typeof document === "undefined"` SSR branch test here
// so webVitals.ts keeps 100% branch coverage without duplicating the suite.
describe("initWebVitals SSR document guard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWebVitalsForTesting()
  })

  it("skips gracefully when the DOM is unavailable", () => {
    vi.stubGlobal("document", undefined)

    try {
      const result = initWebVitals(createEnv())
      expect(result).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
