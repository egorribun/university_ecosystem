import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { afterEach, describe, expect, it, vi } from "vitest"
import { axe } from "jest-axe"

import ForgotPassword from "../ForgotPassword"
import i18n from "../../i18n/config"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"

const tAuth = (key: string, options: Record<string, unknown> = {}) => i18n.t(`auth:${key}`, options)

const startsWithText = (text: string) => (content: string) => content.startsWith(text)

const renderForgot = async () => {
  const result = await renderWithRouter({
    ui: ForgotPassword,
    path: "/forgot-password",
    initialPath: "/forgot-password",
    // This is a public form; mounting the real AuthProvider only starts an
    // unrelated `/users/me` request and can race form assertions in jsdom.
    authProvider: false,
  })
  // React Hook Form performs an asynchronous initial validation pass. Flush
  // it before callers begin assertions so the update is inside act().
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  return result
}

const renderForgotInLanguage = async (language: "en" | "ru") => {
  localStorage.setItem("ue:language", language)
  window.__UE_SELECTED_LANG__ = language
  await i18n.changeLanguage(language)
  return renderForgot()
}

const toPlainText = (markup: string) => {
  const template = document.createElement("template")
  template.innerHTML = markup
  return template.content.textContent ?? ""
}

describe("ForgotPassword page", () => {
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
      const { container } = await renderForgot()
      const entrance = container.querySelector("[data-auth-entrance]")
      expect(entrance?.getAttribute("style") ?? "").not.toMatch(/opacity:\s*0|translate/i)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it("shows validation message for malformed email", async () => {
    const user = userEvent.setup()
    await renderForgot()

    const emailInput = screen.getByLabelText(startsWithText(tAuth("fields.email")))
    await user.type(emailInput, "invalid")
    await user.tab()

    const error = screen.getByText(tAuth("messages.invalidEmail"))
    expect(error).toBeInTheDocument()
    expect(error).toHaveAttribute("role", "alert")
    expect(emailInput).toHaveAttribute("aria-describedby", error.id)
    expect(emailInput.closest("form")).toHaveAttribute("autocomplete", "on")
    expect(emailInput.closest("form")).toHaveAttribute("novalidate")
    expect(screen.getByRole("button", { name: tAuth("forgot.sendLink") })).toBeDisabled()
  })

  it("confirms submission and starts cooldown", async () => {
    const user = userEvent.setup()
    await renderForgot()

    await user.type(
      screen.getByLabelText(startsWithText(tAuth("fields.email"))),
      "user@example.com"
    )
    await user.click(screen.getByRole("button", { name: tAuth("forgot.sendLink") }))

    const successText = toPlainText(tAuth("forgot.success", { email: "user@example.com" }))
    const successMessages = await screen.findAllByText(
      (_, element) => element?.textContent?.includes(successText) ?? false
    )
    expect(successMessages.length).toBeGreaterThan(0)
    const retryButton = screen.getByRole("button", {
      name: startsWithText(tAuth("forgot.enterAnother")),
    })
    expect(retryButton).toBeDisabled()
    expect(retryButton.textContent).toMatch(/\d+s/)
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
      const { container } = await renderForgot()
      await user.type(
        screen.getByLabelText(startsWithText(tAuth("fields.email"))),
        "user@example.com"
      )
      await user.click(screen.getByRole("button", { name: tAuth("forgot.sendLink") }))

      await screen.findByText(tAuth("forgot.successSent"))
      expect(
        container.querySelector("[data-auth-view='success']")?.getAttribute("style") ?? ""
      ).not.toMatch(/opacity:\s*0|scale/i)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it("offers and applies a corrected email domain", async () => {
    const user = userEvent.setup()
    await renderForgot()

    const emailInput = screen.getByLabelText(startsWithText(tAuth("fields.email")))
    fireEvent.blur(emailInput)
    expect(screen.queryByText(/gmail\.com/i)).not.toBeInTheDocument()
    await user.type(emailInput, "user@gmial.com")
    await user.tab()

    const suggestion = tAuth("messages.emailSuggestion", { suggestion: "user@gmail.com" })
    expect(await screen.findByText(suggestion)).toBeInTheDocument()
    await user.click(screen.getByText(suggestion))
    expect(emailInput).toHaveValue("user@gmail.com")
    expect(screen.queryByText(suggestion)).not.toBeInTheDocument()
  })

  it("shows the email suggestion without an entrance transform under reduced motion", async () => {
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
      const { container } = await renderForgot()
      const emailInput = screen.getByLabelText(startsWithText(tAuth("fields.email")))
      await user.type(emailInput, "user@gmial.com")
      await user.tab()

      await screen.findByText(tAuth("messages.emailSuggestion", { suggestion: "user@gmail.com" }))
      const suggestionMotion = container.querySelector("[data-testid='email-suggestion-motion']")
      expect(suggestionMotion?.getAttribute("style") ?? "").not.toMatch(/opacity:\s*0|translate/i)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it("reports an operational failure generically and permits a successful retry", async () => {
    let requestCount = 0
    server.use(
      http.post("*/password/forgot", () => {
        requestCount += 1
        return requestCount === 1
          ? HttpResponse.json({ detail: "temporary failure" }, { status: 500 })
          : HttpResponse.json({ ok: true })
      })
    )
    const user = userEvent.setup()
    await renderForgot()

    const emailInput = screen.getByLabelText(startsWithText(tAuth("fields.email")))
    await user.type(emailInput, "user@example.com")
    const sendButton = screen.getByRole("button", { name: tAuth("forgot.sendLink") })
    await user.click(sendButton)

    const failureAlert = await screen.findByRole("alert")
    expect(failureAlert).toHaveTextContent(i18n.t("common:errors.generic"))
    expect(emailInput).toHaveValue("user@example.com")
    expect(screen.queryByText(tAuth("forgot.successSent"))).not.toBeInTheDocument()
    expect(sendButton).toBeEnabled()

    await user.click(sendButton)
    expect(await screen.findByText(tAuth("forgot.successSent"))).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(requestCount).toBe(2)
  })

  it("reports a rate limit at once, with the wait, instead of waiting silently", async () => {
    let requestCount = 0
    server.use(
      http.post("*/password/forgot", () => {
        requestCount += 1
        return HttpResponse.json(
          { detail: "rate limited" },
          { status: 429, headers: { "Retry-After": "30" } }
        )
      })
    )
    const user = userEvent.setup()
    await renderForgot()

    const emailInput = screen.getByLabelText(startsWithText(tAuth("fields.email")))
    await user.type(emailInput, "user@example.com")
    const sendButton = screen.getByRole("button", { name: tAuth("forgot.sendLink") })
    await user.click(sendButton)

    // The same words for every address: nothing says whether an account exists.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      tAuth("messages.rateLimitedRetry", {
        duration: tAuth("login.duration.seconds", { count: 30 }),
      })
    )
    expect(sendButton).toBeEnabled()
    // The client does not retry the 429 behind the Retry-After window.
    expect(requestCount).toBe(1)
  })

  it("resets the request form after the resend cooldown expires", async () => {
    vi.useFakeTimers()
    try {
      await renderForgot()

      const emailInput = screen.getByLabelText(startsWithText(tAuth("fields.email")))
      await act(async () => {
        fireEvent.change(emailInput, { target: { value: "user@example.com" } })
        fireEvent.blur(emailInput)
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: tAuth("forgot.sendLink") }))
        await Promise.resolve()
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(1)
      })

      const retryButton = screen.getByRole("button", {
        name: startsWithText(tAuth("forgot.enterAnother")),
      })
      expect(retryButton).toBeDisabled()

      act(() => {
        vi.advanceTimersByTime(30_000)
      })

      expect(retryButton).toBeEnabled()
      expect(retryButton).not.toHaveTextContent("(0s)")
      await act(async () => {
        fireEvent.click(retryButton)
      })

      expect(screen.getByLabelText(startsWithText(tAuth("fields.email")))).toHaveValue("")
      expect(screen.getByRole("button", { name: tAuth("forgot.sendLink") })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it("is accessible for assistive technologies", async () => {
    const { container } = await renderForgot()
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})

describe("ForgotPassword behaviour details", () => {
  const emailInput = () => screen.getByLabelText(startsWithText(tAuth("fields.email")))
  const sendButton = () => screen.getByRole("button", { name: tAuth("forgot.sendLink") })
  const retryButton = () =>
    screen.getByRole("button", { name: startsWithText(tAuth("forgot.enterAnother")) })
  const motionView = (element: Element | null) => element?.closest("[style]") ?? null
  const suggestionText = (suggestion: string) => tAuth("messages.emailSuggestion", { suggestion })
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
  // Synchronous events keep these helpers usable under fake timers.
  const changeEmail = async (email: string, { blur = false } = {}) => {
    await act(async () => {
      fireEvent.change(emailInput(), { target: { value: email } })
      if (blur) fireEvent.blur(emailInput())
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const clickSend = async () => {
    await act(async () => {
      fireEvent.click(sendButton())
      await Promise.resolve()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1)
    })
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("sends only the entered address to the reset endpoint", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/forgot", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "user@example.com")
    await user.click(sendButton())

    await screen.findByText(tAuth("forgot.successSent"))
    expect(payloads).toEqual([{ email: "user@example.com" }])
  })

  it("explains the request before it is sent and shows no hint for a valid address", async () => {
    const user = userEvent.setup()
    await renderForgot()

    expect(screen.getByText(tAuth("forgot.subtitle"))).toBeInTheDocument()
    expect(screen.queryByText(tAuth("forgot.successSent"))).not.toBeInTheDocument()

    await user.type(emailInput(), "user@example.com")
    expect(emailInput()).toHaveAttribute("aria-invalid", "false")
    expect(emailInput()).not.toHaveAttribute("aria-describedby")
    expect(sendButton()).toBeEnabled()
  })

  it("validates the address while it is typed", async () => {
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "invalid")

    expect(screen.getByText(tAuth("messages.invalidEmail"))).toBeInTheDocument()
    expect(emailInput()).toHaveFocus()
  })

  it("validates an untouched address when the field loses focus", async () => {
    await renderForgot()

    await act(async () => {
      fireEvent.blur(emailInput())
    })

    expect(await screen.findByText(tAuth("messages.invalidEmail"))).toBeInTheDocument()
  })

  it("keeps the offered correction when the address is cleared", async () => {
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "user@gmial.com")
    await user.tab()
    expect(await screen.findByText(suggestionText("user@gmail.com"))).toBeInTheDocument()

    await user.clear(emailInput())
    await user.tab()

    expect(screen.getByText(suggestionText("user@gmail.com"))).toBeInTheDocument()
  })

  it("re-validates the address when a suggested correction is applied", async () => {
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "user@gmail.c")
    await user.tab()
    expect(screen.getByText(tAuth("messages.invalidEmail"))).toBeInTheDocument()

    await user.click(await screen.findByText(suggestionText("user@gmail.com")))

    expect(emailInput()).toHaveValue("user@gmail.com")
    await waitFor(() =>
      expect(screen.queryByText(tAuth("messages.invalidEmail"))).not.toBeInTheDocument()
    )
    expect(sendButton()).toBeEnabled()
  })

  it("locks the address while the request is in flight", async () => {
    let finish!: () => void
    server.use(
      http.post(
        "*/password/forgot",
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve(HttpResponse.json({ ok: true }))
          })
      )
    )
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "user@example.com")
    await user.click(sendButton())

    await waitFor(() => expect(emailInput()).toBeDisabled())
    await act(async () => finish())
    expect(await screen.findByText(tAuth("forgot.successSent"))).toBeInTheDocument()
  })

  it("keeps the offered correction out of reach while the request is in flight", async () => {
    let finish!: () => void
    server.use(
      http.post(
        "*/password/forgot",
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve(HttpResponse.json({ ok: true }))
          })
      )
    )
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "user@gmial.com")
    await user.tab()
    const correction = await screen.findByRole("button", {
      name: suggestionText("user@gmail.com"),
    })
    expect(correction).toBeEnabled()
    await user.click(sendButton())

    await waitFor(() => expect(emailInput()).toBeDisabled())
    expect(correction).toBeDisabled()
    await user.click(correction)
    await act(async () => finish())

    // The confirmation names the address the link was asked for.
    expect(await screen.findByText("user@gmial.com")).toBeInTheDocument()
  })

  it("confirms the request with the highlighted address and a way back to sign in", async () => {
    const user = userEvent.setup()
    await renderForgot()

    await user.type(emailInput(), "user@example.com")
    await user.click(sendButton())

    const address = await screen.findByText("user@example.com")
    expect(address).toHaveClass("font-semibold", "text-text-primary")
    expect(address.parentElement).toHaveTextContent(
      toPlainText(tAuth("forgot.success", { email: "user@example.com" }))
    )
    const hint = screen.getByText(tAuth("forgot.successHint"))
    expect(hint).toHaveClass("text-text-secondary")
    expect(hint).not.toHaveClass("opacity-strong")
    expect(screen.getByRole("link", { name: tAuth("actions.backToLogin") })).toBeInTheDocument()
    expect(screen.queryByText(tAuth("forgot.subtitle"))).not.toBeInTheDocument()
  })

  it("moves focus to the screen title when the result replaces the form and back", async () => {
    vi.useFakeTimers()
    await renderForgot()
    await changeEmail("user@example.com", { blur: true })
    await clickSend()

    const heading = screen.getByRole("heading", { level: 1, name: tAuth("forgot.title") })
    expect(heading).toHaveFocus()
    heading.blur()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    await act(async () => {
      fireEvent.click(retryButton())
    })

    expect(heading).toHaveFocus()
  })

  it("counts the resend cooldown down one second at a time", async () => {
    vi.useFakeTimers()
    await renderForgot()
    await changeEmail("user@example.com")
    await clickSend()

    expect(retryButton()).toHaveTextContent(/\(30s\)$/)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(retryButton()).toHaveTextContent(/\(29s\)$/)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(retryButton()).toHaveTextContent(/\(28s\)$/)

    act(() => {
      vi.advanceTimersByTime(28_000)
    })
    expect(retryButton()).toBeEnabled()
    expect(retryButton()).toHaveAccessibleName(tAuth("forgot.enterAnother"))
  })

  it.each([
    ["en", "(30s)", "(29s)"],
    ["ru", "(30 с)", "(29 с)"],
  ] as const)(
    "keeps the %s cooldown suffix localized as the timer counts down",
    async (language, initialSuffix, nextSuffix) => {
      const previousStoredLanguage = localStorage.getItem("ue:language")
      const previousSelectedLanguage = window.__UE_SELECTED_LANG__
      const previousI18nLanguage = i18n.language
      const previousDocumentLanguage = document.documentElement.getAttribute("lang")
      const previousDocumentDirection = document.documentElement.getAttribute("dir")
      const previousBodyDirection = document.body.getAttribute("dir")
      const previousLanguageCookie = document.cookie
        .split(";")
        .map((cookie) => cookie.trim())
        .find((cookie) => cookie.startsWith("ue:language="))
      let unmount: (() => void) | undefined

      try {
        const rendered = await renderForgotInLanguage(language)
        unmount = rendered.unmount
        vi.useFakeTimers()
        await changeEmail("user@example.com")
        await clickSend()

        const retryLabel = tAuth("forgot.enterAnother")
        expect(retryButton()).toHaveTextContent(`${retryLabel} ${initialSuffix}`)
        act(() => {
          vi.advanceTimersByTime(1000)
        })
        expect(retryButton()).toHaveTextContent(`${retryLabel} ${nextSuffix}`)
      } finally {
        unmount?.()
        vi.useRealTimers()
        await i18n.changeLanguage(previousI18nLanguage)
        if (previousStoredLanguage === null) {
          localStorage.removeItem("ue:language")
        } else {
          localStorage.setItem("ue:language", previousStoredLanguage)
        }
        if (previousSelectedLanguage === undefined) {
          Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
        } else {
          window.__UE_SELECTED_LANG__ = previousSelectedLanguage
        }
        if (previousDocumentLanguage === null) {
          document.documentElement.removeAttribute("lang")
        } else {
          document.documentElement.setAttribute("lang", previousDocumentLanguage)
        }
        if (previousDocumentDirection === null) {
          document.documentElement.removeAttribute("dir")
        } else {
          document.documentElement.setAttribute("dir", previousDocumentDirection)
        }
        if (previousBodyDirection === null) {
          document.body.removeAttribute("dir")
        } else {
          document.body.setAttribute("dir", previousBodyDirection)
        }
        if (previousLanguageCookie === undefined) {
          document.cookie = "ue:language=; Max-Age=0; Path=/"
        } else {
          document.cookie = `${previousLanguageCookie}; Path=/`
        }
      }
    }
  )

  it("does not run a countdown timer while no cooldown is active", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    await renderForgot()

    // Synchronous input keeps the observation window free of unrelated timer
    // work; only the page's own one-second countdown is relevant here, since
    // the test environment may poll with intervals of its own under load.
    await changeEmail("user@example.com")

    const countdownTicks = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1000)
    expect(countdownTicks).toEqual([])
  })

  it("drops a pending correction when another address is requested", async () => {
    vi.useFakeTimers()
    await renderForgot()
    await changeEmail("user@gmial.com", { blur: true })
    expect(screen.getByText(suggestionText("user@gmail.com"))).toBeInTheDocument()

    await clickSend()
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    await act(async () => {
      fireEvent.click(retryButton())
    })

    expect(emailInput()).toHaveValue("")
    expect(screen.queryByText(suggestionText("user@gmail.com"))).not.toBeInTheDocument()
  })

  it("starts every view hidden and offset when motion is allowed", async () => {
    // Capture each element's style as its insertion is delivered, before a
    // later animation frame can advance it during async router or user work.
    const initialStyles = new Map<Element, { opacity: string; transform: string }>()
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue
          for (const element of [node, ...node.querySelectorAll<HTMLElement>("*")]) {
            if (!initialStyles.has(element)) {
              initialStyles.set(element, {
                opacity: element.style.opacity,
                transform: element.style.transform,
              })
            }
          }
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })

    try {
      const user = userEvent.setup()
      await renderForgot()

      const formView = motionView(sendButton())
      expect(initialStyles.get(formView!)).toMatchObject({ opacity: "0" })
      expect(initialStyles.get(motionView(formView!.parentElement)!)).toMatchObject({
        opacity: "0",
        transform: "translateY(20px)",
      })

      await user.type(emailInput(), "user@gmial.com")
      await user.tab()
      expect(initialStyles.get(screen.getByTestId("email-suggestion-motion"))).toMatchObject({
        opacity: "0",
        transform: "translateX(-10px)",
      })

      await user.clear(emailInput())
      await user.type(emailInput(), "user@example.com")
      await user.click(sendButton())

      const successView = motionView(await screen.findByText(tAuth("forgot.successHint")))
      expect(initialStyles.get(successView!)).toMatchObject({
        opacity: "0",
        transform: "scale(0.95)",
      })
    } finally {
      observer.disconnect()
    }
  })

  it("renders every view in its final state under reduced motion", async () => {
    mockReducedMotion()
    const user = userEvent.setup()
    await renderForgot()

    const formView = motionView(sendButton())
    expect(formView).toHaveStyle({ opacity: "1" })
    expect(motionView(formView!.parentElement)).toHaveStyle({ opacity: "1", transform: "none" })

    await user.type(emailInput(), "user@gmial.com")
    await user.tab()
    expect(screen.getByTestId("email-suggestion-motion")).toHaveStyle({
      opacity: "1",
      transform: "none",
    })

    await user.clear(emailInput())
    await user.type(emailInput(), "user@example.com")
    await user.click(sendButton())

    const successView = motionView(await screen.findByText(tAuth("forgot.successHint")))
    expect(successView).toHaveStyle({ opacity: "1", transform: "none" })
  })
})
