import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import ForgotPassword from "../ForgotPassword"
import i18n from "@/i18n/config"
import { AuthBootstrapContext } from "@/contexts/AuthBootstrapContext"
import { useAuthStore } from "@/stores/useAuthStore"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"
import { testUser } from "@/tests/mocks/handlers"

const tAuth = (key: string, options: Record<string, unknown> = {}) => i18n.t(`auth:${key}`, options)

async function renderForgotPage(options: { bootstrapPending?: boolean } = {}) {
  const { bootstrapPending = false } = options
  const Wrapped = () => (
    <AuthBootstrapContext.Provider value={bootstrapPending}>
      <ForgotPassword />
    </AuthBootstrapContext.Provider>
  )
  const result = await renderWithRouter({
    ui: Wrapped,
    path: "/forgot-password",
    initialPath: "/forgot-password",
    authProvider: false,
  })
  const emailInput = screen.getByRole("textbox", { name: tAuth("fields.email") })
  await waitFor(() => expect(emailInput).toBeEnabled())
  return { ...result, emailInput }
}

describe("ForgotPassword edge cases", () => {
  beforeEach(() => {
    useAuthStore.setState({
      user: null,
      loading: false,
      pendingMfa: null,
      authOperation: false,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    act(() => {
      useAuthStore.setState({
        user: null,
        loading: true,
        pendingMfa: null,
        authOperation: false,
      })
    })
  })

  it("renders without a generic failure alert before any submission", async () => {
    await renderForgotPage()

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t("common:errors.generic"))).not.toBeInTheDocument()
  })

  it("clears the previous failure alert immediately while a retry submission is in flight", async () => {
    let attempts = 0
    let resolveSecond!: () => void
    server.use(
      http.post("*/password/forgot", () => {
        attempts += 1
        if (attempts === 1) {
          return HttpResponse.json({ detail: "temporary failure" }, { status: 500 })
        }
        return new Promise<Response>((resolve) => {
          resolveSecond = () => resolve(HttpResponse.json({ ok: true }))
        })
      })
    )

    const user = userEvent.setup()
    const { emailInput } = await renderForgotPage()
    const submitButton = screen.getByRole("button", { name: tAuth("forgot.sendLink") })

    await user.type(emailInput, "student@example.com")
    await user.click(submitButton)

    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("common:errors.generic"))

    await user.click(submitButton)

    await waitFor(() => expect(emailInput).toBeDisabled())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      resolveSecond()
    })

    expect(await screen.findByText(tAuth("forgot.successSent"))).toBeInTheDocument()
  })

  it("does not display a failure alert while an initial request is in flight", async () => {
    let resolveRequest!: () => void
    server.use(
      http.post(
        "*/password/forgot",
        () =>
          new Promise<Response>((resolve) => {
            resolveRequest = () => resolve(HttpResponse.json({ ok: true }))
          })
      )
    )

    const user = userEvent.setup()
    const { emailInput } = await renderForgotPage()
    const submitButton = screen.getByRole("button", { name: tAuth("forgot.sendLink") })

    await user.type(emailInput, "student@example.com")
    await user.click(submitButton)

    await waitFor(() => expect(emailInput).toBeDisabled())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      resolveRequest()
    })

    expect(await screen.findByText(tAuth("forgot.successSent"))).toBeInTheDocument()
  })

  it("validates an empty form submission when bootstrap is settled and no user is signed in", async () => {
    const { emailInput } = await renderForgotPage({ bootstrapPending: false })
    const form = emailInput.closest("form")
    expect(form).not.toBeNull()
    if (!form) {
      throw new Error("Expected forgot-password form")
    }

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true })
    await act(async () => {
      fireEvent(form, submitEvent)
    })

    expect(submitEvent.defaultPrevented).toBe(true)
    expect(await screen.findByRole("alert")).toHaveTextContent(tAuth("messages.invalidEmail"))
  })

  it("cancels native submission and skips validation while auth bootstrap is pending", async () => {
    const postSpy = vi.fn()
    server.use(
      http.post("*/password/forgot", () => {
        postSpy()
        return HttpResponse.json({ ok: true })
      })
    )

    const { emailInput } = await renderForgotPage({ bootstrapPending: true })
    const form = emailInput.closest("form")
    expect(form).not.toBeNull()
    if (!form) {
      throw new Error("Expected forgot-password form")
    }

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true })
    await act(async () => {
      fireEvent(form, submitEvent)
    })

    expect(submitEvent.defaultPrevented).toBe(true)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(postSpy).not.toHaveBeenCalled()
  })

  it("cancels native submission, skips validation, and disables submit when a user is signed in", async () => {
    const postSpy = vi.fn()
    server.use(
      http.post("*/password/forgot", () => {
        postSpy()
        return HttpResponse.json({ ok: true })
      })
    )

    const user = userEvent.setup()
    const { emailInput } = await renderForgotPage({ bootstrapPending: false })
    const form = emailInput.closest("form")
    expect(form).not.toBeNull()
    if (!form) {
      throw new Error("Expected forgot-password form")
    }

    act(() => {
      useAuthStore.setState({ user: testUser, loading: false })
    })

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true })
    await act(async () => {
      fireEvent(form, submitEvent)
    })

    expect(submitEvent.defaultPrevented).toBe(true)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(postSpy).not.toHaveBeenCalled()

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
    })
    await user.type(emailInput, "student@example.com")
    const sendButton = screen.getByRole("button", { name: tAuth("forgot.sendLink") })
    await waitFor(() => expect(sendButton).toBeEnabled())

    act(() => {
      useAuthStore.setState({ user: testUser, loading: false })
    })
    expect(sendButton).toBeDisabled()
  })
})
