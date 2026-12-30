import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client"
import type { QueryClient } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { HttpResponse, http } from "msw"
import { afterEach, describe, expect, it } from "vitest"

import { AppProviders } from "@/AppProviders"
import { createQueryClient, persistOptions, setQueryCacheIdentity } from "@/app/queryClient"
import { ThemeProvider } from "@/contexts/ThemeContext"
import { currentUserQueryKey } from "@/hooks/auth/useProfileSync"
import AdminUsers from "@/pages/AdminUsers"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"
import type { User } from "@/types/User"

const clients: QueryClient[] = []

const listedUser = {
  id: "user-1",
  full_name: "Анна Смирнова",
  email: "anna@example.org",
  role: "student",
  group_id: null,
  is_active: true,
  avatar_url: null,
}

const adminUser: User = {
  ...testUser,
  role: "admin",
}

function createAdminUsersHydrationRouter(client: QueryClient) {
  const rootRoute = createRootRoute({
    component: () => (
      <PersistQueryClientProvider client={client} persistOptions={persistOptions}>
        <ThemeProvider>
          <AppProviders>
            <Outlet />
          </AppProviders>
        </ThemeProvider>
      </PersistQueryClientProvider>
    ),
  })

  const adminUsersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/users",
    component: () => <AdminUsers />,
  })

  const routeTree = rootRoute.addChildren([adminUsersRoute])

  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/users"] }),
    context: {
      auth: {
        isAuth: true,
        user: { role: "admin" },
        loading: false,
      },
      queryClient: client,
    },
  })
}

describe("AdminUsers hydration", () => {
  afterEach(() => {
    cleanup()
    setQueryCacheIdentity(null)
    document.getElementById("root")?.remove()
    for (const client of clients.splice(0)) {
      client.clear()
    }
    localStorage.clear()
    sessionStorage.clear()
    acceptBrowserSessionGeneration()
    useAuthStore.setState({
      user: null,
      loading: true,
      pendingMfa: null,
      authOperation: false,
      sessionUnknown: false,
    })
  })

  it("holds the admin users query until the profile request resolves after hydrating the SSR stub", async () => {
    let profileRequested = false
    let usersRequested = false
    let releaseProfile: ((user: User) => void) | undefined
    const pendingProfile = new Promise<User>((resolve) => {
      releaseProfile = resolve
    })

    server.use(
      http.get("*/users/me", async () => {
        profileRequested = true
        return HttpResponse.json(await pendingProfile)
      }),
      http.get("*/users", () => {
        usersRequested = true
        return HttpResponse.json([listedUser])
      }),
      http.get("*/groups", () => HttpResponse.json([])),
      http.get("*/schedule/unlinked-teachers", () => HttpResponse.json([]))
    )

    const rootElement = document.createElement("div")
    rootElement.id = "root"
    rootElement.setAttribute("data-ssr-auth", "authenticated:admin")
    document.body.appendChild(rootElement)

    const client = createQueryClient()
    clients.push(client)

    const router = createAdminUsersHydrationRouter(client)
    await router.load()

    try {
      render(<RouterProvider router={router} />, { container: rootElement })

      await waitFor(() => expect(profileRequested).toBe(true))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(useAuthStore.getState().user?.id).toBe(SSR_STUB_USER_ID)
      expect(client.getQueryData(currentUserQueryKey)).toBeUndefined()
      expect(usersRequested).toBe(false)

      releaseProfile?.(adminUser)

      await waitFor(() => {
        const currentUser = useAuthStore.getState().user
        expect(currentUser?.id).toBe(adminUser.id)
        expect(currentUser?.role).toBe("admin")
      })

      const heading = await screen.findByRole("heading", { level: 1, name: "Пользователи" })
      expect(heading).toBeVisible()

      const loadedRows = await screen.findAllByText(listedUser.full_name)
      expect(usersRequested).toBe(true)
      expect(loadedRows[0]).toBeVisible()
    } finally {
      releaseProfile?.(adminUser)
    }
  })

  it("keeps the query cache identity isolated on a back-to-back hydration render", async () => {
    let profileRequested = false
    let usersRequested = false
    let releaseProfile: ((user: User) => void) | undefined
    const pendingProfile = new Promise<User>((resolve) => {
      releaseProfile = resolve
    })

    server.use(
      http.get("*/users/me", async () => {
        profileRequested = true
        return HttpResponse.json(await pendingProfile)
      }),
      http.get("*/users", () => {
        usersRequested = true
        return HttpResponse.json([listedUser])
      }),
      http.get("*/groups", () => HttpResponse.json([])),
      http.get("*/schedule/unlinked-teachers", () => HttpResponse.json([]))
    )

    const rootElement = document.createElement("div")
    rootElement.id = "root"
    rootElement.setAttribute("data-ssr-auth", "authenticated:admin")
    document.body.appendChild(rootElement)

    const client = createQueryClient()
    clients.push(client)

    const router = createAdminUsersHydrationRouter(client)
    await router.load()

    try {
      render(<RouterProvider router={router} />, { container: rootElement })

      await waitFor(() => expect(profileRequested).toBe(true))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(useAuthStore.getState().user?.id).toBe(SSR_STUB_USER_ID)
      expect(client.getQueryData(currentUserQueryKey)).toBeUndefined()
      expect(usersRequested).toBe(false)
    } finally {
      releaseProfile?.(adminUser)
    }
  })
})
