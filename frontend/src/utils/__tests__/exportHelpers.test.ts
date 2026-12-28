import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { localeMeta } from "@/i18n/metadata"
import {
  loadImageWithTimeout,
  resolveExportLocale,
  type ExportResult,
  type PdfExportOptions,
} from "@/utils/exportHelpers"

const mockI18n = vi.hoisted(() => ({ language: "ru" }))

vi.mock("@/i18n/config", () => ({
  default: mockI18n,
}))

interface MockImageInstance {
  onload: (() => void) | null
  onerror: (() => void) | null
  src: string
}

describe("exportHelpers", () => {
  beforeEach(() => {
    mockI18n.language = "ru"
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("exports ExportResult and PdfExportOptions types", () => {
    const result: ExportResult = { success: false, error: "failed" }
    const options: PdfExportOptions = { language: "en", timeZone: null }
    expect(result).toEqual({ success: false, error: "failed" })
    expect(options).toEqual({ language: "en", timeZone: null })
  })

  describe("resolveExportLocale", () => {
    it("returns Russian formatter locale for 'ru' and regional variants", () => {
      expect(resolveExportLocale("ru")).toBe(localeMeta.ru.formatterLocale)
      expect(resolveExportLocale("RU-ru")).toBe(localeMeta.ru.formatterLocale)
    })

    it("returns English formatter locale for 'en', empty string, and custom locales", () => {
      expect(resolveExportLocale("en")).toBe(localeMeta.en.formatterLocale)
      expect(resolveExportLocale("en-GB")).toBe(localeMeta.en.formatterLocale)
      expect(resolveExportLocale("")).toBe(localeMeta.en.formatterLocale)
      expect(resolveExportLocale("de-DE")).toBe(localeMeta.en.formatterLocale)
    })

    it("falls back to i18n.language when language argument is omitted", () => {
      mockI18n.language = "ru"
      expect(resolveExportLocale()).toBe(localeMeta.ru.formatterLocale)

      mockI18n.language = "en"
      expect(resolveExportLocale()).toBe(localeMeta.en.formatterLocale)

      mockI18n.language = "fr"
      expect(resolveExportLocale()).toBe(localeMeta.en.formatterLocale)
    })
  })

  describe("loadImageWithTimeout", () => {
    let lastImage: MockImageInstance | null

    beforeEach(() => {
      vi.useFakeTimers()
      const created: MockImageInstance = {
        onload: null,
        onerror: null,
        src: "",
      }
      lastImage = created
      vi.stubGlobal(
        "Image",
        class FakeImage {
          constructor() {
            return created
          }
        }
      )
    })

    it("resolves with the image on onload and clears the timeout", async () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
      const promise = loadImageWithTimeout("data:image/png;base64,abc", 500)

      expect(lastImage?.src).toBe("data:image/png;base64,abc")
      lastImage?.onload?.()

      await expect(promise).resolves.toBe(lastImage)
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(1_000)
    })

    it("rejects with 'Image load failed' on onerror and clears the timeout", async () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
      const promise = loadImageWithTimeout("data:image/png;base64,bad", 500)

      lastImage?.onerror?.()

      await expect(promise).rejects.toThrow("Image load failed")
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(1_000)
    })

    it("rejects with 'Image load timed out' when timeoutMs elapses and detaches handlers", async () => {
      const promise = loadImageWithTimeout("data:image/png;base64,slow", 250)
      let settled = false
      promise.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )

      vi.advanceTimersByTime(249)
      await Promise.resolve()
      expect(settled).toBe(false)

      vi.advanceTimersByTime(1)
      await expect(promise).rejects.toThrow("Image load timed out")
      expect(lastImage?.onload).toBeNull()
      expect(lastImage?.onerror).toBeNull()
    })

    it("uses the default 10s timeout when timeoutMs is omitted", async () => {
      const promise = loadImageWithTimeout("data:image/png;base64,default-timeout")
      let settled = false
      promise.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )

      vi.advanceTimersByTime(9_999)
      await Promise.resolve()
      expect(settled).toBe(false)

      vi.advanceTimersByTime(1)
      await expect(promise).rejects.toThrow("Image load timed out")
    })
  })
})
