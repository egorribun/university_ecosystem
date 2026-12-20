import { render } from "@testing-library/react"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router"
import { useLayoutEffect } from "react"
import { describe, expect, it } from "vitest"
import { useRouteType } from "../useRouteType"

type RouteTypeResult = ReturnType<typeof useRouteType>

function RouteTypeProbe({ onValue }: { onValue: (value: RouteTypeResult) => void }) {
  const routeType = useRouteType()
  useLayoutEffect(() => {
    onValue(routeType)
  }, [onValue, routeType])
  return null
}

async function readRouteTypeAt(pathname: string): Promise<RouteTypeResult> {
  let captured: RouteTypeResult | undefined
  const onValue = (value: RouteTypeResult) => {
    captured = value
  }
  const rootRoute = createRootRoute({
    component: () => <RouteTypeProbe onValue={onValue} />,
  })
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => null,
  })
  const catchAllRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$",
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, catchAllRoute]),
    history: createMemoryHistory({ initialEntries: [pathname] }),
  })
  await router.load()
  const rendered = render(<RouterProvider router={router} />)
  try {
    if (!captured) {
      throw new Error(`RouteTypeProbe did not capture state for ${pathname}`)
    }
    return captured
  } finally {
    rendered.unmount()
  }
}

describe("useRouteType behavioral route classification", () => {
  it.each(["/login/callback", "/register/verify", "/forgot-password/sent", "/reset-password/tok"])(
    "matches nested auth/compact route %s by prefix with loading false",
    async (pathname) => {
      await expect(readRouteTypeAt(pathname)).resolves.toEqual({
        isCompactPage: true,
        isMessenger: false,
        isSettings: false,
        isAuth: true,
        hideFooter: false,
        loading: false,
      })
    }
  )

  it.each(["/help/login", "/help/register", "/help/forgot-password", "/help/reset-password"])(
    "does not treat suffix-only path %s as an auth or compact route",
    async (pathname) => {
      await expect(readRouteTypeAt(pathname)).resolves.toEqual({
        isCompactPage: false,
        isMessenger: false,
        isSettings: false,
        isAuth: false,
        hideFooter: false,
        loading: false,
      })
    }
  )

  it("matches nested messenger routes by prefix and hides footer", async () => {
    await expect(readRouteTypeAt("/messenger/room-42")).resolves.toEqual({
      isCompactPage: false,
      isMessenger: true,
      isSettings: false,
      isAuth: false,
      hideFooter: true,
      loading: false,
    })
  })

  it("does not match suffix-only messenger or unrelated dashboard routes as messenger", async () => {
    await expect(readRouteTypeAt("/archive/messenger")).resolves.toEqual({
      isCompactPage: false,
      isMessenger: false,
      isSettings: false,
      isAuth: false,
      hideFooter: false,
      loading: false,
    })

    await expect(readRouteTypeAt("/dashboard")).resolves.toEqual({
      isCompactPage: false,
      isMessenger: false,
      isSettings: false,
      isAuth: false,
      hideFooter: false,
      loading: false,
    })
  })

  it("matches nested settings routes by prefix and rejects suffix-only settings paths", async () => {
    await expect(readRouteTypeAt("/settings/notifications")).resolves.toEqual({
      isCompactPage: false,
      isMessenger: false,
      isSettings: true,
      isAuth: false,
      hideFooter: false,
      loading: false,
    })

    await expect(readRouteTypeAt("/admin/settings")).resolves.toEqual({
      isCompactPage: false,
      isMessenger: false,
      isSettings: false,
      isAuth: false,
      hideFooter: false,
      loading: false,
    })
  })

  it.each(["/map/building-a", "/schedule/week-2", "/messenger/thread-9"])(
    "hides footer on nested path %s matching a footerless prefix",
    async (pathname) => {
      const routeType = await readRouteTypeAt(pathname)
      expect(routeType.hideFooter).toBe(true)
      expect(routeType.loading).toBe(false)
    }
  )

  it.each(["/help/map", "/archive/schedule", "/archive/messenger"])(
    "keeps footer visible on suffix-only path %s",
    async (pathname) => {
      const routeType = await readRouteTypeAt(pathname)
      expect(routeType.hideFooter).toBe(false)
      expect(routeType.loading).toBe(false)
    }
  )
})
