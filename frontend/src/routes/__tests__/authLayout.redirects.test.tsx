import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useAuthStore } from "@/stores/useAuthStore"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { testUser } from "@/tests/mocks/handlers"

const router = vi.hoisted(() => ({ href: "/settings?tab=2", navigate: vi.fn() }))

type ReactRouterModule = typeof import("@tanstack/react-router")

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<ReactRouterModule>()
  return {
    ...actual,
    Outlet: () => <div data-testid="outlet" />,
    useNavigate: () => router.navigate,
    useRouterState: ({ select }: { select: (state: { location: { href: string } }) => unknown }) =>
      select({ location: { href: router.href } }),
  }
})

vi.mock("@/components/ui/PageRouteSEO", () => ({ PageRouteSEO: () => null }))

import { Route } from "../_auth"

const AuthLayout = Route.options.component as () => React.ReactElement

const initialAuthState = { user: null, loading: true, pendingMfa: null, authOperation: false }

beforeEach(() => {
  router.href = "/settings?tab=2"
  router.navigate.mockReset()
  useAuthStore.setState(initialAuthState)
  useLogoutNoticeStore.getState().clear()
})

afterEach(() => {
  cleanup()
  useAuthStore.setState(initialAuthState)
  useLogoutNoticeStore.getState().clear()
})

describe("AuthLayout login redirect", () => {
  it("replaces the page with the login page, remembering where the visitor was", () => {
    useAuthStore.setState({ user: null, loading: false })

    render(<AuthLayout />)

    expect(router.navigate).toHaveBeenCalledTimes(1)
    expect(router.navigate).toHaveBeenCalledWith({
      to: "/login",
      search: { redirect: "/settings?tab=2" },
      replace: true,
    })
    expect(screen.queryByTestId("outlet")).not.toBeInTheDocument()
  })

  it("lets the email confirmation page send the visitor to sign-in itself", () => {
    router.href = "/settings/email-confirm#token=mailed"
    useAuthStore.setState({ user: null, loading: false })
    const { rerender } = render(<AuthLayout />)

    expect(screen.getByTestId("outlet")).toBeInTheDocument()

    // The page's own trip to sign-in is not overridden while it is pending.
    router.href = "/login?redirect=%2Fsettings%2Femail-confirm"
    rerender(<AuthLayout />)

    expect(router.navigate).not.toHaveBeenCalled()
  })

  it("starts the next sign-in afresh after a sign-out chosen by the visitor", () => {
    useLogoutNoticeStore.getState().markSignedOut()
    useAuthStore.setState({ user: null, loading: false })

    render(<AuthLayout />)

    expect(router.navigate).toHaveBeenCalledTimes(1)
    expect(router.navigate).toHaveBeenCalledWith({ to: "/login", replace: true })
  })

  it("redirects only once while the visitor stays signed out, even if the address changes", () => {
    useAuthStore.setState({ user: null, loading: false })
    const { rerender } = render(<AuthLayout />)

    router.href = "/settings?tab=3"
    rerender(<AuthLayout />)

    expect(router.navigate).toHaveBeenCalledTimes(1)
  })

  it("redirects again when a restored session ends a second time", () => {
    useAuthStore.setState({ user: null, loading: false })
    render(<AuthLayout />)
    expect(router.navigate).toHaveBeenCalledTimes(1)

    act(() => useAuthStore.setState({ user: testUser }))
    expect(screen.getByTestId("outlet")).toBeInTheDocument()
    expect(router.navigate).toHaveBeenCalledTimes(1)

    act(() => useAuthStore.setState({ user: null }))
    expect(router.navigate).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("outlet")).not.toBeInTheDocument()
  })
})
