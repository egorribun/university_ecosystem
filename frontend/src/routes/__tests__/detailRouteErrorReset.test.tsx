import { render, screen } from "@testing-library/react"
import type { ComponentType } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const routeState = vi.hoisted(() => ({ id: "1" }))

vi.mock("@sentry/react", () => ({
  captureException: vi.fn(),
}))

vi.mock("@/app/logger", () => ({
  logError: vi.fn(),
}))

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useParams: () => ({ id: routeState.id }),
  }),
  useParams: () => ({ id: routeState.id }),
}))

vi.mock("@/pages/EventDetail", () => ({
  default: function MockEventDetail() {
    if (routeState.id === "1") {
      throw new Error("Event failed")
    }
    return <div>Detail {routeState.id}</div>
  },
}))

vi.mock("@/pages/NewsDetail", () => ({
  default: function MockNewsDetail() {
    if (routeState.id === "1") {
      throw new Error("News failed")
    }
    return <div>Detail {routeState.id}</div>
  },
}))

import { Route as EventsDetailRoute } from "@/routes/_auth/events.$id"
import { Route as NewsDetailRoute } from "@/routes/_auth/news.$id"

function getRouteComponent(route: unknown): ComponentType {
  return (route as { component: ComponentType }).component
}

describe.each([
  { name: "events detail route", route: EventsDetailRoute },
  { name: "news detail route", route: NewsDetailRoute },
])("$name error boundary reset", ({ route }) => {
  beforeEach(() => {
    routeState.id = "1"
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("clears the error fallback when the route id changes", () => {
    const RouteComponent = getRouteComponent(route)
    const { rerender } = render(<RouteComponent />)

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.queryByText("Detail 2")).not.toBeInTheDocument()

    routeState.id = "2"
    rerender(<RouteComponent />)

    expect(screen.getByText("Detail 2")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
