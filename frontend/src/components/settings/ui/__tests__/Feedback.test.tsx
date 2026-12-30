import { act, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { Alert, Avatar, Snackbar } from "@/components/settings/ui/Feedback"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Feedback primitives behavioral contracts", () => {
  it("loads the common namespace lazily to name the alert close button", () => {
    const i18n = createLazyI18n({ common: enCommon })
    const onClose = vi.fn()

    render(
      <I18nextProvider i18n={i18n}>
        <Alert severity="info" onClose={onClose}>
          Settings saved
        </Alert>
      </I18nextProvider>
    )

    const closeButton = screen.getByRole("button", { name: "Close" })
    fireEvent.click(closeButton)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("generates responsive proxy image candidates and sizes for Avatar", () => {
    render(<Avatar src="/media/avatars/student.jpg" alt="Student avatar" />)

    const image = screen.getByRole("img", { name: "Student avatar" })
    const srcSet = image.getAttribute("srcset") ?? ""
    const candidates = srcSet
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
    expect(candidates.length).toBeGreaterThan(1)
    for (const candidate of candidates) {
      expect(candidate).toMatch(/^\/api\/v1\/img\/media\/avatars\/student\.jpg\?w=\d+ \d+w$/u)
    }
    expect(image.getAttribute("sizes")).toBeTruthy()
  })

  it("falls back to the avatar placeholder when the image fails to load", () => {
    render(<Avatar src="/media/avatars/missing.jpg" alt="Missing avatar" />)

    const image = screen.getByRole("img", { name: "Missing avatar" })
    fireEvent.error(image)

    expect(image).toHaveAttribute(
      "src",
      new URL(AVATAR_PLACEHOLDER_URL, window.location.origin).href
    )
    expect(image).not.toHaveAttribute("srcset")
  })

  describe("Snackbar auto-hide timer reactivity", () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it("starts the auto-hide timer when an initially closed snackbar opens later", () => {
      const onClose = vi.fn()
      const { rerender } = render(
        <Snackbar open={false} message="Saved" onClose={onClose} autoHideDuration={1000}>
          Saved
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(onClose).not.toHaveBeenCalled()

      rerender(
        <Snackbar open message="Saved" onClose={onClose} autoHideDuration={1000}>
          Saved
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(999)
      })
      expect(onClose).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(onClose).toHaveBeenCalledOnce()
    })

    it("cancels the active timer when closed early and adopts updated duration and callback", () => {
      const firstClose = vi.fn()
      const secondClose = vi.fn()

      const { rerender } = render(
        <Snackbar open message="Pending" onClose={firstClose} autoHideDuration={2000}>
          Pending
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(400)
      })

      rerender(
        <Snackbar open message="Updated" onClose={secondClose} autoHideDuration={500}>
          Updated
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(499)
      })
      expect(firstClose).not.toHaveBeenCalled()
      expect(secondClose).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(firstClose).not.toHaveBeenCalled()
      expect(secondClose).toHaveBeenCalledOnce()

      const thirdClose = vi.fn()
      rerender(
        <Snackbar open message="Closing soon" onClose={thirdClose} autoHideDuration={1000}>
          Closing soon
        </Snackbar>
      )
      act(() => {
        vi.advanceTimersByTime(500)
      })
      rerender(
        <Snackbar open={false} message="Closing soon" onClose={thirdClose} autoHideDuration={1000}>
          Closing soon
        </Snackbar>
      )
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(thirdClose).not.toHaveBeenCalled()
    })

    it("restarts the auto-hide timer when message and severity change while open", () => {
      const onClose = vi.fn()
      const { rerender } = render(
        <Snackbar open message="First" severity="success" onClose={onClose} autoHideDuration={1000}>
          First
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(800)
      })

      rerender(
        <Snackbar open message="Second" severity="error" onClose={onClose} autoHideDuration={1000}>
          Second
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(999)
      })
      expect(onClose).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(onClose).toHaveBeenCalledOnce()
    })

    it("keeps a persistent snackbar open without autoHideDuration and announces default info severity politely", () => {
      const onClose = vi.fn()
      render(
        <Snackbar open message="Persistent update" onClose={onClose}>
          Persistent update
        </Snackbar>
      )

      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      const politeRegion = document.querySelector('[aria-live="polite"]')
      expect(politeRegion).toHaveTextContent("Persistent update")
    })
  })
})
