import { useEffect } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useAuthStore } from "@/stores/useAuthStore"

const probe = vi.hoisted(() => ({ mounts: 0, unmounts: 0, navigate: vi.fn() }))

type ReactRouterModule = typeof import("@tanstack/react-router")

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<ReactRouterModule>()
  return {
    ...actual,
    // Records whether the outlet was ever mounted, not just whether it is on screen at the end.
    Outlet: () => {
      useEffect(() => {
        probe.mounts += 1
        return () => {
          probe.unmounts += 1
        }
      }, [])
      return <div data-testid="outlet" />
    },
    useNavigate: () => probe.navigate,
  }
})

import { Route } from "../_admin"

const AdminLayout = Route.options.component as () => React.ReactElement

const initialAuthState = { user: null, loading: true, pendingMfa: null, authOperation: false }

beforeEach(() => {
  probe.mounts = 0
  probe.unmounts = 0
  probe.navigate.mockReset()
  useAuthStore.setState(initialAuthState)
})

afterEach(() => {
  cleanup()
  useAuthStore.setState(initialAuthState)
})

describe("AdminLayout mount sequence", () => {
  it("keeps the outlet for an administrator", () => {
    act(() => useAuthStore.setState({ user: { role: "admin" } as never, loading: false }))

    render(<AdminLayout />)

    expect(screen.getByTestId("outlet")).toBeInTheDocument()
    expect(probe.mounts).toBe(1)
    expect(probe.unmounts).toBe(0)
    expect(probe.navigate).not.toHaveBeenCalled()
  })

  it("renders the outlet first, as the server did, and then withdraws it from a non-admin", async () => {
    act(() => useAuthStore.setState({ user: { role: "student" } as never, loading: false }))

    render(<AdminLayout />)

    await waitFor(() =>
      expect(probe.navigate).toHaveBeenCalledWith({ to: "/dashboard", replace: true })
    )
    expect(screen.queryByTestId("outlet")).not.toBeInTheDocument()
    // The first client render matches the server markup (the outlet), so hydration agrees.
    expect(probe.mounts).toBe(1)
    expect(probe.unmounts).toBe(1)
  })

  it("keeps the outlet while the session is still loading", () => {
    render(<AdminLayout />)

    expect(screen.getByTestId("outlet")).toBeInTheDocument()
    expect(probe.unmounts).toBe(0)
    expect(probe.navigate).not.toHaveBeenCalled()
  })
})
