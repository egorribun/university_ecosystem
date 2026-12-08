import { randomUUID } from "node:crypto"
import { StrictMode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"

import ResetPassword from "../ResetPassword"
import api from "@/api/client"
import { server } from "@/tests/mocks/server"
import i18n from "../../i18n/config"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

const tAuth = (key: string, options: Record<string, unknown> = {}) => i18n.t(`auth:${key}`, options)
const matchText = (text: string) => (content: string) => content.startsWith(text)

type ResetTestRouter = ReturnType<typeof createRouter>
type ResetTestRouterControls = Pick<ResetTestRouter, "navigate" | "history">
type ResetNavigateOptions = Parameters<ResetTestRouter["navigate"]>[0]

vi.mock("zxcvbn", () => ({
  default: () => ({ score: 3, feedback: { warning: "", suggestions: [] } }),
}))

vi.mock("framer-motion", async () => {
  const React = await import("react")
  const actual = await vi.importActual<typeof import("framer-motion")>("framer-motion")
  const observedComponents = new Map<string, React.ComponentType<Record<string, unknown>>>()
  const serializeMotionValue = (value: unknown): string | undefined => {
    if (value === undefined) return undefined
    return typeof value === "string" ? value : JSON.stringify(value)
  }
  const observedMotion = new Proxy(actual.m, {
    get(target, property, receiver) {
      if (typeof property !== "string") return Reflect.get(target, property, receiver)
      const cached = observedComponents.get(property)
      if (cached) return cached

      const motionComponent = Reflect.get(target, property, receiver)
      if (motionComponent == null) return motionComponent

      const observedComponent: React.ComponentType<Record<string, unknown>> = (props) =>
        React.createElement(motionComponent as React.ElementType, {
          ...props,
          "data-motion-initial": serializeMotionValue(props["initial"]),
          "data-motion-animate": serializeMotionValue(props["animate"]),
        })
      observedComponents.set(property, observedComponent)
      return observedComponent
    },
  })

  return { ...actual, m: observedMotion }
})

const passwordAnalysis = vi.hoisted(() => ({
  shouldThrow: false,
  score: 3,
  warning: "",
  suggestions: ["Add another word"] as string[] | undefined,
  omitFeedback: false,
  reportLocale: false,
  deferred: false,
  pending: [] as Array<{
    resolve: (result: {
      score: number
      feedback: { warning: string; suggestions: string[] }
    }) => void
    reject: (error: unknown) => void
  }>,
}))
vi.mock("@zxcvbn-ts/core", () => ({
  ZxcvbnFactory: class {
    private readonly locale: string
    constructor(options: { translations: { locale: string } }) {
      this.locale = options.translations.locale
    }
    check() {
      if (passwordAnalysis.shouldThrow) throw new Error("analysis unavailable")
      if (passwordAnalysis.deferred) {
        return new Promise((resolve, reject) => {
          passwordAnalysis.pending.push({ resolve, reject })
        })
      }
      if (passwordAnalysis.omitFeedback) return { score: passwordAnalysis.score }
      return {
        score: passwordAnalysis.score,
        feedback: {
          warning: passwordAnalysis.reportLocale
            ? `locale:${this.locale}`
            : passwordAnalysis.warning,
          suggestions: passwordAnalysis.suggestions,
        },
      }
    }
  },
}))
vi.mock("@zxcvbn-ts/language-common", () => ({ adjacencyGraphs: {}, dictionary: {} }))
vi.mock("@zxcvbn-ts/language-en", () => ({ dictionary: {}, translations: { locale: "en" } }))
vi.mock("@zxcvbn-ts/language-ru", () => ({ dictionary: {}, translations: { locale: "ru" } }))

const renderWithToken = () =>
  renderWithRouter({
    ui: ResetPassword,
    path: "/reset-password",
    initialPath: "/reset-password?token=token123",
    // Reset-password is a public form; no auth profile synchronization is
    // needed for its behavior and would outlive the test's mounted tree.
    authProvider: false,
  })

describe("ResetPassword page", () => {
  it("renders the reset password form with noValidate so valibot owns validation", async () => {
    await renderWithToken()
    const passwordInput = await screen.findByLabelText(matchText(tAuth("fields.password")))
    expect(passwordInput.closest("form")).toHaveAttribute("novalidate")
  })

  afterEach(() => {
    cleanup()
  })

  beforeEach(() => {
    localStorage.clear()
    passwordAnalysis.shouldThrow = false
    passwordAnalysis.score = 3
    passwordAnalysis.warning = ""
    passwordAnalysis.suggestions = ["Add another word"]
    passwordAnalysis.omitFeedback = false
    passwordAnalysis.reportLocale = false
    passwordAnalysis.deferred = false
    passwordAnalysis.pending = []
  })

  it("uses the i18n language when no resolved language is available", async () => {
    const resolvedLanguage = i18n.resolvedLanguage
    i18n.resolvedLanguage = undefined
    try {
      await renderWithToken()
      expect(screen.getByRole("button", { name: tAuth("reset.saveButton") })).toBeInTheDocument()
    } finally {
      i18n.resolvedLanguage = resolvedLanguage
    }
  })

  it("uses POST for native reset and names each credential control", async () => {
    await renderWithToken()

    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirmation = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
    expect(password.closest("form")).toHaveAttribute("method", "post")
    expect(password.closest("form")).toHaveAttribute("data-csrf", "header")
    expect(password).toHaveAttribute("name", "password")
    expect(confirmation).toHaveAttribute("name", "confirmPassword")
  })

  it("does not hide or translate the form entrance when reduced motion is requested", async () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList
    )

    try {
      const { container } = await renderWithToken()
      const entrance = container.querySelector("[data-auth-entrance]")
      expect(entrance?.getAttribute("style") ?? "").not.toMatch(/opacity:\s*0|translate/i)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it.each([
    ["an invalid or expired link", "The reset link is invalid or has expired"],
    [
      "a breached password",
      "This password has appeared in data breaches. Choose a different password.",
    ],
    [
      "a breach check outage",
      "Unable to check the password against the breach database. Try again later.",
    ],
    [
      "a password policy failure",
      "Некорректный запрос: Пароль слишком простой. Используйте более сложный пароль.",
    ],
  ])("shows the server's localized reason for %s", async (_label, detail) => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ detail }, { status: 400 })))

    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    expect(await screen.findByText(detail)).toBeInTheDocument()
    expect(screen.queryByText(tAuth("reset.errorGeneric"))).not.toBeInTheDocument()
  })

  it.each([
    [
      "a password over the length limit",
      [{ type: "string_too_long", loc: ["body", "password"], msg: "too long" }],
      "reset-password-error",
      "Password must be at most 200 characters",
    ],
    [
      "a rejected token",
      [{ type: "string_type", loc: ["body", "token"], msg: "not a string" }],
      null,
      "The reset link is invalid.",
    ],
    [
      "an input the form does not have",
      [{ type: "extra_forbidden", loc: ["body", "email"], msg: "extra" }],
      null,
      "Check the entered data.",
    ],
  ])("shows a 422 for %s in the form's own words", async (_label, detail, errorId, message) => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ detail }, { status: 422 })))

    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    const feedback = await screen.findByText(message)
    expect(feedback).toHaveAttribute("role", "alert")
    if (errorId) expect(feedback).toHaveAttribute("id", errorId)
    else expect(feedback).not.toHaveAttribute("id")
    expect(screen.queryByText(tAuth("reset.errorGeneric"))).not.toBeInTheDocument()
  })

  it("reports a throttled reset at once with its Retry-After wait", async () => {
    let requests = 0
    server.use(
      http.post("*/password/reset", () => {
        requests += 1
        return HttpResponse.json(
          { detail: "Rate limit exceeded" },
          { status: 429, headers: { "Retry-After": "90" } }
        )
      })
    )

    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    expect(
      await screen.findByText("Too many attempts. Try again in 2 minutes.")
    ).toBeInTheDocument()
    expect(screen.queryByText("Rate limit exceeded")).not.toBeInTheDocument()
    // The client does not retry the 429 behind the Retry-After window.
    expect(requests).toBe(1)
  })

  it.each([
    [
      "a network error",
      () => server.use(http.post("*/password/reset", () => HttpResponse.error())),
    ],
    [
      "a non-HTTP failure",
      () => {
        vi.spyOn(api, "post").mockRejectedValueOnce("offline")
      },
    ],
  ])("asks to try again later after %s instead of blaming the link", async (_label, arrange) => {
    arrange()
    const user = userEvent.setup()
    await renderWithToken()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )

    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
    expect(screen.queryByText(tAuth("reset.errorGeneric"))).not.toBeInTheDocument()
  })

  it("submits the new password and shows success state", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        const body = await request.json()
        payloads.push(body)
        return HttpResponse.json({ ok: true })
      })
    )

    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )

    const submitButton = screen.getByRole("button", { name: tAuth("reset.saveButton") })
    await user.click(submitButton)

    await waitFor(() => expect(screen.getByText(tAuth("reset.successTitle"))).toBeInTheDocument())
    expect(payloads).toEqual([{ password: "Password123!", token: "token123" }])
  })

  it("shows the success state without an entrance transform under reduced motion", async () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList
    )
    try {
      const user = userEvent.setup()
      const { container } = await renderWithToken()
      await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
      await user.type(
        screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
        "Password123!"
      )
      await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

      await screen.findByText(tAuth("reset.successTitle"))
      expect(
        container.querySelector("[data-auth-view='success']")?.getAttribute("style") ?? ""
      ).not.toMatch(/opacity:\s*0|scale/i)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it("rejects a reset page without a route or query token", async () => {
    await renderWithRouter({ ui: ResetPassword, path: "/reset", initialPath: "/reset" })

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()

    const user = userEvent.setup()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
    expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
  })

  it("toggles password visibility and reports Caps Lock state", async () => {
    const user = userEvent.setup()
    await renderWithToken()

    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirmPassword = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
    const passwordToggle = document.getElementById("reset-password-toggle")!
    const confirmToggle = document.getElementById("reset-confirm-toggle")!

    expect(password.closest("form")).toHaveAttribute("autocomplete", "on")
    expect(password).toHaveAttribute("autocomplete", "new-password")
    expect(passwordToggle).toHaveClass("min-h-11", "min-w-11")
    expect(confirmToggle).toHaveClass("min-h-11", "min-w-11")
    expect(passwordToggle).not.toHaveAttribute("tabindex", "-1")
    expect(confirmToggle).not.toHaveAttribute("tabindex", "-1")
    expect(passwordToggle).toHaveAccessibleName(tAuth("actions.showPassword"))
    expect(passwordToggle).not.toHaveAttribute("aria-pressed")
    expect(confirmToggle).toHaveAccessibleName("Show password confirmation")
    expect(confirmToggle).not.toHaveAttribute("aria-pressed")

    expect(password).toHaveAttribute("type", "password")
    await user.click(passwordToggle)
    expect(password).toHaveAttribute("type", "text")
    expect(passwordToggle).toHaveAccessibleName(tAuth("actions.hideCredential"))
    await user.click(confirmToggle)
    expect(confirmPassword).toHaveAttribute("type", "text")
    expect(confirmToggle).toHaveAccessibleName("Hide password confirmation")
    expect(passwordToggle).not.toHaveAttribute("aria-pressed")
    expect(confirmToggle).not.toHaveAttribute("aria-pressed")

    const modifierState = vi
      .spyOn(window.KeyboardEvent.prototype, "getModifierState")
      .mockReturnValue(true)
    fireEvent.keyDown(password, { key: "a" })
    expect(screen.getByText(tAuth("messages.capsLock"))).toBeInTheDocument()
    modifierState.mockReturnValue(false)
    fireEvent.keyUp(password, { key: "a" })
    expect(screen.queryByText(tAuth("messages.capsLock"))).not.toBeInTheDocument()
    modifierState.mockRestore()
  })

  it("shows the pwned-password warning when the breach range contains the suffix", async () => {
    passwordAnalysis.suggestions = []
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("F5F70D47ADC2DB2EB397FBEF5F7BC560E29:3\n", { status: 200 }))
    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")

    await waitFor(() => expect(screen.getByText(tAuth("reset.pwnedWarning"))).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("https://api.pwnedpasswords.com/range/49EFE"),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    fetchMock.mockRestore()
  })

  it("keeps the newest breach result when an older request resolves last", async () => {
    let resolveOlder!: (response: Response) => void
    let resolveNewer!: (response: Response) => void
    const olderResponse = new Response("F5F70D47ADC2DB2EB397FBEF5F7BC560E29:3\n", {
      status: 200,
    })
    const newerResponse = new Response("", { status: 200 })
    const olderText = vi.spyOn(olderResponse, "text")
    const newerText = vi.spyOn(newerResponse, "text")
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveOlder = resolve)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveNewer = resolve)))
    const { unmount } = await renderWithToken()
    const password = screen.getByLabelText(matchText(tAuth("fields.password")))

    fireEvent.change(password, { target: { value: "Password123!" } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    fireEvent.change(password, { target: { value: "Password456!" } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveNewer(newerResponse)
    })
    await waitFor(() => expect(newerText).toHaveBeenCalled())
    expect(screen.queryByText(tAuth("reset.pwnedWarning"))).not.toBeInTheDocument()

    await act(async () => {
      resolveOlder(olderResponse)
    })
    await waitFor(() => expect(olderText).toHaveBeenCalled())
    expect(screen.queryByText(tAuth("reset.pwnedWarning"))).not.toBeInTheDocument()

    unmount()
    fetchMock.mockRestore()
  })

  it("aborts the active breach request when the page unmounts", async () => {
    let requestSignal: AbortSignal | null | undefined
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      requestSignal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Request aborted", "AbortError"))
        )
      })
    })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const { unmount } = await renderWithToken()
    const password = screen.getByLabelText(matchText(tAuth("fields.password")))

    fireEvent.change(password, { target: { value: "Password123!" } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    unmount()

    expect(requestSignal?.aborted).toBe(true)
    await act(async () => Promise.resolve())
    expect(consoleError.mock.calls.some(([message]) => String(message).includes("unmounted"))).toBe(
      false
    )

    consoleError.mockRestore()
    fetchMock.mockRestore()
  })

  it.each(["resolve", "reject"] as const)(
    "does not start a breach lookup when password analysis settles after unmount (%s)",
    async (outcome) => {
      passwordAnalysis.deferred = true
      const fetchMock = vi.spyOn(globalThis, "fetch")
      const { unmount } = await renderWithToken()
      fireEvent.change(screen.getByLabelText(matchText(tAuth("fields.password"))), {
        target: { value: "Password123!" },
      })
      await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(1))

      unmount()
      await act(async () => {
        if (outcome === "resolve") {
          passwordAnalysis.pending[0]!.resolve({
            score: 3,
            feedback: { warning: "", suggestions: [] },
          })
        } else {
          passwordAnalysis.pending[0]!.reject(new Error("analysis unavailable"))
        }
      })

      expect(fetchMock).not.toHaveBeenCalled()
      fetchMock.mockRestore()
    }
  )

  it("swallows password-analysis and breach-service failures", async () => {
    passwordAnalysis.shouldThrow = true
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    fetchMock.mockRestore()
  })

  it("handles non-ok and non-matching breach responses without warning", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("NOT_THE_SUFFIX:1\n", { status: 200 }))
    const user = userEvent.setup()
    await renderWithToken()

    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    await user.type(password, "Password123!")
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    expect(screen.queryByText(tAuth("reset.pwnedWarning"))).not.toBeInTheDocument()

    await user.clear(password)
    await user.type(password, "Password456!")
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(tAuth("reset.pwnedWarning"))).not.toBeInTheDocument()
    fetchMock.mockRestore()
  })

  it("covers validation helpers and strength color variants", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("", { status: 200 }))
    const user = userEvent.setup()
    await renderWithToken()

    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirmPassword = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))

    await user.type(password, "short")
    await user.tab()
    expect(await screen.findByText("Password must be at least 12 characters")).toBeInTheDocument()

    passwordAnalysis.score = 0
    await user.clear(password)
    await user.type(password, "Password123!")
    await waitFor(() =>
      expect(screen.getByText(tAuth("register.passwordStrengthLevel.veryWeak"))).toBeInTheDocument()
    )

    passwordAnalysis.score = 2
    await user.clear(password)
    await user.type(password, "Password456!")
    await waitFor(() =>
      expect(screen.getByText(tAuth("register.passwordStrengthLevel.medium"))).toBeInTheDocument()
    )

    await user.type(confirmPassword, "Different123!")
    await user.tab()
    expect(await screen.findByText("Passwords do not match")).toBeInTheDocument()
    fetchMock.mockRestore()
  })

  it("uses the generic error when a rejection has no detail", async () => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({}, { status: 400 })))
    const user = userEvent.setup()
    await renderWithToken()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    expect(await screen.findByText(tAuth("reset.errorGeneric"))).toBeInTheDocument()
  })

  it("accepts a token supplied through the query string", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    const user = userEvent.setup()
    await renderWithRouter({
      ui: ResetPassword,
      path: "/reset",
      initialPath: "/reset?token=query-token",
    })

    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), "Password123!")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))),
      "Password123!"
    )
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    await waitFor(() => expect(screen.getByText(tAuth("reset.successTitle"))).toBeInTheDocument())
    expect(payloads).toEqual([{ password: "Password123!", token: "query-token" }])
  })
})

