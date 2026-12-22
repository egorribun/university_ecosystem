import { randomUUID } from "node:crypto"
import { cleanup, render, screen } from "@testing-library/react"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { afterEach, describe, expect, it, vi } from "vitest"

import i18n from "../../i18n/config"
import ResetPassword from "../ResetPassword"

const tAuth = (key: string) => i18n.t(`auth:${key}`)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("ResetPassword path token", () => {
  it("does not take a token from a path with extra segments after it", async () => {
    const rootRoute = createRootRoute({ component: Outlet, notFoundComponent: ResetPassword })
    const pageRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/reset-password",
      component: Outlet,
    })
    const tokenRoute = createRoute({
      getParentRoute: () => pageRoute,
      path: "$token",
      component: ResetPassword,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([pageRoute.addChildren([tokenRoute])]),
      history: createMemoryHistory({
        initialEntries: [`/reset-password/${randomUUID()}/unexpected-segment`],
      }),
    })
    await router.load()
    const navigate = vi.spyOn(router, "navigate")

    render(<RouterProvider router={router} />)

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalled()
  })
})
