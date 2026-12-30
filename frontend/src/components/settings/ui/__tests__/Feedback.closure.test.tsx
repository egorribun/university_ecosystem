import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/components/media/SmartImage", () => ({
  default: ({
    srcRaw,
    responsiveWidths: _responsiveWidths,
    sizes: _sizes,
    ...props
  }: {
    srcRaw: string
    responsiveWidths?: number[]
    sizes?: string
  } & React.ImgHTMLAttributes<HTMLImageElement>) => (
    <img src={srcRaw} alt={props.alt ?? ""} {...props} />
  ),
}))

import {
  Alert,
  Avatar,
  Chip,
  CircularProgress,
  Snackbar,
  StatusMessage,
  type AlertSeverity,
} from "../Feedback"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const politeRegion = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[aria-live="polite"][aria-atomic="true"].sr-only')

describe("Feedback primitives", () => {
  it("renders every alert severity and optional close action", () => {
    const onClose = vi.fn()

    for (const [severity, role] of [
      ["info", "status"],
      ["error", "alert"],
      ["warning", "status"],
      ["success", "status"],
    ] as const) {
      const { unmount } = render(
        <Alert severity={severity} onClose={onClose}>
          {severity} message
        </Alert>
      )
      expect(screen.getByRole(role)).toHaveTextContent(`${severity} message`)
      fireEvent.click(screen.getByRole("button"))
      unmount()
    }

    render(<Alert>without close</Alert>)
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(4)
  })

  // Each tone draws a text and fill pair the token contrast suite holds at
  // 4.5:1 in both themes. The primary chip's accent text on a 10% accent wash
  // measured 4.39:1 at its 12px size, and the success alert and chip drew their
  // text in the pale fill colour.
  it.each([
    ["info", "brand-subtle-text", "brand-subtle"],
    ["error", "error-text", "error-bg"],
    ["warning", "warning-text", "warning-bg"],
    ["success", "success-text", "success-bg"],
  ] as const)("draws the %s alert in its status text and fill pair", (severity, text, fill) => {
    render(<Alert severity={severity}>{severity} message</Alert>)
    const alert = screen.getByText(`${severity} message`).parentElement!
    expect(alert).toHaveClass(`text-${text}`, `bg-${fill}`)
    expectBaseUtility(alert, "color", `var(--color-${text})`)
    expectBaseUtility(alert, "background-color", `var(--color-${fill})`)
  })

  it.each([
    ["default", "text-secondary", "surface-hover"],
    ["success", "success-text", "success-bg"],
    ["primary", "brand-subtle-text", "brand-subtle"],
  ] as const)("draws the %s chip in its status text and fill pair", (color, text, fill) => {
    render(<Chip label="Current session" color={color} />)
    const chip = screen.getByText("Current session")
    expect(chip).toHaveClass("text-xs", `text-${text}`, `bg-${fill}`)
    expectBaseUtility(chip, "color", `var(--color-${text})`)
    expectBaseUtility(chip, "background-color", `var(--color-${fill})`)
  })

  it("interrupts only for an error and stays its own live region outside a snackbar", () => {
    const { rerender } = render(<Alert severity="error">Failed</Alert>)
    // An inserted alert is announced, and an error must interrupt.
    expect(screen.getByRole("alert")).toHaveTextContent("Failed")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    for (const severity of ["info", "warning", "success"] as const) {
      rerender(<Alert severity={severity}>Done</Alert>)
      // A success, info or warning message is a polite status, never an alert.
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByRole("status")).toHaveTextContent("Done")
      expect(screen.getByRole("status")).not.toHaveAttribute("aria-live")
    }
  })

  it("announces an inline status from a region mounted before it", () => {
    const { container, rerender } = render(<StatusMessage message={null} severity="success" />)
    const region = politeRegion(container)
    // The region exists, empty, before any message: a live region inserted
    // already holding its text can be skipped.
    expect(region).toBeInTheDocument()
    expect(region).toBeEmptyDOMElement()
    expect(region).not.toHaveAttribute("role")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    rerender(<StatusMessage message="Story published" severity="success" className="mt-4" />)
    expect(politeRegion(container)).toBe(region)
    expect(region).toHaveTextContent("Story published")
    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("Story published")
    expect(status).toHaveClass("mt-4")
    // The region speaks the message, so the visible status is not live and the
    // message is heard once.
    expect(status).toHaveAttribute("aria-live", "off")
    expect(container.querySelectorAll('[aria-live]:not([aria-live="off"])')).toHaveLength(1)

    rerender(<StatusMessage message="" severity="success" />)
    expect(region).toBeEmptyDOMElement()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    // The same message shown again fills the emptied region again.
    rerender(<StatusMessage message="Story published" severity="success" />)
    expect(politeRegion(container)).toBe(region)
    expect(region).toHaveTextContent("Story published")
  })

  it("names the alert close action and keeps it at the 44px target size", () => {
    render(<Alert onClose={vi.fn()}>saved</Alert>)
    const close = screen.getByRole("button", { name: /close/i })
    expect(close).toHaveAttribute("type", "button")
    expectBaseUtility(close, "width", "calc(var(--spacing) * 11)")
    expectBaseUtility(close, "height", "calc(var(--spacing) * 11)")
    // The target overlaps the alert padding so a one-line alert keeps its height.
    expectBaseUtility(close, "margin-block", "calc(var(--spacing-3) * -1)")
  })

  it("renders chips, avatars, and circular progress with forwarded props", () => {
    const { container } = render(
      <>
        <Chip label="Default" />
        <Chip label="Success" color="success" data-testid="success-chip" />
        <Chip label="Primary" color="primary" className="extra" />
        <Avatar
          src="/avatar.png"
          alt="Profile avatar"
          imgProps={{ loading: "lazy", decoding: "async" }}
        />
        <CircularProgress size={32} />
        <CircularProgress size={18} color="inherit" />
      </>
    )

    expect(screen.getByText("Default")).toBeInTheDocument()
    expect(screen.getByTestId("success-chip")).toHaveTextContent("Success")
    expect(screen.getByText("Primary")).toHaveClass("extra")
    expect(screen.getByRole("img", { name: "Profile avatar" })).toHaveAttribute(
      "src",
      "/avatar.png"
    )
    expect(screen.getByRole("img", { name: "Profile avatar" })).toHaveAttribute("loading", "lazy")
    const spinners = container.querySelectorAll("svg")
    expect(spinners).toHaveLength(2)
    expect(spinners[0]).toHaveAttribute("width", "32")
    expect(spinners[0]).toHaveClass("text-brand")
    expect(spinners[1]).toHaveAttribute("width", "18")
    expect(spinners[1]).toHaveClass("text-current")
    expect(spinners[1]).not.toHaveClass("text-brand")
  })

  describe("Snackbar", () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it("renders only an empty live region while closed and positions an open snackbar", () => {
      const { container, rerender } = render(
        <Snackbar open={false} message="Hidden" onClose={vi.fn()}>
          Hidden
        </Snackbar>
      )
      expect(container.children).toHaveLength(1)
      expect(politeRegion(container)).toBeEmptyDOMElement()
      expect(screen.queryByText("Hidden")).not.toBeInTheDocument()

      rerender(
        <Snackbar
          open
          message="Bottom"
          onClose={vi.fn()}
          anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
          className="toast"
        >
          Bottom
        </Snackbar>
      )
      // Edge anchors clear the chrome: <main> is a stacking context, so a toast under
      // the bottom navigation or the navbar would be painted beneath them.
      expect(screen.getByText("Bottom", { ignore: ".sr-only" })).toHaveClass(
        "bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)]",
        "md:bottom-8",
        "inset-x-4",
        "flex",
        "justify-center",
        "toast"
      )
      expect(screen.getByText("Bottom", { ignore: ".sr-only" })).not.toHaveClass(
        "left-1/2",
        "-translate-x-1/2"
      )

      rerender(
        <Snackbar
          open
          message="Top"
          onClose={vi.fn()}
          anchorOrigin={{ vertical: "top", horizontal: "right" }}
        >
          Top
        </Snackbar>
      )
      expect(screen.getByText("Top", { ignore: ".sr-only" })).toHaveClass(
        "top-[calc(var(--navbar-height)+1rem)]",
        "right-4",
        "sm:right-8",
        "max-w-[calc(100vw-2rem)]"
      )

      rerender(
        <Snackbar open message="Default" onClose={vi.fn()}>
          Default
        </Snackbar>
      )
      expect(screen.getByText("Default", { ignore: ".sr-only" })).toHaveClass(
        "top-1/2",
        "left-4",
        "sm:left-8",
        "max-w-[calc(100vw-2rem)]"
      )
    })

    it("auto-closes after the configured duration and cleans up on rerender", () => {
      const onClose = vi.fn()
      const { rerender } = render(
        <Snackbar open message="Timed" onClose={onClose} autoHideDuration={1000}>
          Timed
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

      const secondClose = vi.fn()
      rerender(
        <Snackbar open message="Replaced" onClose={secondClose} autoHideDuration={1000}>
          Replaced
        </Snackbar>
      )
      rerender(
        <Snackbar open={false} message="Hidden" onClose={secondClose} autoHideDuration={1000}>
          Hidden
        </Snackbar>
      )
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(secondClose).not.toHaveBeenCalled()
    })

    const toast = (open: boolean, message: string, severity: AlertSeverity) => (
      <Snackbar open={open} message={message} severity={severity} onClose={vi.fn()}>
        <Alert severity={severity} onClose={vi.fn()}>
          {message}
        </Alert>
      </Snackbar>
    )

    it.each(["success", "info", "warning"] as const)(
      "announces a %s message once from a region mounted before it",
      (severity) => {
        const { container, rerender } = render(toast(false, "", severity))
        const region = politeRegion(container)
        // The region exists, empty, before any message: some screen readers skip
        // a live region that is inserted already holding its text.
        expect(region).toBeInTheDocument()
        expect(region).toBeEmptyDOMElement()
        expect(region).not.toHaveAttribute("role")

        rerender(toast(true, "Saved", severity))
        expect(politeRegion(container)).toBe(region)
        // The region holds the text alone, without the close button's name.
        expect(region?.textContent).toBe("Saved")
        const status = screen.getByRole("status")
        expect(status).toHaveTextContent("Saved")
        expect(screen.queryByRole("alert")).not.toBeInTheDocument()
        // The toast is not live itself, so the message is announced once.
        expect(status).toHaveAttribute("aria-live", "off")
        expect(container.querySelectorAll('[aria-live]:not([aria-live="off"])')).toHaveLength(1)

        // Closing empties the region, so the same message shown again is
        // announced again.
        rerender(toast(false, "Saved", severity))
        expect(region).toBeEmptyDOMElement()
        expect(screen.queryByRole("status")).not.toBeInTheDocument()
        rerender(toast(true, "Saved", severity))
        expect(politeRegion(container)).toBe(region)
        expect(region?.textContent).toBe("Saved")
      }
    )

    it("leaves an error to its own alert, which announces itself when inserted", () => {
      const { container, rerender } = render(toast(false, "", "error"))
      const region = politeRegion(container)

      rerender(toast(true, "Failed", "error"))
      const alert = screen.getByRole("alert")
      expect(alert).toHaveTextContent("Failed")
      expect(alert).not.toHaveAttribute("aria-live")
      // The polite region stays empty, so the error is not announced twice.
      expect(region).toBeEmptyDOMElement()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
    })

    it("mounts a new toast when the severity changes while open", () => {
      const { container, rerender } = render(toast(true, "Saved", "success"))
      const status = screen.getByRole("status")

      rerender(toast(true, "Failed", "error"))
      // An alert inserted in place of the status is announced; a role changed
      // in place may not be.
      const alert = screen.getByRole("alert")
      expect(alert).not.toBe(status)
      expect(status).not.toBeInTheDocument()
      expect(politeRegion(container)).toBeEmptyDOMElement()

      rerender(toast(true, "Saved again", "success"))
      expect(screen.getByRole("status")).not.toBe(alert)
      expect(politeRegion(container)?.textContent).toBe("Saved again")
    })

    it("portals an open toast to document.body while keeping the live region inline", () => {
      const { container } = render(
        <div className="vt-page-content" data-testid="stacking-ancestor">
          <Snackbar
            open
            message="Saved"
            onClose={vi.fn()}
            anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
          >
            <Alert severity="success">Saved</Alert>
          </Snackbar>
        </div>
      )

      const ancestor = screen.getByTestId("stacking-ancestor")
      const region = politeRegion(container)
      const status = screen.getByRole("status")
      const toastWrapper = status.parentElement

      expect(region).toBeInTheDocument()
      expect(ancestor).toContainElement(region)
      expect(toastWrapper).not.toBeNull()
      expect(toastWrapper?.parentElement).toBe(document.body)
      expect(ancestor).not.toContainElement(toastWrapper)
    })

    it("centers bottom-center toasts with inset-x-4 flex justify-center without left-1/2 translation", () => {
      render(
        <Snackbar
          open
          message="Centered"
          onClose={vi.fn()}
          anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
        >
          Centered
        </Snackbar>
      )

      const toastWrapper = screen.getByText("Centered", { ignore: ".sr-only" })
      expect(toastWrapper).toHaveClass("inset-x-4", "flex", "justify-center")
      expect(toastWrapper).not.toHaveClass("left-1/2", "-translate-x-1/2")
    })

    it.each(["right", "left"] as const)(
      "bounds bottom-%s toast width to the viewport",
      (horizontal) => {
        render(
          <Snackbar
            open
            message={`Bottom ${horizontal}`}
            onClose={vi.fn()}
            anchorOrigin={{ vertical: "bottom", horizontal }}
          >
            {`Bottom ${horizontal}`}
          </Snackbar>
        )

        const toastWrapper = screen.getByText(`Bottom ${horizontal}`, { ignore: ".sr-only" })
        expect(toastWrapper).toHaveClass("max-w-[calc(100vw-2rem)]")
      }
    )
  })
})