describe("ResetPassword behaviour details", () => {
  // SHA-1 suffix of a fixture password, the shape of an HIBP range response.
  const breachSuffixForPassword123 = "F5F70D47ADC2DB2EB397FBEF5F7BC560E29:3\n" // pragma: allowlist secret
  const passwordInput = () => screen.getByLabelText(matchText(tAuth("fields.password")))
  const confirmInput = () => screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
  const feedbackIcon = (container: HTMLElement) => container.querySelector(".lucide-shield-check")
  /** The shared strength meter's bar; the row's text is what assistive technology reads. */
  const strengthBar = () =>
    document.querySelector<HTMLElement>('[data-password-strength] > [role="progressbar"]')
  const mockBreachRange = (body = "", status = 200) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body, { status }))
  const mockReducedMotion = () =>
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList
    )
  const fillMatchingPasswords = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(passwordInput(), "Password123!")
    await user.type(confirmInput(), "Password123!")
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
  }
  const motionView = (element: Element | null) => element?.closest("[style]") ?? null
  const renderNestedResetRoute = async (
    initialPath: string,
    beforeRender?: (router: ResetTestRouterControls) => void
  ) => {
    const rootRoute = createRootRoute({ component: Outlet })
    const previousRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/previous",
      component: () => <div>previous page</div>,
    })
    const pageRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/reset-password",
      component: ResetPassword,
    })
    const tokenRoute = createRoute({
      getParentRoute: () => pageRoute,
      path: "$token",
      component: ResetPassword,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([previousRoute, pageRoute.addChildren([tokenRoute])]),
      history: createMemoryHistory({ initialEntries: ["/previous", initialPath] }),
    })
    await router.load()
    beforeRender?.(router)
    await router.load()
    render(<RouterProvider router={router} />)
    return router
  }

  const renderQueryResetRoute = async (
    initialPath: string,
    beforeRender?: (router: ResetTestRouterControls) => void,
    strictMode = false
  ) => {
    const rootRoute = createRootRoute({ component: Outlet })
    const previousRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/previous",
      component: () => <div>previous page</div>,
    })
    const pageRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/reset",
      component: ResetPassword,
    })
    const loginRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/login",
      component: () => <div>login page</div>,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([previousRoute, loginRoute, pageRoute]),
      history: createMemoryHistory({ initialEntries: ["/previous", initialPath] }),
    })
    await router.load()
    beforeRender?.(router)
    await router.load()
    render(
      strictMode ? (
        <StrictMode>
          <RouterProvider router={router} />
        </StrictMode>
      ) : (
        <RouterProvider router={router} />
      )
    )
    return router
  }

  beforeEach(() => {
    passwordAnalysis.shouldThrow = false
    passwordAnalysis.score = 3
    passwordAnalysis.warning = ""
    passwordAnalysis.suggestions = ["Add another word"]
    passwordAnalysis.omitFeedback = false
    passwordAnalysis.reportLocale = false
    passwordAnalysis.deferred = false
    passwordAnalysis.pending = []
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("renders its guidance without transient hints for a valid link", async () => {
    const { container } = await renderWithToken()

    expect(screen.getByText(tAuth("reset.subtitle"))).toBeInTheDocument()
    expect(screen.getByRole("link", { name: tAuth("reset.linkHelp") })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText(tAuth("messages.capsLock"))).not.toBeInTheDocument()
    expect(strengthBar()).toBeNull()
    expect(feedbackIcon(container)).toBeNull()
    expect(passwordInput()).toHaveAttribute("type", "password")
    expect(confirmInput()).toHaveAttribute("type", "password")
    expect(passwordInput()).toHaveAttribute("aria-invalid", "false")
    expect(confirmInput()).toHaveAttribute("aria-invalid", "false")
  })

  it("marks both fields invalid when their validation fails", async () => {
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    await user.type(passwordInput(), "short")
    await user.tab()
    await waitFor(() => expect(passwordInput()).toHaveAttribute("aria-invalid", "true"))
    const passwordError = screen.getByText("Password must be at least 12 characters")
    expect(passwordError).toHaveAttribute("role", "alert")
    expect(passwordInput()).toHaveAttribute(
      "aria-describedby",
      `reset-password-hint ${passwordError.id}`
    )

    await user.clear(passwordInput())
    await user.type(passwordInput(), "Password123!")
    await user.type(confirmInput(), "Different123!")
    await user.tab()
    await waitFor(() => expect(confirmInput()).toHaveAttribute("aria-invalid", "true"))
    const confirmError = screen.getByText("Passwords do not match")
    expect(confirmError).toHaveAttribute("role", "alert")
    expect(confirmInput()).toHaveAttribute("aria-describedby", confirmError.id)
  })

  it("states the policy and checks each of its rules under the new password", async () => {
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()
    const states = () =>
      [...document.querySelectorAll("[data-requirement]")].map((item) => [
        item.getAttribute("data-requirement"),
        item.getAttribute("data-met"),
      ])
    const rules = ["length", "uppercase", "lowercase", "digit", "special", "match"]

    expect(document.getElementById("reset-password-hint")?.textContent).toBe(
      "At least 12 characters with upper- and lowercase letters, a digit and a special character. Common or leaked passwords are rejected."
    )
    expect(passwordInput()).toHaveAttribute("aria-describedby", "reset-password-hint")
    expect(states()).toEqual(rules.map((rule) => [rule, "false"]))

    await user.type(passwordInput(), "password1")
    expect(states()).toEqual([
      ["length", "false"],
      ["uppercase", "false"],
      ["lowercase", "true"],
      ["digit", "true"],
      ["special", "false"],
      ["match", "false"],
    ])

    await user.clear(passwordInput())
    await user.type(passwordInput(), "Password123!")
    await user.type(confirmInput(), "Password123!")
    expect(states()).toEqual(rules.map((rule) => [rule, "true"]))
  })

  it("shows the localized rule a server rejection of the new password names", async () => {
    server.use(
      http.post("*/password/reset", () =>
        HttpResponse.json(
          {
            detail: "Bad request: Password is too weak",
            code: "password_rejected",
            reason: "password_too_weak",
          },
          { status: 400 }
        )
      )
    )
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    await fillMatchingPasswords(user)

    const passwordError = await screen.findByText(
      "Too easy to guess. Avoid common words and patterns"
    )
    expect(passwordError).toHaveAttribute("id", "reset-password-error")
    expect(passwordInput()).toHaveAttribute(
      "aria-describedby",
      "reset-password-hint reset-password-error"
    )
    expect(screen.queryByText(/Bad request/)).not.toBeInTheDocument()
  })

  it("shows the success copy with a way back to sign in", async () => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ ok: true })))
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("reset.successMessage"))).toBeInTheDocument()
    expect(screen.getByRole("link", { name: tAuth("actions.goToLogin") })).toBeInTheDocument()
  })

  it("keeps a fragment token available for retry without persisting it", async () => {
    const token = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    let attempts = 0
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        attempts += 1
        return attempts === 1
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset#token=${encodeURIComponent(token)}`)

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(router.state.location.hash).toBe(`token=${encodeURIComponent(token)}`)
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
    expect(document.documentElement.innerHTML).not.toContain(token)

    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
    expect(router.state.location.hash).toBe(`token=${encodeURIComponent(token)}`)
    const submitButton = screen.getByRole("button", { name: tAuth("reset.saveButton") })
    expect(submitButton).toBeEnabled()
    await user.click(submitButton)

    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    await waitFor(() => expect(router.state.location.hash).toBe(""))
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
    expect(payloads).toEqual([
      { password: "Password123!", token },
      { password: "Password123!", token },
    ])
  })

  it("returns to login without carrying the reset token after success", async () => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ ok: true })))
    mockBreachRange()
    const user = userEvent.setup()
    const token = `synthetic-${randomUUID()}`
    const router = await renderQueryResetRoute(`/reset?token=${token}`)

    await fillMatchingPasswords(user)
    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()

    const loginLink = screen.getByRole("link", { name: tAuth("actions.goToLogin") })
    expect(loginLink).toHaveAttribute("href", "/login")
    await user.click(loginLink)

    expect(await screen.findByText("login page")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/login")
    expect(router.state.location.search).not.toHaveProperty("token")
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
  })

  it("submits with Enter and focuses the success heading", async () => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ ok: true })))
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    await user.type(passwordInput(), "Password123!")
    const confirm = confirmInput()
    await user.type(confirm, "Password123!")
    expect(confirm).toHaveFocus()

    await user.keyboard("{Enter}")

    const successHeading = await screen.findByRole("heading", {
      name: tAuth("reset.successTitle"),
    })
    expect(successHeading).toHaveFocus()
  })

  it("keeps focus on the login link when late password analysis updates after success", async () => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ ok: true })))
    passwordAnalysis.deferred = true
    const fetchMock = mockBreachRange()
    const user = userEvent.setup()

    try {
      await renderWithToken()
      await user.type(passwordInput(), "Password123!")
      await user.type(confirmInput(), "Password123!")
      await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

      await screen.findByRole("heading", { name: tAuth("reset.successTitle") })
      await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(1))

      const loginLink = screen.getByRole("link", { name: tAuth("actions.goToLogin") })
      await user.tab()
      expect(loginLink).toHaveFocus()

      await act(async () => {
        passwordAnalysis.pending[0]!.resolve({
          score: 3,
          feedback: { warning: "", suggestions: ["Add another word"] },
        })
      })

      expect(loginLink).toHaveFocus()
    } finally {
      fetchMock.mockRestore()
    }
  })

  it.each([
    [0, "veryWeak", 10],
    [1, "weak", 30],
    [2, "medium", 55],
    [3, "good", 75],
    [4, "excellent", 100],
  ] as const)("renders score %i as %s at %i percent", async (score, level, percent) => {
    passwordAnalysis.score = score
    mockBreachRange()
    await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })

    // The shared meter (registration's): reserved at once, filled by the score.
    await waitFor(() => expect(strengthBar()).toHaveAttribute("aria-valuenow", String(percent)))
    const progress = strengthBar()!
    expect(progress).toHaveAttribute("aria-hidden", "true")
    const label = tAuth(`register.passwordStrengthLevel.${level}`)
    expect(progress.firstElementChild).toHaveClass(
      score < 2 ? "bg-error-text" : score === 2 ? "bg-warning-text" : "bg-success-text"
    )
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.getByText(tAuth("register.passwordStrength"))).toBeInTheDocument()
  })

  it.each([
    [
      "a warning and suggestions",
      "Too guessable",
      ["Add a word", "Avoid years"],
      "Too guessable · Add a word · Avoid years",
    ],
    ["only a warning", "Too guessable", [], "Too guessable"],
    ["a warning without a suggestion list", "Too guessable", undefined, "Too guessable"],
    ["only suggestions", "", ["Add a word"], "· Add a word"],
  ])("composes password feedback from %s", async (_label, warning, suggestions, expected) => {
    passwordAnalysis.warning = warning
    passwordAnalysis.suggestions = suggestions
    mockBreachRange()
    await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })

    expect(await screen.findByText(expected)).toBeInTheDocument()
  })

  it("keeps the strength meter when the analyzer returns no feedback", async () => {
    passwordAnalysis.omitFeedback = true
    mockBreachRange()
    const { container } = await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })

    await waitFor(() => expect(strengthBar()).toHaveAttribute("aria-valuenow", "75"))
    expect(feedbackIcon(container)).toBeNull()
  })

  it("clears strength, feedback and the breach warning when the password is emptied", async () => {
    mockBreachRange(breachSuffixForPassword123)
    const { container } = await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })
    expect(await screen.findByText(tAuth("reset.pwnedWarning"))).toBeInTheDocument()
    expect(strengthBar()).toHaveAttribute("aria-valuenow")
    expect(feedbackIcon(container)).not.toBeNull()

    fireEvent.change(passwordInput(), { target: { value: "" } })

    await waitFor(() => {
      // An empty password gives the meter's row up.
      expect(strengthBar()).toBeNull()
      expect(screen.queryByText(tAuth("reset.pwnedWarning"))).not.toBeInTheDocument()
      expect(feedbackIcon(container)).toBeNull()
    })
  })

  it("drops the previous strength when a later analysis fails", async () => {
    mockBreachRange()
    const { container } = await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })
    expect(await screen.findByText("· Add another word")).toBeInTheDocument()

    passwordAnalysis.shouldThrow = true
    fireEvent.change(passwordInput(), { target: { value: "Password456!" } })

    await waitFor(() => {
      // The row keeps its place for the typed password but shows no level.
      expect(strengthBar()).not.toHaveAttribute("aria-valuenow")
      expect(strengthBar()?.parentElement).toHaveClass("invisible")
      expect(feedbackIcon(container)).toBeNull()
    })
  })

  it("analyses only the latest password typed within the debounce window", async () => {
    passwordAnalysis.deferred = true
    mockBreachRange()
    await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password1!" } })
    fireEvent.change(passwordInput(), { target: { value: "Password2!" } })
    await waitFor(() => expect(passwordAnalysis.pending.length).toBeGreaterThan(0))
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))

    expect(passwordAnalysis.pending).toHaveLength(1)
  })

  it.each(["resolve", "reject"] as const)(
    "ignores a superseded analysis that settles last (%s)",
    async (outcome) => {
      passwordAnalysis.deferred = true
      passwordAnalysis.suggestions = []
      mockBreachRange()
      await renderWithToken()

      fireEvent.change(passwordInput(), { target: { value: "Password1!" } })
      await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(1))
      fireEvent.change(passwordInput(), { target: { value: "Password2!" } })
      await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(2))

      await act(async () => {
        passwordAnalysis.pending[1]!.resolve({
          score: 4,
          feedback: { warning: "", suggestions: [] },
        })
      })
      expect(
        await screen.findByText(tAuth("register.passwordStrengthLevel.excellent"))
      ).toBeInTheDocument()

      await act(async () => {
        if (outcome === "resolve") {
          passwordAnalysis.pending[0]!.resolve({
            score: 0,
            feedback: { warning: "", suggestions: [] },
          })
        } else {
          passwordAnalysis.pending[0]!.reject(new Error("analysis unavailable"))
        }
      })

      expect(strengthBar()).toHaveAttribute("aria-valuenow", "100")
      expect(
        screen.getByText(tAuth("register.passwordStrengthLevel.excellent"))
      ).toBeInTheDocument()
    }
  )

  it("does not query the breach range when the page unmounts while hashing", async () => {
    let finishDigest!: (hash: ArrayBuffer) => void
    const digest = vi
      .spyOn(crypto.subtle, "digest")
      .mockImplementation(() => new Promise<ArrayBuffer>((resolve) => (finishDigest = resolve)))
    const fetchMock = mockBreachRange()
    const { unmount } = await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })
    await waitFor(() => expect(digest).toHaveBeenCalled())
    unmount()
    await act(async () => {
      finishDigest(new ArrayBuffer(20))
    })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("queries only the hash prefix and ignores a failed range response", async () => {
    const fetchMock = mockBreachRange(breachSuffixForPassword123, 503)
    await renderWithToken()

    fireEvent.change(passwordInput(), { target: { value: "Password123!" } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.pwnedpasswords.com/range/49EFE")
    expect(screen.queryByText(tAuth("reset.pwnedWarning"))).not.toBeInTheDocument()
  })

  it.each([
    ["null", null],
    ["a response without data", { response: {} }],
  ])("asks to try again later when the reset request rejects with %s", async (_label, error) => {
    vi.spyOn(api, "post").mockRejectedValueOnce(error)
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
  })

  it("does not send a reset request without a token", async () => {
    const post = vi.spyOn(api, "post")
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithRouter({ ui: ResetPassword, path: "/reset", initialPath: "/reset" })

    await fillMatchingPasswords(user)

    expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(post).not.toHaveBeenCalled()
  })

  it("reports Caps Lock from key down and key up on both fields", async () => {
    const modifierState = vi.spyOn(window.KeyboardEvent.prototype, "getModifierState")
    const capsOn = () => modifierState.mockImplementation((key) => key === "CapsLock")
    const capsOff = () => modifierState.mockImplementation(() => false)
    const capsWarning = () => screen.queryByText(tAuth("messages.capsLock"))
    await renderWithToken()

    for (const field of [passwordInput(), confirmInput()]) {
      capsOn()
      fireEvent.keyDown(field, { key: "a" })
      expect(capsWarning()).toBeInTheDocument()
      capsOff()
      fireEvent.keyDown(field, { key: "a" })
      expect(capsWarning()).not.toBeInTheDocument()
      capsOn()
      fireEvent.keyUp(field, { key: "a" })
      expect(capsWarning()).toBeInTheDocument()
      capsOff()
      fireEvent.keyUp(field, { key: "a" })
      expect(capsWarning()).not.toBeInTheDocument()
    }
  })

  it("starts the entrance hidden and offset when motion is allowed", async () => {
    await renderWithToken()

    const formView = motionView(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
    expect(formView).toHaveStyle({ opacity: "0" })
    expect(motionView(formView!.parentElement)).toHaveStyle({
      opacity: "0",
      transform: "translateY(20px)",
    })
  })

  it("renders every view in its final state under reduced motion", async () => {
    mockReducedMotion()
    server.use(http.post("*/password/reset", () => HttpResponse.json({ ok: true })))
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    const formView = motionView(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
    expect(formView).toHaveStyle({ opacity: "1" })
    expect(motionView(formView!.parentElement)).toHaveStyle({ opacity: "1", transform: "none" })

    await fillMatchingPasswords(user)

    const successView = motionView(await screen.findByText(tAuth("reset.successTitle")))
    expect(successView).toHaveStyle({ opacity: "1", transform: "none" })
  })

  it("starts the success view faded and scaled down when motion is allowed", async () => {
    server.use(http.post("*/password/reset", () => HttpResponse.json({ ok: true })))
    mockBreachRange()
    const user = userEvent.setup()
    await renderWithToken()

    await fillMatchingPasswords(user)

    const successView = (await screen.findByText(tAuth("reset.successTitle"))).closest(
      "[data-motion-initial]"
    )
    expect(successView).toHaveAttribute("data-motion-initial", '{"opacity":0,"scale":0.95}')
    expect(successView).toHaveAttribute("data-motion-animate", '{"opacity":1,"scale":1}')
  })

  it("scrubs a legacy path token and preserves it for retry", async () => {
    const payloads: unknown[] = []
    let attempts = 0
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        attempts += 1
        return attempts === 1
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderNestedResetRoute("/reset-password/nested-token")

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(router.state.location.pathname).toBe("/reset-password")
    expect(router.state.location.search).not.toHaveProperty("token")
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
    expect(screen.getByRole("button", { name: tAuth("reset.saveButton") })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    await screen.findByText(tAuth("reset.successTitle"))
    expect(payloads).toEqual([
      { password: "Password123!", token: "nested-token" },
      { password: "Password123!", token: "nested-token" },
    ])

    await act(() => router.history.back())
    expect(await screen.findByText("previous page")).toBeInTheDocument()
    await act(() => router.history.forward())
    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/reset-password")
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
  })

  it("flags the link as invalid once navigation drops the token", async () => {
    const router = await renderNestedResetRoute("/reset-password/nested-token")
    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(screen.queryByText(tAuth("reset.invalidLink"))).not.toBeInTheDocument()

    await act(() => router.navigate({ to: "/reset-password" }))

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
  })

  it("removes a query token from the URL while preserving other search parameters", async () => {
    const router = await renderQueryResetRoute("/reset?token=query-token&source=email")

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })

    expect(router.state.location.search).not.toHaveProperty("token")
    expect(router.state.location.search).toHaveProperty("source", "email")

    await act(() => router.history.back())
    expect(await screen.findByText("previous page")).toBeInTheDocument()
  })

  it("preserves a captured query token in router state across back and forward", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute("/previous")

    const resetMarker = `synthetic-${randomUUID()}`

    await act(() =>
      router.history.push(`/reset?token=${resetMarker}`, { preservedMarker: "keep-me" })
    )

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(router.state.location.search).not.toHaveProperty("token")
    expect(router.state.location.state).toMatchObject({ preservedMarker: "keep-me" })
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")

    await act(() => router.history.back())
    expect(await screen.findByText("previous page")).toBeInTheDocument()
    await act(() => router.history.forward())

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(router.state.location.search).not.toHaveProperty("token")
    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([{ password: "Password123!", token: resetMarker }])
  })

  it("allows retry after failure using the captured query token", async () => {
    const payloads: unknown[] = []
    let attempts = 0
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        attempts += 1
        return attempts === 1
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute("/reset?token=query-token")

    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
    expect(router.state.location.search).not.toHaveProperty("token")
    const submitButton = screen.getByRole("button", { name: tAuth("reset.saveButton") })
    expect(submitButton).toBeEnabled()
    await user.click(submitButton)

    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([
      { password: "Password123!", token: "query-token" },
      { password: "Password123!", token: "query-token" },
    ])
  })

  it("does not carry a captured token into a new tokenless entry at the same pathname", async () => {
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: Array<{ token: string }> = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push((await request.json()) as { token: string })
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`)
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))

    await act(() => router.history.push("/reset", {}))

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
    await fillMatchingPasswords(user)
    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(payloads).toEqual([])
  })

  it.each([
    ["plain", "", false],
    ["encoded slash and percent", "/%marker", true],
  ] as const)("submits newer token for %s paths", async (_label, suffix, encoded) => {
    const olderToken = `synthetic-${randomUUID()}${suffix}`
    const newerToken = `synthetic-${randomUUID()}${suffix}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    let finishOlderMigration!: () => void
    const olderMigration = new Promise<void>((resolve) => {
      finishOlderMigration = resolve
    })
    let olderMigrationStarted = false
    let interceptFirstNavigation = true
    let realNavigate: ResetTestRouter["navigate"] | undefined
    const user = userEvent.setup()
    const tokenPath = (token: string) =>
      `/reset-password/${encoded ? encodeURIComponent(token) : token}`
    const olderPath = tokenPath(olderToken)
    const router = await renderNestedResetRoute(olderPath, (candidate) => {
      realNavigate = candidate.navigate.bind(candidate)
      vi.spyOn(candidate, "navigate").mockImplementation((options) => {
        if (interceptFirstNavigation) {
          interceptFirstNavigation = false
          olderMigrationStarted = true
          return olderMigration
        }
        return realNavigate!(options)
      })
    })

    try {
      await waitFor(() => expect(olderMigrationStarted).toBe(true))
      expect(router.state.location.pathname).toBe(olderPath)

      await act(async () => {
        router.history.push(tokenPath(newerToken), {})
      })
      await waitFor(() => expect(router.state.location.pathname).toBe("/reset-password"))

      await act(async () => {
        finishOlderMigration()
        await olderMigration
      })
      expect(router.state.location.pathname).toBe("/reset-password")
      expect(payloads).toEqual([])

      await fillMatchingPasswords(user)

      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: "Password123!", token: newerToken }])
    } finally {
      await act(async () => {
        finishOlderMigration()
        await olderMigration
      })
    }
  })

  it("analyses strength in the resolved interface language", async () => {
    const selectedLanguage = window.__UE_SELECTED_LANG__
    passwordAnalysis.reportLocale = true
    passwordAnalysis.suggestions = []
    mockBreachRange()
    window.__UE_SELECTED_LANG__ = "ru"
    try {
      await renderWithToken()
      fireEvent.change(passwordInput(), { target: { value: "Password123!" } })

      expect(await screen.findByText("locale:ru")).toBeInTheDocument()
    } finally {
      if (selectedLanguage === undefined) delete window.__UE_SELECTED_LANG__
      else window.__UE_SELECTED_LANG__ = selectedLanguage
    }
  })

  it("expires a captured legacy token before submit even while the form remains mounted", async () => {
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`)
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    await user.type(passwordInput(), "Password123!")
    await user.type(confirmInput(), "Password123!")

    clock.mockReturnValue(now + 45 * 60 * 1000 + 1)
    await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(payloads).toEqual([])
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
  })

  it.each(["query", "path", "router state"] as const)(
    "refuses an expired %s legacy token when URL replacement rejects",
    async (source) => {
      const resetMarker = "synthetic-" + randomUUID()
      const payloads: unknown[] = []
      server.use(
        http.post("*/password/reset", async ({ request }) => {
          payloads.push(await request.json())
          return HttpResponse.json({ ok: true })
        })
      )
      mockBreachRange()
      const now = 1_800_000_000_000
      const clock = vi.spyOn(Date, "now").mockReturnValue(now)
      const user = userEvent.setup()
      let replacementStarted = false
      const rejectReplacement = (router: ResetTestRouterControls) => {
        vi.spyOn(router, "navigate").mockImplementation(() => {
          replacementStarted = true
          return Promise.reject(new Error("legacy URL replacement rejected"))
        })
      }
      const router =
        source === "path"
          ? await renderNestedResetRoute("/reset-password/" + resetMarker, rejectReplacement)
          : await renderQueryResetRoute(
              source === "query" ? "/reset?token=" + resetMarker : "/previous",
              (candidate) => {
                rejectReplacement(candidate)
                if (source === "router state") {
                  candidate.history.push("/reset", { resetPasswordToken: resetMarker })
                }
              }
            )

      try {
        await waitFor(() => expect(replacementStarted).toBe(true))
        await screen.findByRole("button", { name: tAuth("reset.saveButton") })
        if (source === "query") {
          expect(router.state.location.search).toHaveProperty("token", resetMarker)
        } else if (source === "path") {
          expect(router.state.location.pathname).toBe("/reset-password/" + resetMarker)
        } else {
          expect(router.state.location.state).toHaveProperty("resetPasswordToken", resetMarker)
        }
        await user.type(passwordInput(), "Password123!")
        await user.type(confirmInput(), "Password123!")

        clock.mockReturnValue(now + 45 * 60 * 1000 + 1)
        await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

        expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
        expect(payloads).toEqual([])
      } finally {
        clock.mockRestore()
      }
    }
  )

  it("refuses an expired legacy query token while URL replacement remains pending", async () => {
    const resetMarker = "synthetic-" + randomUUID()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    let replacementStarted = false
    let finishReplacement: (() => void) | undefined
    const pendingReplacement = new Promise<void>((resolve) => {
      finishReplacement = resolve
    })
    const user = userEvent.setup()
    const router = await renderQueryResetRoute("/reset?token=" + resetMarker, (candidate) => {
      vi.spyOn(candidate, "navigate").mockImplementation(() => {
        replacementStarted = true
        return pendingReplacement
      })
    })

    try {
      await waitFor(() => expect(replacementStarted).toBe(true))
      expect(router.state.location.search).toHaveProperty("token", resetMarker)
      await screen.findByRole("button", { name: tAuth("reset.saveButton") })
      await user.type(passwordInput(), "Password123!")
      await user.type(confirmInput(), "Password123!")

      clock.mockReturnValue(now + 45 * 60 * 1000 + 1)
      await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      await act(async () => {
        finishReplacement?.()
        await pendingReplacement
      })
      clock.mockRestore()
    }
  })

  it("keeps a legacy query token usable through StrictMode effect replay", async () => {
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`, undefined, true)

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    await fillMatchingPasswords(user)

    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([{ password: "Password123!", token: resetMarker }])
  })

  it("does not cache a legacy token when its pending migration resolves after unmount", async () => {
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    let finishReplacement: (() => void) | undefined
    let replacementStarted = false
    let replacementOptions: ResetNavigateOptions | undefined
    let realNavigate: ResetTestRouter["navigate"] | undefined
    const pendingReplacement = new Promise<void>((resolve) => {
      finishReplacement = resolve
    })
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`, (candidate) => {
      realNavigate = candidate.navigate.bind(candidate)
      vi.spyOn(candidate, "navigate").mockImplementation((options) => {
        replacementOptions = options
        replacementStarted = true
        return pendingReplacement
      })
    })

    try {
      await waitFor(() => expect(replacementStarted).toBe(true))
      await screen.findByRole("button", { name: tAuth("reset.saveButton") })
      expect(router.state.location.search).toHaveProperty("token", resetMarker)
      expect(replacementOptions).toBeDefined()
      expect(realNavigate).toBeDefined()

      const previousNavigation = { ...replacementOptions!, to: "/previous" } as ResetNavigateOptions
      await act(async () => {
        await realNavigate!(previousNavigation)
      })
      expect(await screen.findByText("previous page")).toBeInTheDocument()
      expect(router.state.location.pathname).toBe("/previous")

      const lateReplacement = { ...replacementOptions!, to: "/reset" } as ResetNavigateOptions
      await act(async () => {
        await realNavigate!(lateReplacement)
      })
      expect(router.state.location.pathname).toBe("/reset")
      expect(router.state.location.search).not.toHaveProperty("token")

      await act(async () => {
        finishReplacement?.()
        await pendingReplacement
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
      await fillMatchingPasswords(user)
      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(screen.queryByText(tAuth("reset.successTitle"))).not.toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      finishReplacement?.()
      await pendingReplacement
    }
  })

  it("does not apply a delayed scrub result to a replacement tokenless entry", async () => {
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    let superseded = false
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`, (candidate) => {
      candidate.history.subscribe(({ action, location }) => {
        if (
          superseded ||
          action.type !== "REPLACE" ||
          location.pathname !== "/reset" ||
          new URLSearchParams(location.search).has("token")
        ) {
          return
        }
        superseded = true
        candidate.history.replace("/reset", {})
      })
    })

    await waitFor(() => expect(superseded).toBe(true))
    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(router.state.location.search).not.toHaveProperty("token")
    expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
    await fillMatchingPasswords(user)
    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(payloads).toEqual([])
  })

  it("bounds the pruning timer when an older cached token has a future mocked expiry", async () => {
    const firstMarker = `synthetic-${randomUUID()}`
    const futureNow = Date.now() + 100 * 24 * 60 * 60 * 1000
    const clock = vi.spyOn(Date, "now").mockReturnValue(futureNow)
    try {
      const firstRouter = await renderQueryResetRoute(`/reset?token=${firstMarker}`)
      await waitFor(() => expect(firstRouter.state.location.search).not.toHaveProperty("token"))
    } finally {
      cleanup()
      clock.mockRestore()
    }

    const timeoutSpy = vi.spyOn(window, "setTimeout")
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`)

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    await fillMatchingPasswords(user)
    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([{ password: "Password123!", token: resetMarker }])

    const delays = timeoutSpy.mock.calls.map(([, delay]) => delay ?? 0)
    expect(delays).toContain(2_147_483_647)
    expect(delays.every((delay) => delay <= 2_147_483_647)).toBe(true)
  })

  it("does not cache a committed legacy replacement after unmount before navigation settles", async () => {
    const resetMarker = `synthetic-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    let finishReplacement: (() => void) | undefined
    let replacementStarted = false
    let replacementOptions: ResetNavigateOptions | undefined
    let realNavigate: ResetTestRouter["navigate"] | undefined
    const pendingReplacement = new Promise<void>((resolve) => {
      finishReplacement = resolve
    })
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset?token=${resetMarker}`, (candidate) => {
      realNavigate = candidate.navigate.bind(candidate)
      vi.spyOn(candidate, "navigate").mockImplementation((options) => {
        replacementOptions = options
        replacementStarted = true
        return pendingReplacement
      })
    })

    try {
      await waitFor(() => expect(replacementStarted).toBe(true))
      await screen.findByRole("button", { name: tAuth("reset.saveButton") })
      expect(replacementOptions).toBeDefined()
      expect(realNavigate).toBeDefined()
      const committedReplacement = { ...replacementOptions!, to: "/reset" } as ResetNavigateOptions
      await act(async () => {
        await realNavigate!(committedReplacement)
      })
      expect(router.state.location.search).not.toHaveProperty("token")

      cleanup()
      await act(async () => {
        finishReplacement?.()
        await pendingReplacement
      })
      render(<RouterProvider router={router} />)

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(router.state.location.search).not.toHaveProperty("token")
      expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
      await fillMatchingPasswords(user)
      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(screen.queryByText(tAuth("reset.successTitle"))).not.toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      finishReplacement?.()
      await pendingReplacement
    }
  })
  it.each([
    { label: "plain", key: "legacy-token", strictMode: false },
    { label: "encoded under StrictMode", key: "%6cegacy%2Dtoken", strictMode: true },
  ])("captures a $label transit token and preserves retry", async ({ key, strictMode }) => {
    const token = `transit-${randomUUID()}/+%&token=not-the-canonical-token`
    const payloads: unknown[] = []
    let attempts = 0
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        attempts += 1
        return attempts === 1
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(
      `/reset?source=email#tab=security&${key}=${encodeURIComponent(token)}`,
      undefined,
      strictMode
    )

    try {
      await waitFor(() => expect(router.state.location.hash).toBe("tab=security"))
      expect(router.state.location.search).toHaveProperty("source", "email")
      expect(router.history.location.state.__TSR_index).toBe(1)
      expect(JSON.stringify(router.state.location.state)).not.toContain(token)
      expect(payloads).toEqual([])

      await fillMatchingPasswords(user)
      expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
      expect(router.state.location.hash).toBe("tab=security")

      await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([
        { password: "Password123!", token },
        { password: "Password123!", token },
      ])
    } finally {
      cleanup()
      router.history.destroy()
    }
  })

  it.each(["empty", "duplicate", "empty-first"] as const)(
    "scrubs %s transit fields without submitting a token",
    async (kind) => {
      const token = `malformed-${randomUUID()}`
      const fragment =
        kind === "empty"
          ? "legacy-token="
          : kind === "duplicate"
            ? `legacy-token=${token}&%6cegacy%2Dtoken=${token}`
            : `legacy-token=&legacy-token=${token}`
      const post = vi.spyOn(api, "post")
      mockBreachRange()
      const user = userEvent.setup()
      const router = await renderQueryResetRoute(`/reset?source=email#${fragment}&tab=security`)

      try {
        await waitFor(() => expect(router.state.location.hash).toBe("tab=security"))
        expect(router.state.location.search).toHaveProperty("source", "email")
        expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
        expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()

        await fillMatchingPasswords(user)
        expect(post).not.toHaveBeenCalled()
        expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      } finally {
        cleanup()
        router.history.destroy()
      }
    }
  )

  it("prefers the canonical fragment when a valid legacy token is also present", async () => {
    const canonical = `canonical-${randomUUID()}`
    const transit = `transit-${randomUUID()}`
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(
      `/reset?source=email#token=${canonical}&legacy-token=${transit}&tab=security`
    )

    try {
      await waitFor(() =>
        expect(router.state.location.hash).toBe(`token=${canonical}&tab=security`)
      )
      expect(router.state.location.search).toHaveProperty("source", "email")
      expect(JSON.stringify(router.state.location.state)).not.toContain(transit)

      await fillMatchingPasswords(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      await waitFor(() => expect(router.state.location.hash).toBe("tab=security"))
      expect(payloads).toEqual([{ password: "Password123!", token: canonical }])
    } finally {
      cleanup()
      router.history.destroy()
    }
  })

  it("preserves canonical reload and retry while scrubbing malformed transit", async () => {
    const canonical = `canonical-${randomUUID()}`
    const transit = `ignored-${randomUUID()}`
    const payloads: unknown[] = []
    let attempts = 0
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        attempts += 1
        return attempts === 1
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({ ok: true })
      })
    )
    mockBreachRange()
    const user = userEvent.setup()
    let router = await renderQueryResetRoute(
      `/reset#legacy-token=${transit}&token=${canonical}&%6cegacy%2Dtoken=${transit}&tab=security`
    )

    try {
      const canonicalHash = `token=${canonical}&tab=security`
      await waitFor(() => expect(router.state.location.hash).toBe(canonicalHash))
      expect(JSON.stringify(router.state.location.state)).not.toContain(canonical)
      expect(JSON.stringify(router.state.location.state)).not.toContain(transit)

      await fillMatchingPasswords(user)
      expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
      expect(router.state.location.hash).toBe(canonicalHash)

      const restoredPath = router.state.location.href
      cleanup()
      router.history.destroy()
      router = await renderQueryResetRoute(restoredPath)
      await screen.findByRole("button", { name: tAuth("reset.saveButton") })
      expect(router.state.location.hash).toBe(canonicalHash)

      await fillMatchingPasswords(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      await waitFor(() => expect(router.state.location.hash).toBe("tab=security"))
      expect(payloads).toEqual([
        { password: "Password123!", token: canonical },
        { password: "Password123!", token: canonical },
      ])
    } finally {
      cleanup()
      router.history.destroy()
    }
  })

  it.each([
    { source: "query", anchor: "reset-password-input", expected: "reset-password-input" },
    { source: "query", anchor: "reset%2Dpassword-input", expected: "reset-password-input" },
    {
      source: "transit",
      anchor: "tab=two%20words&reset-password-input",
      expected: "tab=two words&reset-password-input",
    },
    {
      source: "transit",
      anchor: "tab=two+words&reset%2Dpassword-input",
      expected: "tab=two+words&reset-password-input",
    },
    {
      source: "transit",
      anchor: "tab=x&?legacy-token=keep",
      expected: "tab=x&?legacy-token=keep",
    },
  ])("preserves $source parsed navigation anchor $anchor", async ({ source, anchor, expected }) => {
    const token = `anchor-${randomUUID()}`
    const post = vi.spyOn(api, "post")
    const target =
      source === "query"
        ? `/reset?token=${token}#${anchor}`
        : `/reset#${anchor}&%6cegacy%2Dtoken=${token}`
    const router = await renderQueryResetRoute(target)

    try {
      await waitFor(() => expect(router.state.location.hash).toBe(expected))
      expect(router.state.location.search).not.toHaveProperty("token")
      expect(JSON.stringify(router.state.location.state)).not.toContain(token)
      expect(post).not.toHaveBeenCalled()
    } finally {
      cleanup()
      router.history.destroy()
    }
  })

  it.each(["token", "legacy-token"] as const)(
    "does not promote a literal ?%s key after removing transit",
    async (key) => {
      const token = `transit-${randomUUID()}`
      const unrelated = `anchor-${randomUUID()}`
      const payloads: unknown[] = []
      server.use(
        http.post("*/password/reset", async ({ request }) => {
          payloads.push(await request.json())
          return HttpResponse.json({ ok: true })
        })
      )
      mockBreachRange()
      const user = userEvent.setup()
      const router = await renderQueryResetRoute(
        `/reset#legacy-token=${token}&?${key}=${unrelated}`
      )

      try {
        await waitFor(() => expect(router.state.location.hash).toBe(`&?${key}=${unrelated}`))
        const fragment = new URLSearchParams(router.state.location.hash)
        expect(fragment.has("token")).toBe(false)
        expect(fragment.has("legacy-token")).toBe(false)
        expect(payloads).toEqual([])

        await fillMatchingPasswords(user)
        expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
        expect(payloads).toEqual([{ password: "Password123!", token }])
      } finally {
        cleanup()
        router.history.destroy()
      }
    }
  )

  it.each(["leading", "later"] as const)(
    "does not reinterpret a %s literal hash as a transit field",
    async (position) => {
      const token = `literal-${randomUUID()}`
      const hash =
        position === "leading" ? `#legacy-token=${token}` : `tab=x&#legacy-token=${token}`
      const post = vi.spyOn(api, "post")
      let navigationCalls = 0
      const router = await renderQueryResetRoute(`/reset#${hash}`, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation(async () => {
          navigationCalls += 1
        })
      })

      try {
        expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
        expect(router.state.location.hash).toBe(hash)
        expect(navigationCalls).toBe(0)
        expect(post).not.toHaveBeenCalled()
      } finally {
        cleanup()
        router.history.destroy()
      }
    }
  )

  it("refuses a captured transit token at its original 45-minute deadline", async () => {
    const token = `expiry-${randomUUID()}`
    const post = vi.spyOn(api, "post")
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset#legacy-token=${token}`)

    try {
      await waitFor(() => expect(router.state.location.hash).toBe(""))
      await user.type(passwordInput(), "Password123!")
      await user.type(confirmInput(), "Password123!")

      clock.mockReturnValue(now + 45 * 60 * 1000)
      await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(post).not.toHaveBeenCalled()
    } finally {
      cleanup()
      router.history.destroy()
      clock.mockRestore()
    }
  })

  it("does not submit a captured token after a replacement retains malformed transit", async () => {
    const token = `replacement-${randomUUID()}`
    const post = vi.spyOn(api, "post")
    const navigationOptions: ResetNavigateOptions[] = []
    const pending: Promise<void>[] = []
    const finish: Array<() => void> = []
    mockBreachRange()
    const user = userEvent.setup()
    const router = await renderQueryResetRoute(`/reset#legacy-token=${token}`, (candidate) => {
      vi.spyOn(candidate, "navigate").mockImplementation((options) => {
        navigationOptions.push(options)
        const promise = new Promise<void>((resolve) => finish.push(resolve))
        pending.push(promise)
        return promise
      })
    })

    try {
      await waitFor(() => expect(navigationOptions.length).toBe(1))
      const sourceState = { ...router.history.location.state }
      const sourceKey = sourceState.__TSR_key ?? sourceState.key
      const updater = navigationOptions[0]?.state
      if (typeof updater !== "function") throw new Error("Missing transit state updater")
      const replacementState = updater(sourceState) as Record<string, unknown>
      expect(typeof replacementState.__resetPasswordMigration).toBe("string")

      await act(async () => {
        router.history.replace(`/reset#legacy-token=&%6cegacy%2Dtoken=${token}`, replacementState)
      })
      await waitFor(() => expect(navigationOptions.length).toBe(2))
      expect(router.history.location.state.__TSR_index).toBe(sourceState.__TSR_index)
      expect(router.history.location.state.__TSR_key ?? router.history.location.state.key).not.toBe(
        sourceKey
      )
      expect(new URLSearchParams(router.state.location.hash).has("legacy-token")).toBe(true)
      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()

      await fillMatchingPasswords(user)
      expect(post).not.toHaveBeenCalled()

      await act(async () => {
        for (const complete of finish) complete()
        await Promise.all(pending)
      })
      expect(navigationOptions.length).toBe(2)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(post).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await act(async () => {
        for (const complete of finish) complete()
        await Promise.all(pending)
      })
      router.history.destroy()
    }
  })
})

