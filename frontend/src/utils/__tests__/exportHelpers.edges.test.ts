import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { localeMeta } from "@/i18n/metadata"
import { loadImageWithTimeout, resolveExportLocale } from "@/utils/exportHelpers"

const mockI18n = vi.hoisted(() => ({ language: "ru" }))

vi.mock("@/i18n/config", () => ({
  default: mockI18n,
}))

interface SyncMockImage {
  onload: (() => void) | null
  onerror: (() => void) | null
  src: string
}

function createSyncImage(trigger: "onload" | "onerror"): SyncMockImage {
  let srcValue = ""
  const image: SyncMockImage = {
    onload: null,
    onerror: null,
    get src() {
      return srcValue
    },
    set src(value: string) {
      srcValue = value
      image[trigger]?.()
    },
  }
  return image
}

describe("exportHelpers edge cases", () => {
  beforeEach(() => {
    mockI18n.language = "ru"
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe("resolveExportLocale", () => {
    it("matches only the 'ru' prefix, not suffix or 'r' prefix", () => {
      expect(resolveExportLocale("ru-KZ")).toBe(localeMeta.ru.formatterLocale)
      expect(resolveExportLocale("en-RU")).toBe(localeMeta.en.formatterLocale)
      expect(resolveExportLocale("ro")).toBe(localeMeta.en.formatterLocale)
    })
  })

  describe("loadImageWithTimeout", () => {
    it("resolves and clears the timer on synchronous onload", async () => {
      vi.useFakeTimers()
      const image = createSyncImage("onload")
      vi.stubGlobal(
        "Image",
        class FakeImage {
          constructor() {
            return image
          }
        }
      )

      const promise = loadImageWithTimeout("data:image/png;base64,sync-ok", 500)

      expect(vi.getTimerCount()).toBe(0)
      await expect(promise).resolves.toBe(image)

      vi.advanceTimersByTime(1_000)
      expect(image.onload).not.toBeNull()
      expect(image.onerror).not.toBeNull()
    })

    it("rejects and clears the timer on synchronous onerror", async () => {
      vi.useFakeTimers()
      const image = createSyncImage("onerror")
      vi.stubGlobal(
        "Image",
        class FakeImage {
          constructor() {
            return image
          }
        }
      )

      const promise = loadImageWithTimeout("data:image/png;base64,sync-bad", 500)
      promise.catch(() => undefined)

      expect(vi.getTimerCount()).toBe(0)
      await expect(promise).rejects.toThrow("Image load failed")

      vi.advanceTimersByTime(1_000)
      expect(image.onload).not.toBeNull()
      expect(image.onerror).not.toBeNull()
    })
  })
})
