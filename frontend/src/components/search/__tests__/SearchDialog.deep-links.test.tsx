import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as v from "valibot"
// The campus data is a chunk of its own. It is loaded with this file, so that no
// assertion races the first import of it on a busy machine.
import "@/components/search/campusEntries"
import { SearchDialog } from "@/components/search/SearchDialog"
import { mapSearchSchema } from "@/features/map/schema"
import { scheduleSearchSchema } from "@/features/schedule/schema"
import { settingsSearchSchema } from "@/features/settings/searchSchema"
import { useAuthStore } from "@/stores/useAuthStore"
import { searchSettled } from "@/tests/helpers/searchSettled"
import type { UserState } from "@/types/Auth"

// The rows carry their target as one string with a query. What the pages receive
// is what the real router and the routes' own schemas make of it.

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const LESSON_ID = "1e5f0000-0000-4000-8000-000000000001"

const apiGet = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({
  default: { get: apiGet },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))

const clients: QueryClient[] = []

async function renderApp() {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <SearchDialog />
        <Outlet />
      </>
    ),
  })
  const page = (path: string, schema?: Parameters<typeof v.parse>[0]) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      ...(schema
        ? { validateSearch: (search: Record<string, unknown>) => v.parse(schema, search) as object }
        : {}),
      component: () => null,
    })
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      page("/"),
      page("/map", mapSearchSchema),
      page("/schedule", scheduleSearchSchema),
      page("/settings", settingsSearchSchema),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  })
  await router.load()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>
  )
  return router
}

beforeEach(() => {
  useAuthStore.setState({
    user: { id: "user-1", role: "student", group_id: "group-1" } as UserState,
    loading: false,
  })
  apiGet.mockReset()
  apiGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/search"
          ? { query: "", results: {} }
          : [
              {
                id: LESSON_ID,
                weekday: "monday",
                parity: "both",
                start_time: "09:00:00",
                end_time: "10:30:00",
                subject: "Linear algebra",
              },
            ],
    })
  )
})

afterEach(() => {
  clients.splice(0).forEach((client) => client.clear())
  localStorage.clear()
})

describe("search dialog deep links", () => {
  it.each([
    ["a room", "гук-101", "Campus", "/map", { place: "ГУК-101" }],
    ["a place", "vykhino", "Campus", "/map", { place: "metro-vykhino" }],
    ["a lesson", "linear", "My schedule", "/schedule", { lesson: LESSON_ID }],
    ["a setting", "password", "Pages and settings", "/settings", { tab: "security" }],
  ])("hands %s to its page", async (_what, query, group, pathname, search) => {
    const router = await renderApp()
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })
    fireEvent.change(screen.getByRole("textbox"), { target: { value: query } })

    await searchSettled()
    const found = await screen.findByRole("group", { name: group })
    fireEvent.click(within(found).getAllByRole("button")[0]!)

    await waitFor(() => expect(router.state.location.pathname).toBe(pathname))
    expect(router.state.location.search).toEqual(search)
  })
})