it("names the confirmation visibility actions distinctly in Russian", async () => {
  const selectedLanguage = window.__UE_SELECTED_LANG__
  window.__UE_SELECTED_LANG__ = "ru"
  try {
    const user = userEvent.setup()
    await renderWithToken()
    const password = screen.getByRole("button", { name: "Показать пароль" })
    const confirmation = screen.getByRole("button", {
      name: "Показать подтверждение пароля",
    })
    await user.click(confirmation)
    expect(confirmation).toHaveAccessibleName("Скрыть подтверждение пароля")
    expect(password).toHaveAccessibleName("Показать пароль")
  } finally {
    cleanup()
    await i18n.changeLanguage("en")
    if (selectedLanguage === undefined) delete window.__UE_SELECTED_LANG__
    else window.__UE_SELECTED_LANG__ = selectedLanguage
  }
})

describe("reset password validation locale regression", () => {
  it("renders password validation in the active Russian language provider", async () => {
    const selectedLanguage = window.__UE_SELECTED_LANG__
    window.__UE_SELECTED_LANG__ = "ru"
    try {
      const user = userEvent.setup()
      await renderWithToken()
      const password = document.querySelector<HTMLInputElement>("#reset-password-input")!
      await user.type(password, "short")
      await user.tab()
      await waitFor(() => expect(password).toHaveAttribute("aria-invalid", "true"))
      expect(password.getAttribute("aria-describedby")).toBe(
        "reset-password-hint reset-password-error"
      )
      expect(document.getElementById("reset-password-hint")?.textContent).toBe(
        "Не менее 12 символов: заглавные и строчные буквы, цифра и спецсимвол. Простые и утёкшие пароли не принимаются."
      )
      expect(document.getElementById("reset-password-error")?.textContent).toBe(
        "Пароль должен содержать не менее 12 символов"
      )
    } finally {
      cleanup()
      await i18n.changeLanguage("en")
      if (selectedLanguage === undefined) delete window.__UE_SELECTED_LANG__
      else window.__UE_SELECTED_LANG__ = selectedLanguage
    }
  })
})
