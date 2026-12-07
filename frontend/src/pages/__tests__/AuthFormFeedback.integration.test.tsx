import { randomUUID } from "node:crypto"
import type { ComponentType } from "react"
import { CanceledError } from "axios"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppProviders } from "@/AppProviders"
import api from "@/api/client"
import i18n from "@/i18n/config"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"
import Login from "../Login"
import ResetPassword from "../ResetPassword"

const clients: QueryClient[] = []

function freshPassword() {
  return `Aa1!${randomUUID()}`
}

// Exercise the production providers, forms, hooks, and Axios interceptors.
// In particular, the application mounts a persistent, initially empty alert
// portal alongside the form. The lightweight page helper omits that portal.
async function renderPublicForm(Component: ComponentType, path: string, initialPath = path) {
  const client = createTestQueryClient()
  clients.push(client)
  const rootRoute = createRootRoute({
    component: () => (
      <AppProviders>
        <Outlet />
      </AppProviders>
    ),
  })
  const route = createRoute({
    getParentRoute: () => rootRoute,
    path,
    component: () => <Component />,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    context: { queryClient: client, auth: { isAuth: false, user: null, loading: false } },
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>
  )
  await waitFor(() => expect(useAuthStore.getState().loading).toBe(false))
  return router
}

describe("public form feedback with production providers", () => {
  beforeEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
    sessionStorage.clear()
    useAuthStore.setState({ user: null, loading: true, pendingMfa: null, authOperation: false })
    server.use(http.get("*/users/me", () => HttpResponse.json(null, { status: 401 })))
  })

  afterEach(() => {
    cleanup()
    clients.splice(0).forEach((client) => client.clear())
    localStorage.clear()
  })

  it.each(["ru", "en"])(
    "shows one generic %s login error inside the submitted form",
    async (language) => {
      localStorage.setItem("ue:language", language)
      await i18n.changeLanguage(language)
      const email = "rejected@example.com"
      const password = freshPassword()
      const submitted: string[] = []
      server.use(
        http.post("*/auth/login", async ({ request }) => {
          submitted.push(await request.text())
          return HttpResponse.json({ detail: `Rejected ${email}: ${password}` }, { status: 401 })
        })
      )
      const router = await renderPublicForm(Login, "/login")
      const backgroundAlert = screen.getByRole("alert")
      expect(backgroundAlert).toBeEmptyDOMElement()
      expect(backgroundAlert).toHaveClass("sr-only")

      const user = userEvent.setup()
      await user.type(screen.getByLabelText(i18n.t("auth:fields.email")), email)
      await user.type(
        screen.getByLabelText(i18n.t("auth:fields.password"), { exact: true }),
        password
      )
      const submit = screen.getByRole("button", { name: i18n.t("auth:actions.signIn") })
      await user.click(submit)
      await waitFor(() => expect(submit).toBeEnabled())

      const form = submit.closest("form")!
      const feedback = within(form).getByRole("alert")
      expect(screen.getAllByRole("alert")).toEqual([feedback, backgroundAlert])
      expect(backgroundAlert).toBeEmptyDOMElement()
      expect(feedback).toBeVisible()
      expect(feedback.textContent).toBe(i18n.t("auth:login.error"))
      expect(document.body).not.toHaveTextContent(email)
      expect(document.body).not.toHaveTextContent(password)
      expect(submitted).toHaveLength(1)
      expect(new URLSearchParams(submitted[0]).get("username")).toBe(email)
      expect(new URLSearchParams(submitted[0]).get("password")).toBe(password)
      expect(router.state.location.pathname).toBe("/login")
      expect(useAuthStore.getState().user).toBeNull()
    }
  )

  // The login form words a 429 as the registration and reset forms do: its own
  // copy in the UI's language with the Retry-After wait, not the API detail.
  it.each([
    ["ru", "Слишком много запросов", "Слишком много попыток. Попробуйте снова через 30 секунд."],
    ["en", "Too many requests", "Too many attempts. Try again in 30 seconds."],
  ])("shows the returned login rate-limit message in %s", async (language, detail, expected) => {
    localStorage.setItem("ue:language", language)
    await i18n.changeLanguage(language)
    const statuses: number[] = []
    const unexpectedRequests: string[] = []
    let loginRequests = 0
    document.cookie = "csrf_token=fixture; Path=/; SameSite=Lax"
    // Isolate this login response; cancel the unrelated profile bootstrap before dispatch.
    const originalGet = api.get.bind(api)
    const profileBootstrap = vi
      .spyOn(api, "get")
      .mockImplementation((url, ...args) =>
        url === "/users/me"
          ? Promise.reject(new CanceledError("profile bootstrap canceled for login feedback"))
          : originalGet(url, ...args)
      )
    const observeResponse = ({ request, response }: { request: Request; response: Response }) => {
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/auth/login")) {
        statuses.push(response.status)
      }
    }
    server.events.on("response:mocked", observeResponse)
    server.use(
      http.post("*/auth/login", () => {
        loginRequests += 1
        return HttpResponse.json({ detail }, { status: 429, headers: { "Retry-After": "30" } })
      }),
      http.all("*", ({ request }) => {
        unexpectedRequests.push(new URL(request.url).pathname)
        return HttpResponse.error()
      })
    )
    try {
      const router = await renderPublicForm(Login, "/login")
      const user = userEvent.setup()
      await user.type(screen.getByLabelText(i18n.t("auth:fields.email")), "student@example.invalid")
      await user.type(
        screen.getByLabelText(i18n.t("auth:fields.password"), { exact: true }),
        freshPassword()
      )
      const submit = screen.getByRole("button", { name: i18n.t("auth:actions.signIn") })
      await user.click(submit)
      const feedback = await within(submit.closest("form")!).findByRole("alert")
      await waitFor(() => expect(submit).toBeEnabled())

      expect(statuses).toEqual([429])
      expect(loginRequests).toBe(1)
      expect(unexpectedRequests).toEqual([])
      expect(profileBootstrap.mock.calls.filter(([url]) => url === "/users/me")).toHaveLength(1)
      expect(feedback).toBeVisible()
      expect(feedback.textContent?.trim()).toBe(expected)
      expect(feedback).not.toHaveTextContent(detail)
      expect(router.state.location.pathname).toBe("/login")
      expect(useAuthStore.getState().user).toBeNull()
    } finally {
      server.events.removeListener("response:mocked", observeResponse)
      profileBootstrap.mockRestore()
      document.cookie = "csrf_token=; Max-Age=0; Path=/"
    }
  })

  it("shows the rejected reset error inside its form without exposing the consumed token", async () => {
    localStorage.setItem("ue:language", "en")
    const token = "consumed-reset-token"
    const password = freshPassword()
    // The backend localizes this detail for the request language.
    const serverReason = "The reset link is invalid or has expired"
    const submitted: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        submitted.push(await request.json())
        return HttpResponse.json({ detail: serverReason }, { status: 400 })
      })
    )
    const router = await renderPublicForm(
      ResetPassword,
      "/reset-password",
      `/reset-password?token=${token}`
    )
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    const backgroundAlert = screen.getByRole("alert")
    expect(backgroundAlert).toBeEmptyDOMElement()
    expect(backgroundAlert).toHaveClass("sr-only")

    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText(i18n.t("auth:fields.password"), { exact: true }),
      password
    )
    await user.type(
      screen.getByLabelText(i18n.t("auth:fields.confirmPassword"), { exact: true }),
      password
    )
    const submit = screen.getByRole("button", { name: i18n.t("auth:reset.saveButton") })
    await user.click(submit)
    await waitFor(() => expect(submit).toBeEnabled())

    const form = submit.closest("form")!
    const feedback = within(form).getByRole("alert")
    expect(screen.getAllByRole("alert")).toEqual([feedback, backgroundAlert])
    expect(backgroundAlert).toBeEmptyDOMElement()
    expect(feedback).toBeVisible()
    expect(feedback.textContent).toBe(serverReason)
    expect(document.body).not.toHaveTextContent(token)
    expect(screen.queryByText(i18n.t("auth:reset.successTitle"))).not.toBeInTheDocument()
    expect(submitted).toEqual([{ token, password }])
  })
})
