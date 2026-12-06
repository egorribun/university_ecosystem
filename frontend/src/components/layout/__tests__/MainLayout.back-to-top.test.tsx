import { act, cleanup, render, screen } from "@testing-library/react"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MainLayout } from "../MainLayout"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@/components/navbar", () => ({
  default: () => <nav data-testid="navbar" />,
}))
vi.mock("@/components/layout/Footer", () => ({
  default: () => <footer role="contentinfo" />,
}))
vi.mock("@/components/layout/MobileBottomNav", () => ({
  default: () => <nav data-testid="mobile-bottom-nav" />,
}))

function RouteLayout() {
  return (
    <MainLayout>
      <Outlet />
    </MainLayout>
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("MainLayout BackToTop route lifecycle", () => {
  it("keeps one control between main and the footer across routes without observing the footer", async () => {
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
    vi.stubGlobal("scrollY", 500)

    const root = createRootRoute({ component: RouteLayout })
    const routes = ["/messenger", "/dashboard", "/schedule", "/news"].map((path) =>
      createRoute({
        getParentRoute: () => root,
        path,
        component: () => <p>{path}</p>,
      })
    )
    const router = createRouter({
      routeTree: root.addChildren(routes),
      history: createMemoryHistory({ initialEntries: ["/messenger"] }),
    })
    await router.load()

    render(<RouterProvider<typeof router> router={router} />)

    const button = screen.getByRole("button", { name: "common:buttons.backToTop" })
    const shell = button.parentElement
    expect(shell).toHaveClass("back-to-top-wrap")
    expect(shell).toHaveAttribute("data-state", "visible")
    const expectShellPlacement = () => {
      expect(screen.getByRole("button", { name: "common:buttons.backToTop" })).toBe(button)
      expect(screen.getByRole("main").nextElementSibling).toBe(shell)
      expect(shell?.nextElementSibling).toBe(
        screen.queryByRole("contentinfo") ?? screen.getByTestId("mobile-bottom-nav")
      )
      expect(shell).toHaveAttribute("data-state", "visible")
    }

    // The messenger hides the footer: the bottom nav follows the shell.
    expect(screen.queryByRole("contentinfo")).not.toBeInTheDocument()
    expectShellPlacement()

    for (const [to, hasFooter] of [
      ["/dashboard", true],
      ["/schedule", false],
      ["/news", true],
    ] as const) {
      await act(async () => {
        await router.navigate({ to })
      })
      expect(screen.getByText(to)).toBeInTheDocument()
      expect(screen.queryByRole("contentinfo") !== null).toBe(hasFooter)
      expectShellPlacement()
    }

    expect(construct).not.toHaveBeenCalled()
  })
})
