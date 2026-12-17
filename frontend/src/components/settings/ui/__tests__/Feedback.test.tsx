import { act, fireEvent, render, screen } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import compiledCss from "@/styles/tailwind.css?inline"
import enCommon from "@/i18n/locales/en/common.json"
import { Alert, Avatar, Skeleton, Snackbar } from "@/components/settings/ui/Feedback"

function createLazyI18n() {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      if (language === "en" && namespace === "common") {
        callback(null, enCommon as Record<string, unknown>)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Feedback primitives behavioral contracts", () => {
  it("loads the common namespace lazily to name the alert close button", () => {
    const i18n = createLazyI18n()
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
    expect(image).toHaveAttribute(
      "srcset",
      [
        "/api/v1/img/media/avatars/student.jpg?w=64 64w",
        "/api/v1/img/media/avatars/student.jpg?w=96 96w",
        "/api/v1/img/media/avatars/student.jpg?w=128 128w",
        "/api/v1/img/media/avatars/student.jpg?w=196 196w",
      ].join(", ")
    )
    expect(image).toHaveAttribute("sizes", "(max-width: 40rem) 6rem, 9rem")
  })

  it("applies distinct computed corner radii for circular, rounded, and rectangular skeletons", () => {
    const style = document.createElement("style")
    style.textContent = compiledCss
    document.head.append(style)

    try {
      const { container } = render(
        <>
          <Skeleton variant="circular" width={40} height={40} />
          <Skeleton variant="rounded" width={120} height={24} />
          <Skeleton variant="rectangular" width={120} height={24} />
          <Skeleton variant="text" width={120} height={16} />
        </>
      )

      const placeholders = Array.from(container.querySelectorAll<HTMLElement>('[aria-busy="true"]'))
      expect(placeholders).toHaveLength(4)

      const circularRadius = getComputedStyle(placeholders[0]!).borderRadius
      const roundedRadius = getComputedStyle(placeholders[1]!).borderRadius
      const rectangularRadius = getComputedStyle(placeholders[2]!).borderRadius
      const textRadius = getComputedStyle(placeholders[3]!).borderRadius

      expect(rectangularRadius).toMatch(/^0(?:px)?$/u)
      expect(textRadius).toBe(rectangularRadius)
      expect(circularRadius).not.toBe("")
      expect(roundedRadius).not.toBe("")
      expect(circularRadius).not.toBe(rectangularRadius)
      expect(roundedRadius).not.toBe(rectangularRadius)
      expect(circularRadius).not.toBe(roundedRadius)
    } finally {
      style.remove()
    }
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
  })
})
