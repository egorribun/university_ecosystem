import { useState } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import postcss from "postcss"
import { describe, expect, it, vi } from "vitest"

import { Button } from "@/components/ui/Button"
import compiledCss from "@/styles/tailwind.css?inline"
import { expectNoRouterNavigation } from "@/tests/helpers/expectNoRouterNavigation"

const stylesheet = postcss.parse(compiledCss)

function expectUtility(
  element: HTMLElement,
  className: string,
  property: string,
  value: string,
  pseudoClass = ""
) {
  expect(element).toHaveClass(className)
  const declarations: string[] = []
  stylesheet.walkRules((rule) => {
    if (rule.selector === `.${CSS.escape(className)}${pseudoClass}`) {
      rule.walkDecls(property, (declaration) => {
        declarations.push(declaration.value)
      })
    }
  })
  expect(declarations).toContain(value)
}

describe("Button semantic CSS", () => {
  it.each([
    ["text-label-xs", "font-size", "var(--text-label-xs)"],
    ["duration-fast", "transition-duration", "var(--motion-duration-fast)"],
    ["opacity-soft", "opacity", "var(--opacity-soft)"],
  ] as const)(
    "generates the named %s utility from its theme token",
    (className, property, value) => {
      const element = document.createElement("button")
      element.className = className
      expectUtility(element, className, property, value)
    }
  )

  // The stage-1 review read the dark primary label («Войти», dark slate on
  // sky) as regular weight. It is the same 500 as in light: one class, no
  // theme override, resolving to the medium token of the variable Onest face.
  it("sets the solid label at the 500 weight in both themes", () => {
    render(<Button variant="solid">Войти</Button>)
    const button = screen.getByRole("button", { name: "Войти" })
    expectUtility(button, "font-medium", "font-weight", "var(--font-weight-medium)")
    expect(button.className).not.toMatch(/(?:^|\s)(?:dark:)?font-(?:normal|light|semibold)\b/u)
    const mediumWeights: string[] = []
    stylesheet.walkDecls("--font-weight-medium", (declaration) => {
      mediumWeights.push(declaration.value)
    })
    expect(mediumWeights).toEqual(["500"])
  })

  it("preserves the primitive opacity value without emitting a self-referential theme alias", () => {
    const opacitySoftValues: string[] = []
    stylesheet.walkDecls("--opacity-soft", (declaration) => {
      opacitySoftValues.push(declaration.value)
    })

    expect(opacitySoftValues).toContain(".3")
    expect(opacitySoftValues).not.toContain("var(--opacity-soft)")
  })

  it.each([undefined, "solid"] as const)(
    "uses the solid brand hover token for variant %s",
    (variant) => {
      render(<Button variant={variant}>Continue</Button>)
      const button = screen.getByRole("button", { name: "Continue" })
      expect(button).toBeEnabled()
      expectUtility(
        button,
        "hover:bg-brand-solid-hover",
        "background-color",
        "var(--color-brand-solid-hover)",
        ":hover"
      )
      expect(button.className).not.toMatch(/hover:(?:opacity|scale|shadow|saturate)/)
    }
  )

  // A loading button is aria-disabled rather than disabled, so it keeps focus;
  // its aria-disabled utilities give it the same neutral fill.
  it.each([
    ["disabled", "disabled:", ":disabled"],
    ["loading", "aria-disabled:", '[aria-disabled="true"]'],
  ] as const)(
    "exposes the neutral solid background while %s and restores the enabled brand fill",
    (state, prefix, selector) => {
      const { rerender } = render(<Button {...{ [state]: true }}>Save changes</Button>)
      const button = screen.getByRole("button", { name: "Save changes" })
      expect(button.matches(selector)).toBe(true)
      expectUtility(
        button,
        `${prefix}bg-(--bg-disabled)`,
        "background-color",
        "var(--bg-disabled)",
        selector
      )
      expectUtility(
        button,
        `${prefix}text-(--text-disabled)`,
        "color",
        "var(--text-disabled)",
        selector
      )

      rerender(<Button>Save changes</Button>)
      expect(button).toBeEnabled()
      expect(button.matches(selector)).toBe(false)
      expectUtility(button, "bg-brand-solid", "background-color", "var(--color-brand-solid)")
    }
  )

  it("gives a loading outline button the disabled outline treatment", () => {
    render(
      <Button variant="outline" loading>
        Save changes
      </Button>
    )
    const button = screen.getByRole("button", { name: "Save changes" })
    const selector = '[aria-disabled="true"]'
    expect(button.matches(selector)).toBe(true)
    expectUtility(
      button,
      "aria-disabled:border-(--border-subtle)",
      "border-color",
      "var(--border-subtle)",
      selector
    )
    expectUtility(
      button,
      "aria-disabled:text-(--text-tertiary)",
      "color",
      "var(--text-tertiary)",
      selector
    )
  })

  // Without the old shared opacity, a ghost button needs its own disabled look.
  it.each([
    ["disabled", "disabled:", ":disabled"],
    ["loading", "aria-disabled:", '[aria-disabled="true"]'],
  ] as const)(
    "dims a ghost button's label while %s, as an outline button does",
    (state, prefix, selector) => {
      const { rerender } = render(
        <Button variant="ghost" {...{ [state]: true }}>
          Dismiss
        </Button>
      )
      const button = screen.getByRole("button", { name: "Dismiss" })
      expect(button.matches(selector)).toBe(true)
      expectUtility(
        button,
        `${prefix}text-(--text-tertiary)`,
        "color",
        "var(--text-tertiary)",
        selector
      )

      rerender(<Button variant="ghost">Dismiss</Button>)
      expect(button.matches(selector)).toBe(false)
    }
  )

  it.each([undefined, "solid"] as const)(
    "renders the flat brand fill without a gradient for variant %s",
    (variant) => {
      render(<Button variant={variant}>Continue</Button>)
      const button = screen.getByRole("button", { name: "Continue" })
      expectUtility(button, "bg-brand-solid", "background-color", "var(--color-brand-solid)")
      expect(button.className).not.toMatch(/gradient|bg-\(image:/)
      expectUtility(button, "text-on-brand", "color", "var(--color-on-brand)")
    }
  )

  it.each([
    ["sm", "--fs-sm"],
    ["md", "--fs-base"],
    ["lg", "--fs-lg"],
  ] as const)("keeps the solid text color when applying %s font sizing", (size, fontToken) => {
    render(<Button size={size}>Save changes</Button>)
    const button = screen.getByRole("button", { name: "Save changes" })
    expectUtility(button, `text-(length:${fontToken})`, "font-size", `var(${fontToken})`)
    expectUtility(button, "text-on-brand", "color", "var(--color-on-brand)")
  })

  it.each([
    ["disabled", true],
    ["loading", false],
  ] as const)(
    "avoids stacking opacity fading on top of disabled color tokens while %s",
    (state, nativelyDisabled) => {
      const { rerender } = render(<Button {...{ [state]: true }}>Save changes</Button>)
      const button = screen.getByRole("button", { name: "Save changes" })
      expect(button).not.toHaveClass("opacity-(--opacity-strong)")
      expect(button.matches(":disabled")).toBe(nativelyDisabled)
      expect(button).toHaveAttribute("aria-disabled", "true")

      rerender(<Button>Save changes</Button>)
      expect(button).not.toHaveClass("opacity-(--opacity-strong)")
      expect(button).toBeEnabled()
    }
  )
})

describe("Button link activation", () => {
  it.each(["disabled", "loading"] as const)(
    "cancels native keyboard navigation while %s and allows it after enabling",
    async (state) => {
      const user = userEvent.setup()
      const originalUrl = window.location.href
      const originalState = window.history.state
      const onClick = vi.fn()
      const activations: MouseEvent[] = []
      const observeClick = (event: MouseEvent) => {
        activations.push(event)
      }
      const { rerender, unmount } = render(
        <Button as="a" href="#button-native-action" {...{ [state]: true }} onClick={onClick}>
          View details
        </Button>
      )
      document.addEventListener("click", observeClick)
      try {
        const link = screen.getByRole("link", { name: "View details" })
        expect(link).toHaveAttribute("aria-disabled", "true")
        expect(link).not.toHaveAttribute("disabled")
        await user.tab()
        expect(link).toHaveFocus()
        await user.keyboard("{Enter}")
        expect(onClick).not.toHaveBeenCalled()
        expect(activations).toHaveLength(1)
        // Drain an unexpected native navigation before failing, so even a red
        // regression run cannot leak a pending location change into another test.
        if (!activations[0]?.defaultPrevented) {
          await waitFor(() => expect(window.location.hash).toBe("#button-native-action"))
        }
        expect(activations[0]?.defaultPrevented).toBe(true)
        expect(window.location.href).toBe(originalUrl)

        rerender(
          <Button as="a" href="#button-native-action" onClick={onClick}>
            View details
          </Button>
        )
        expect(link).not.toHaveAttribute("aria-disabled")
        expect(link).not.toHaveClass("pointer-events-none")
        expect(link).toHaveFocus()
        await user.keyboard("{Enter}")
        await waitFor(() => expect(window.location.hash).toBe("#button-native-action"))
        expect(onClick).toHaveBeenCalledOnce()
        expect(activations).toHaveLength(2)
        expect(activations[1]?.defaultPrevented).toBe(false)
      } finally {
        try {
          document.removeEventListener("click", observeClick)
          unmount()
        } finally {
          window.history.replaceState(originalState, "", originalUrl)
        }
      }
    }
  )

  it.each(["disabled", "loading"] as const)(
    "prevents router navigation while %s and preserves enabled Link behavior",
    async (state) => {
      const onClick = vi.fn()
      function NavigationFixture() {
        const [blocked, setBlocked] = useState(true)
        return (
          <>
            <Button as={Link} to="/news" {...{ [state]: blocked }} onClick={onClick}>
              View news
            </Button>
            <button onClick={() => setBlocked(false)}>Enable link</button>
            <Outlet />
          </>
        )
      }
      const root = createRootRoute({ component: NavigationFixture })
      const home = createRoute({
        getParentRoute: () => root,
        path: "/",
        component: () => <p>Home</p>,
      })
      const destination = createRoute({
        getParentRoute: () => root,
        path: "/news",
        component: () => <p>News destination</p>,
      })
      const router = createRouter({
        routeTree: root.addChildren([home, destination]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      })
      await router.load()
      const { unmount } = render(<RouterProvider router={router as never} />)
      try {
        const link = screen.getByRole("link", { name: "View news" })
        await expectNoRouterNavigation(router, () => fireEvent.click(link))
        expect(onClick).not.toHaveBeenCalled()
        expect(screen.getByText("Home")).toBeInTheDocument()

        fireEvent.click(screen.getByRole("button", { name: "Enable link" }))
        fireEvent.click(link)
        expect(await screen.findByText("News destination")).toBeInTheDocument()
        expect(router.state.location.pathname).toBe("/news")
        expect(onClick).toHaveBeenCalledOnce()
      } finally {
        unmount()
      }
    }
  )
})
