import { startTransition } from "react"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { logError } from "@/app/logger"
import { useShare } from "../useShare"

vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

const mockLogError = vi.mocked(logError)

describe("useShare edge cases", () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  const originalSecureContext = Object.getOwnPropertyDescriptor(window, "isSecureContext")

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()

    Object.defineProperty(navigator, "share", {
      value: vi.fn().mockResolvedValue(undefined),
      configurable: true,
      writable: true,
    })
    Object.defineProperty(navigator, "canShare", {
      value: vi.fn(() => true),
      configurable: true,
      writable: true,
    })
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(window, "isSecureContext", {
      value: true,
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator)
    }
    if (originalSecureContext) {
      Object.defineProperty(window, "isSecureContext", originalSecureContext)
    }
  })

  it("initializes sharing and copying states as idle", () => {
    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1" })
    )

    expect(result.current.sharing).toBe(false)
    expect(result.current.copyingLink).toBe(false)
    expect(result.current.copiedLink).toBe(false)
    expect(result.current.shareDialogOpen).toBe(false)
  })

  it("builds default channel ids, labels, and share URLs across Telegram, WhatsApp, and Email", () => {
    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1" })
    )

    expect(result.current.shareOptions.map(({ id, label, href }) => ({ id, label, href }))).toEqual(
      [
        {
          id: "telegram",
          label: "Telegram",
          href: "https://t.me/share/url?url=https%3A%2F%2Fexample.test%2Fnews%2F1&text=Campus%20News",
        },
        {
          id: "whatsapp",
          label: "WhatsApp",
          href: "https://api.whatsapp.com/send?text=Campus%20News%20https%3A%2F%2Fexample.test%2Fnews%2F1",
        },
        {
          id: "email",
          label: "Email",
          href: "mailto:?subject=Campus%20News&body=Campus%20News%0Ahttps%3A%2F%2Fexample.test%2Fnews%2F1",
        },
      ]
    )
  })

  it("applies custom channel translations and falls back to Share when no title is provided", () => {
    const { result } = renderHook(() =>
      useShare({
        title: "",
        url: "https://example.test/item",
        translations: {
          telegram: "Send via TG",
          whatsapp: "Send via WA",
          email: "Send via Mail",
        },
      })
    )

    expect(result.current.shareOptions.map(({ id, label, href }) => ({ id, label, href }))).toEqual(
      [
        {
          id: "telegram",
          label: "Send via TG",
          href: "https://t.me/share/url?url=https%3A%2F%2Fexample.test%2Fitem&text=Share",
        },
        {
          id: "whatsapp",
          label: "Send via WA",
          href: "https://api.whatsapp.com/send?text=Share%20https%3A%2F%2Fexample.test%2Fitem",
        },
        {
          id: "email",
          label: "Send via Mail",
          href: "mailto:?subject=Share&body=Share%0Ahttps%3A%2F%2Fexample.test%2Fitem",
        },
      ]
    )
  })

  it("updates share options and handlers when url, title, translations, and onNotify change", async () => {
    const firstNotify = vi.fn()
    const secondNotify = vi.fn()

    const { result, rerender } = renderHook(
      (props: Parameters<typeof useShare>[0]) => useShare(props),
      {
        initialProps: {
          title: "Initial Title",
          url: "https://example.test/first",
          onNotify: firstNotify,
          translations: {
            telegram: "TG 1",
            shareSuccess: "Shared 1",
            linkCopied: "Copied 1",
          },
        },
      }
    )

    rerender({
      title: "Updated Title",
      url: "https://example.test/second",
      onNotify: secondNotify,
      translations: {
        telegram: "TG 2",
        shareSuccess: "Shared 2",
        linkCopied: "Copied 2",
      },
    })

    expect(result.current.shareOptions[0]?.label).toBe("TG 2")
    expect(result.current.shareOptions[0]?.href).toBe(
      "https://t.me/share/url?url=https%3A%2F%2Fexample.test%2Fsecond&text=Updated%20Title"
    )

    await act(async () => {
      await result.current.handleShare()
    })
    expect(navigator.share).toHaveBeenLastCalledWith({
      title: "Updated Title",
      text: "Updated Title",
      url: "https://example.test/second",
    })
    expect(secondNotify).toHaveBeenCalledWith("Shared 2")
    expect(firstNotify).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.handleCopyLink()
    })
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith("https://example.test/second")
    expect(secondNotify).toHaveBeenCalledWith("Copied 2")
    expect(firstNotify).not.toHaveBeenCalled()
  })

  it("opens fallback share dialog cleanly when navigator is undefined", async () => {
    const onNotify = vi.fn()
    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1", onNotify })
    )

    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      configurable: true,
      writable: true,
    })

    await act(async () => {
      await result.current.handleShare()
    })

    expect(result.current.shareDialogOpen).toBe(true)
    expect(mockLogError).not.toHaveBeenCalled()
    expect(onNotify).not.toHaveBeenCalled()
  })

  it("logs and notifies when native share rejects with a standard error or nullish reason", async () => {
    const onNotify = vi.fn()
    const failure = new Error("Native share crashed")
    vi.mocked(navigator.share).mockRejectedValueOnce(failure)

    const { result } = renderHook(() =>
      useShare({
        title: "Campus News",
        url: "https://example.test/news/1",
        onNotify,
        translations: { shareError: "Could not share" },
      })
    )

    await act(async () => {
      await result.current.handleShare()
    })

    expect(mockLogError).toHaveBeenCalledWith(failure)
    expect(onNotify).toHaveBeenCalledWith("Could not share")

    mockLogError.mockClear()
    onNotify.mockClear()
    vi.mocked(navigator.share).mockRejectedValueOnce(null)

    await act(async () => {
      await result.current.handleShare()
    })

    expect(mockLogError).toHaveBeenCalledWith(null)
    expect(onNotify).toHaveBeenCalledWith("Could not share")
    expect(result.current.sharing).toBe(false)
  })

  it("reports secure-context error when clipboard is unavailable on insecure HTTP", async () => {
    const onNotify = vi.fn()
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(window, "isSecureContext", {
      value: false,
      configurable: true,
      writable: true,
    })

    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1", onNotify })
    )

    await act(async () => {
      await result.current.handleCopyLink()
    })

    expect(mockLogError).toHaveBeenCalledOnce()
    const logged = mockLogError.mock.calls[0]?.[0]
    expect(logged).toBeInstanceOf(Error)
    expect(logged).not.toBeInstanceOf(TypeError)
    expect(logged instanceof Error ? logged.message : "").toBe(
      "Clipboard API requires a secure context (HTTPS)"
    )
    expect(onNotify).toHaveBeenCalledWith("Copy failed")
  })

  it("reports unavailable clipboard error in a secure context without clipboard API", async () => {
    const onNotify = vi.fn()
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(window, "isSecureContext", {
      value: true,
      configurable: true,
      writable: true,
    })

    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1", onNotify })
    )

    await act(async () => {
      await result.current.handleCopyLink()
    })

    expect(mockLogError).toHaveBeenCalledOnce()
    const logged = mockLogError.mock.calls[0]?.[0]
    expect(logged).toBeInstanceOf(Error)
    expect(logged).not.toBeInstanceOf(TypeError)
    expect(logged instanceof Error ? logged.message : "").toBe("Clipboard API not available")
    expect(onNotify).toHaveBeenCalledWith("Copy failed")
  })

  it("reports unavailable clipboard error when navigator is undefined", async () => {
    const onNotify = vi.fn()
    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1", onNotify })
    )

    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      configurable: true,
      writable: true,
    })

    await act(async () => {
      await result.current.handleCopyLink()
    })

    expect(mockLogError).toHaveBeenCalledOnce()
    const logged = mockLogError.mock.calls[0]?.[0]
    expect(logged).toBeInstanceOf(Error)
    expect(logged).not.toBeInstanceOf(TypeError)
    expect(logged instanceof Error ? logged.message : "").toBe("Clipboard API not available")
    expect(onNotify).toHaveBeenCalledWith("Copy failed")
  })

  it("reports unavailable clipboard error cleanly when window is undefined in a transition", async () => {
    const onNotify = vi.fn()
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
      writable: true,
    })

    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1", onNotify })
    )

    await act(async () => {
      startTransition(() => {
        result.current.setShareDialogOpen(true)
        vi.stubGlobal("window", undefined)
        try {
          void result.current.handleCopyLink()
        } finally {
          vi.unstubAllGlobals()
        }
      })
    })

    expect(mockLogError).toHaveBeenCalledOnce()
    const logged = mockLogError.mock.calls[0]?.[0]
    expect(logged).toBeInstanceOf(Error)
    expect(logged).not.toBeInstanceOf(TypeError)
    expect(logged instanceof Error ? logged.message : "").toBe("Clipboard API not available")
    expect(onNotify).toHaveBeenCalledWith("Copy failed")
    expect(result.current.copyingLink).toBe(false)
  })

  it("logs clipboard write rejections through logError and notifies failure", async () => {
    const onNotify = vi.fn()
    const writeFailure = new Error("Clipboard permission denied")
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(writeFailure) },
      configurable: true,
      writable: true,
    })

    const { result } = renderHook(() =>
      useShare({ title: "Campus News", url: "https://example.test/news/1", onNotify })
    )

    await act(async () => {
      await result.current.handleCopyLink()
    })

    expect(mockLogError).toHaveBeenCalledWith(writeFailure)
    expect(onNotify).toHaveBeenCalledWith("Copy failed")
    expect(result.current.copiedLink).toBe(false)
    expect(result.current.copyingLink).toBe(false)
  })
})
