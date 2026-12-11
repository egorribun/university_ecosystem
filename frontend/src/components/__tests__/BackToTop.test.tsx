import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import postcss, { type AtRule } from "postcss"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import BackToTop from "@/components/motion/BackToTop"
import i18n from "@/i18n/config"

const getLabel = () => i18n.t("common:buttons.backToTop")

const setScrollY = (value: number) => {
  Object.defineProperty(window, "scrollY", { value, configurable: true })
  Object.defineProperty(window, "pageYOffset", { value, configurable: true })
}

const scrollWindowTo = (value: number) => {
  setScrollY(value)
  fireEvent.scroll(window)
}

// The shell stays mounted and is only marked hidden (`inert`, which jsdom's
// role queries do not model), so the hidden state is asserted on the shell.
const getButton = () => screen.getByRole("button", { name: getLabel(), hidden: true })

const getShell = () => {
  const shell = getButton().parentElement
  if (!shell) throw new Error("BackToTop rendered its button without a shell")
  return shell
}

const expectHidden = () => {
  expect(getShell()).toHaveAttribute("data-state", "hidden")
  expect(getShell()).toHaveAttribute("inert")
}

const expectVisible = () => {
  expect(getShell()).toHaveAttribute("data-state", "visible")
  expect(getShell()).not.toHaveAttribute("inert")
}

const mockReducedMotion = (reduce: boolean) => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: reduce && query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList
  )
}

describe("BackToTop", () => {
  beforeEach(() => {
    setScrollY(0)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("keeps a hidden, inert shell mounted before the page is scrolled", () => {
    render(<BackToTop />)

    expectHidden()
  })

  it("reads the scroll position on mount", () => {
    setScrollY(800)
    render(<BackToTop />)

    expectVisible()
    expect(screen.getByRole("button", { name: getLabel() })).toBe(getButton())
  })

  it("uses a strict scroll threshold and does not show at exactly 420px", () => {
    render(<BackToTop />)

    scrollWindowTo(420)
    expectHidden()

    scrollWindowTo(421)
    expectVisible()
  })

  it("hides again, keeping the same button, when scrolled back to the top", () => {
    render(<BackToTop />)
    const button = getButton()

    scrollWindowTo(500)
    expectVisible()

    scrollWindowTo(0)
    expectHidden()
    expect(getButton()).toBe(button)
  })

  it("scrolls smoothly to the top when clicked", async () => {
    const user = userEvent.setup()
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {})
    render(<BackToTop />)
    scrollWindowTo(500)

    await user.click(screen.getByRole("button", { name: getLabel() }))

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "smooth" })
  })

  it("jumps to the top without a smooth scroll under reduced motion", async () => {
    mockReducedMotion(true)
    const user = userEvent.setup()
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {})
    render(<BackToTop />)
    scrollWindowTo(500)

    await user.click(screen.getByRole("button", { name: getLabel() }))

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "instant" })
  })

  it("falls back to the legacy scrollTo signature when the options form throws", () => {
    const scrollTo = vi
      .spyOn(window, "scrollTo")
      .mockImplementationOnce(() => {
        throw new Error("unsupported options")
      })
      .mockImplementation(() => {})
    render(<BackToTop />)
    scrollWindowTo(500)

    fireEvent.click(screen.getByRole("button", { name: getLabel() }))

    expect(scrollTo).toHaveBeenCalledTimes(2)
    expect(scrollTo).toHaveBeenNthCalledWith(2, 0, 0)
  })

  it("server-renders the hidden, inert shell until the client reads the scroll position", () => {
    const markup = renderToString(<BackToTop />)

    expect(markup).toContain('class="back-to-top-wrap"')
    expect(markup).toContain('data-state="hidden"')
    expect(markup).toMatch(/<div [^>]*\binert=""/)
  })

  it("registers and removes a passive scroll listener exactly once", () => {
    const addEventListener = vi.spyOn(window, "addEventListener")
    const removeEventListener = vi.spyOn(window, "removeEventListener")
    const { unmount } = render(<BackToTop />)

    const scrollRegistrations = addEventListener.mock.calls.filter(
      ([type]) => String(type) === "scroll"
    )
    expect(scrollRegistrations).toEqual([["scroll", expect.any(Function), { passive: true }]])

    unmount()
    expect(removeEventListener.mock.calls.filter(([type]) => String(type) === "scroll")).toEqual([
      ["scroll", scrollRegistrations[0]?.[1]],
    ])
  })

  it("leaves footer clearance to the layout instead of observing the footer", () => {
    const construct = vi.fn()
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor() {
          construct()
        }

        observe = vi.fn()
        disconnect = vi.fn()
      }
    )
    const footer = document.createElement("footer")
    footer.setAttribute("role", "contentinfo")
    document.body.appendChild(footer)

    render(<BackToTop />)
    scrollWindowTo(500)

    expect(construct).not.toHaveBeenCalled()
    footer.remove()
  })

  it("renders a flat 48px round control inside a zero-height shell", () => {
    render(<BackToTop />)

    expect(getShell().className).toBe("back-to-top-wrap")
    expect(getShell()).not.toHaveAttribute("style")
    const button = getButton()
    expect(button).toHaveAttribute("type", "button")
    expect(button).toHaveClass(
      "back-to-top",
      "absolute",
      "bottom-6",
      "right-6",
      "size-12",
      "rounded-full",
      "border",
      "border-border-subtle",
      "bg-surface-raised",
      "text-text-secondary",
      "shadow-xs",
      "hover:bg-surface-hover",
      "hover:text-text-primary",
      "focus-ring-premium"
    )
    expect(button).not.toHaveClass("fixed")
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
  })

  it("sticks above the phone bottom nav, fades in place and hides while a modal is open", () => {
    const authored = readFileSync(resolve(process.cwd(), "src/styles/tailwind.css"), "utf8")
    const sheet = postcss.parse(authored)
    const rules: Array<{ selector: string; media: string | null; decls: Record<string, string> }> =
      []
    sheet.walkRules((rule) => {
      if (!rule.selector.includes(".back-to-top")) return
      const decls: Record<string, string> = {}
      rule.walkDecls((declaration) => {
        decls[declaration.prop] = declaration.value
      })
      const media = rule.parent?.type === "atrule" ? (rule.parent as AtRule).params : null
      rules.push({ selector: rule.selector, media, decls })
    })

    expect(rules).toEqual([
      {
        selector: ".back-to-top-wrap",
        media: null,
        decls: { position: "sticky", bottom: "0", "z-index": "var(--z-sidebar)", height: "0" },
      },
      {
        selector: ".back-to-top-wrap",
        media: "(width < 48rem)",
        decls: { bottom: "calc(var(--bottom-nav-h) + var(--safe-area-bottom))" },
      },
      {
        selector: ".back-to-top",
        media: null,
        decls: {
          "transition-property":
            "opacity, transform, visibility, color, background-color, border-color",
          "transition-duration": "var(--motion-duration-fast)",
          "transition-timing-function": "var(--ease-premium)",
        },
      },
      {
        selector: '.back-to-top-wrap[data-state="hidden"] .back-to-top',
        media: null,
        decls: { visibility: "hidden", opacity: "0", transform: "translateY(0.5rem)" },
      },
      {
        selector: '.back-to-top-wrap[data-state="hidden"] .back-to-top',
        media: "(prefers-reduced-motion: reduce)",
        decls: { transform: "none" },
      },
      {
        selector: 'body:has([aria-modal="true"]) .back-to-top-wrap',
        media: null,
        decls: { visibility: "hidden" },
      },
    ])
  })
})
