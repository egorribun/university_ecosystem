import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { axe } from "jest-axe"
import * as axeCore from "axe-core"

import Register, { resolveRegistrationEmailErrorKey } from "../Register"
import api from "@/api/client"
import compiledCss from "@/styles/tailwind.css?inline"
import { server } from "@/tests/mocks/server"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import i18n from "../../i18n/config"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

const tAuth = (key: string, options: Record<string, unknown> = {}) => i18n.t(`auth:${key}`, options)
const matchText = (text: string) => (content: string) => content.startsWith(text)

/** A password that meets every rule of the server's policy. */
const ACCEPTED = "Long-enough-1"

type AxeColor = { parseString: (value: string) => void }
const contrastColors = (
  axeCore.commons as unknown as {
    color: {
      Color: new () => AxeColor
      getContrast: (background: AxeColor, foreground: AxeColor) => number | null
    }
  }
).color

function contrastRatio(foreground: string, background: string): number {
  const text = new contrastColors.Color()
  const surface = new contrastColors.Color()
  text.parseString(foreground)
  surface.parseString(background)
  return contrastColors.getContrast(surface, text) ?? 0
}

const passwordAnalysis = vi.hoisted(() => ({
  mode: "normal" as "normal" | "throw" | "unknown" | "locale",
  calls: 0,
  constructors: 0,
  deferred: false,
  pending: [] as Array<{
    password: string
    resolve: (result: { score: number }) => void
    reject: (error: unknown) => void
  }>,
}))

vi.mock("@zxcvbn-ts/core", () => ({
  ZxcvbnFactory: class {
    private readonly locale: string
    constructor(options: { translations: { locale: string } }) {
      passwordAnalysis.constructors += 1
      this.locale = options.translations.locale
    }

    check(password: string) {
      passwordAnalysis.calls += 1
      if (passwordAnalysis.mode === "throw") throw new Error("analysis unavailable")
      // Scores the analyzer's dictionary language: English weakest, Russian strongest.
      if (passwordAnalysis.mode === "locale") return { score: this.locale === "en" ? 0 : 4 }
      if (passwordAnalysis.deferred) {
        return new Promise<{ score: number }>((resolve, reject) => {
          passwordAnalysis.pending.push({ password, resolve, reject })
        })
      }
      return { score: passwordAnalysis.mode === "unknown" ? 99 : 3 }
    }
  },
}))
vi.mock("@zxcvbn-ts/language-common", () => ({ adjacencyGraphs: {}, dictionary: {} }))
vi.mock("@zxcvbn-ts/language-en", () => ({ dictionary: {}, translations: { locale: "en" } }))
vi.mock("@zxcvbn-ts/language-ru", () => ({ dictionary: {}, translations: { locale: "ru" } }))

const renderRegister = () =>
  renderWithRouter({
    ui: Register,
    path: "/register",
    initialPath: "/register",
    // Registration is a public form and does not consume auth state. Avoid
    // mounting the real AuthProvider's profile-sync effect in these tests;
    // its asynchronous store update is unrelated to this page contract.
    authProvider: false,
    extraRoutes: [{ path: "/login", Component: () => <div>Sign in page</div> }],
  })

/** Fills a valid student registration, or a teacher's with an invite code. */
const fillRegistration = async (
  user: ReturnType<typeof userEvent.setup>,
  {
    email = "user@example.com",
    inviteCode,
    password = ACCEPTED,
  }: { email?: string; inviteCode?: string; password?: string } = {}
) => {
  await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
  if (inviteCode !== undefined) {
    await user.click(screen.getByRole("combobox"))
    await user.click(screen.getByRole("option", { name: tAuth("register.role.teacher") }))
    await user.type(screen.getByLabelText(matchText(tAuth("fields.inviteCode"))), inviteCode)
  }
  await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), email)
  await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), password)
  await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), password)
}

/** The FastAPI 422 body for one rejected input. */
const validationBody = (field: string, type: string, msg = "rejected") => ({
  detail: [{ type, loc: ["body", field], msg, input: null }],
})

describe("Register page", () => {
  afterEach(() => {
    // Unmount before setupTests changes i18next's language; otherwise the
    // external-store notification updates a detached AuthProvider/Select.
    cleanup()
    useRegistrationNoticeStore.getState().clear()
  })

  beforeEach(() => {
    passwordAnalysis.mode = "normal"
    passwordAnalysis.calls = 0
    passwordAnalysis.constructors = 0
    passwordAnalysis.deferred = false
    passwordAnalysis.pending = []
  })

  it("uses the i18n language when no resolved language is available", async () => {
    const resolvedLanguage = i18n.resolvedLanguage
    i18n.resolvedLanguage = undefined
    try {
      await renderRegister()
      expect(screen.getByRole("button", { name: tAuth("actions.signUp") })).toBeInTheDocument()
    } finally {
      i18n.resolvedLanguage = resolvedLanguage
    }
  })

  it("presents one centered registration form with a concise university identity", async () => {
    await renderRegister()

    const region = screen.getByRole("region", { name: tAuth("register.title") })
    expect(region).toHaveAttribute("data-auth-screen", "register")
    expect(region.querySelectorAll("form")).toHaveLength(1)
    expect(region.querySelectorAll("img")).toHaveLength(1)
    expect(screen.queryByText(tAuth("register.hero.badge"))).not.toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 1, name: tAuth("register.title") })
    ).toBeInTheDocument()
    expect(screen.getByText(tAuth("register.hero.description"))).toBeInTheDocument()
    for (const perk of ["community", "secure", "experience"]) {
      expect(screen.queryByText(tAuth(`register.hero.perks.${perk}.title`))).not.toBeInTheDocument()
      expect(
        screen.queryByText(tAuth(`register.hero.perks.${perk}.description`))
      ).not.toBeInTheDocument()
    }
  })

  it("keeps the compact field rhythm and one 48px control height", async () => {
    await renderRegister()

    const form = screen
      .getByRole("region", { name: tAuth("register.title") })
      .querySelector("form") as HTMLFormElement
    expect(form).toHaveClass("gap-5")
    const fields = form.firstElementChild as HTMLElement
    expect(fields).toHaveClass("gap-3.5")
    for (const column of fields.children) expect(column).toHaveClass("flex-col", "gap-3.5")
    const items = [...fields.children].flatMap((column) => [...column.children])
    expect(items.map((field) => field.className)).toEqual(items.map(() => "flex flex-col gap-1.5"))
    for (const control of [
      ...form.querySelectorAll("input"),
      document.getElementById("register-role-trigger"),
    ]) {
      expect(control).toHaveClass("h-12", "py-0")
    }
  })

  it("uses POST for native registration and names each credential control", async () => {
    await renderRegister()

    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirmation = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
    expect(password.closest("form")).toHaveAttribute("method", "post")
    expect(password.closest("form")).toHaveAttribute("data-csrf", "header")
    expect(password).toHaveAttribute("name", "password")
    expect(confirmation).toHaveAttribute("name", "confirmPassword")
  })

  it("asks for an email address so keyboards and autofill offer one", async () => {
    await renderRegister()

    const email = screen.getByLabelText(matchText(tAuth("fields.email")))
    expect(email).toHaveAttribute("type", "email")
    expect(email).toHaveAttribute("inputmode", "email")
    expect(email).toHaveAttribute("autocomplete", "email")
  })

  it("provides a stable fallback key for missing email validation messages", () => {
    expect(resolveRegistrationEmailErrorKey(undefined)).toBe("auth:messages.invalidFormat")
    expect(resolveRegistrationEmailErrorKey("")).toBe("auth:messages.invalidFormat")
    expect(resolveRegistrationEmailErrorKey("custom.message")).toBe("custom.message")
  })

  it("does not translate the form entrance when reduced motion is requested", async () => {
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
      await renderRegister()
      const entrance = screen
        .getByRole("button", { name: tAuth("actions.signUp") })
        .closest("form")?.parentElement
      expect(entrance?.getAttribute("style") ?? "").not.toMatch(/translate/i)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it.each([
    [
      "an invalid email",
      "email",
      validationBody(
        "email",
        "value_error",
        "value is not a valid email address: It has no @-sign."
      ),
      "register-email-error",
      "Invalid email address",
    ],
    [
      "a special-use email domain",
      "email",
      validationBody(
        "email",
        "value_error",
        "value is not a valid email address: The part after the @-sign is a special-use or reserved name that cannot be used with email."
      ),
      "register-email-error",
      "This domain is reserved and can't receive email. Use your real address",
    ],
    [
      "a password over the length limit",
      "password",
      validationBody("password", "string_too_long"),
      "register-password-error",
      "Password must be at most 200 characters",
    ],
    [
      "a name over the length limit",
      "full_name",
      validationBody("full_name", "string_too_long"),
      "register-name-error",
      "Name must be at most 256 characters",
    ],
    [
      "an unknown role",
      "role",
      validationBody("role", "enum"),
      "register-role-error",
      "Choose a role from the list",
    ],
    [
      "a rejected password",
      "password",
      { detail: "Password must include: uppercase letter.", code: "password_rejected" },
      "register-password-error",
      "Password must include: uppercase letter.",
    ],
    [
      "a password the strength check rejected",
      "password",
      { detail: "Password is too weak", code: "password_rejected", reason: "password_too_weak" },
      "register-password-error",
      "Too easy to guess. Avoid common words and patterns",
    ],
  ])(
    "shows the server's rejection of %s on its field",
    async (_label, _field, body, errorId, message) => {
      const status = "code" in body ? 400 : 422
      server.use(http.post("*/auth/register", () => HttpResponse.json(body, { status })))
      const user = userEvent.setup()
      await renderRegister()

      await fillRegistration(user)
      await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

      const fieldError = await screen.findByText(message)
      expect(fieldError).toHaveAttribute("id", errorId)
      expect(fieldError).toHaveAttribute("role", "alert")
      // The field message is the only feedback: no generic form error.
      expect(screen.getAllByRole("alert")).toEqual([fieldError])
      expect(screen.queryByText(tAuth("register.error"))).not.toBeInTheDocument()
    }
  )

  it("shows every field the server rejected and describes each field by its message", async () => {
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json(
          {
            detail: [
              { type: "string_too_long", loc: ["body", "password"], msg: "too long" },
              { type: "value_error", loc: ["body", "email"], msg: "not an address" },
            ],
          },
          { status: 422 }
        )
      )
    )
    const user = userEvent.setup()
    await renderRegister()

    await fillRegistration(user)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const email = screen.getByLabelText(matchText(tAuth("fields.email")))
    expect(await screen.findByText("Invalid email address")).toHaveAttribute(
      "id",
      "register-email-error"
    )
    expect(email).toHaveAttribute("aria-describedby", "register-email-error")
    expect(screen.getByText("Password must be at most 200 characters")).toHaveAttribute(
      "id",
      "register-password-error"
    )
    expect(screen.getByLabelText(matchText(tAuth("fields.password")))).toHaveAttribute(
      "aria-describedby",
      "register-password-hint register-password-error"
    )
    // Focus returns from the locked form to the first rejected field.
    await waitFor(() => expect(email).toHaveFocus())
  })

  it("puts an invalid invitation on the invite code field", async () => {
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json(
          { detail: "Invite code is invalid or inactive", code: "invalid_invite" },
          { status: 400 }
        )
      )
    )
    const user = userEvent.setup()
    await renderRegister()

    await fillRegistration(user, { inviteCode: "ABCD-1234" })
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const fieldError = await screen.findByText(tAuth("fieldErrors.inviteInvalid"))
    expect(fieldError).toHaveAttribute("id", "register-invite-error")
    expect(screen.getAllByRole("alert")).toEqual([fieldError])
  })

  it("asks to check the entered data when a 422 names no field of the form", async () => {
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json(validationBody("group_id", "uuid_parsing"), { status: 422 })
      )
    )
    const user = userEvent.setup()
    await renderRegister()

    await fillRegistration(user)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe(tAuth("fieldErrors.checkInput"))
    expect(alert.textContent).not.toBe(tAuth("register.error"))
  })

  it("shows the server's localized reason for another rejection", async () => {
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json({ detail: "Failed to create user" }, { status: 400 })
      )
    )
    const user = userEvent.setup()
    await renderRegister()

    await fillRegistration(user)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Failed to create user")
    // With no field to correct, focus returns to the submit button for a retry.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: tAuth("actions.signUp") })).toHaveFocus()
    )
  })

  it("keeps a password the policy rejects on the form without posting it", async () => {
    const post = vi.spyOn(api, "post")
    const user = userEvent.setup()
    await renderRegister()

    // Enough for the old eight-character rule, short of every other rule.
    await fillRegistration(user, { password: "password123" })
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    expect(await screen.findByText(tAuth("validation.passwordMinLength"))).toHaveAttribute(
      "id",
      "register-password-error"
    )
    expect(
      [...document.querySelectorAll('[data-met="false"]')].map((item) =>
        item.getAttribute("data-requirement")
      )
    ).toEqual(["length", "uppercase", "special"])
    expect(post).not.toHaveBeenCalled()
    post.mockRestore()
  })

  it("states the server's password policy in the hint the field describes itself with", async () => {
    await renderRegister()

    const hint = document.getElementById("register-password-hint")
    expect(hint?.textContent).toBe(
      "At least 12 characters with upper- and lowercase letters, a digit and a special character. Common or leaked passwords are rejected."
    )
    expect(screen.getByLabelText(matchText(tAuth("fields.password")))).toHaveAttribute(
      "aria-describedby",
      "register-password-hint"
    )
    expect(
      screen.getAllByRole("listitem").map((item) => item.textContent?.replace(/\s+/g, " "))
    ).toEqual([
      "≥ 12 characters (not met)",
      "Uppercase letter (not met)",
      "Lowercase letter (not met)",
      "Digit (not met)",
      "Special character (not met)",
      "Passwords match (not met)",
    ])
  })

  it("rejects a special-use email domain before it posts", async () => {
    const post = vi.spyOn(api, "post")
    const user = userEvent.setup()
    await renderRegister()

    await fillRegistration(user, { email: "x@example.test" })
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    expect(
      await screen.findByText(
        "This domain is reserved and can't receive email. Use your real address"
      )
    ).toHaveAttribute("id", "register-email-error")
    expect(post).not.toHaveBeenCalled()
    post.mockRestore()
  })

  it("reports a throttled registration at once with its Retry-After wait", async () => {
    let requests = 0
    server.use(
      http.post("*/auth/register", () => {
        requests += 1
        return HttpResponse.json(
          { detail: "Rate limit exceeded" },
          { status: 429, headers: { "Retry-After": "30" } }
        )
      })
    )

    const user = userEvent.setup()
    await renderRegister()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Too many attempts. Try again in 30 seconds.")
    expect(screen.queryByText("Rate limit exceeded")).not.toBeInTheDocument()
    // The client does not retry the 429 behind the Retry-After window.
    expect(requests).toBe(1)
  })

  it("sends registration payload and navigates to login", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/auth/register", async ({ request }) => {
        const body = await request.json()
        payloads.push(body)
        return HttpResponse.json({ status: "ok" })
      })
    )

    const user = userEvent.setup()
    const { router } = await renderRegister()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)

    const submitButton = screen.getByRole("button", { name: tAuth("actions.signUp") })
    await user.click(submitButton)

    await waitFor(() => expect(screen.getByText("Sign in page")).toBeInTheDocument())
    // The login page receives the address in memory, never the password.
    expect(useRegistrationNoticeStore.getState().email).toBe("user@example.com")
    expect(JSON.stringify(useRegistrationNoticeStore.getState())).not.toContain(ACCEPTED)
    // Neither the URL nor the history entry carries the address.
    expect(router.state.location.href).toBe("/login")
    expect(JSON.stringify(router.state.location.state)).not.toContain("user@example.com")
    expect(payloads).toEqual([
      {
        email: "user@example.com",
        full_name: "Test User",
        invite_code: "",
        password: ACCEPTED,
        role: "student",
      },
    ])
  })

  it("requires an invite code for teacher accounts and validates confirmation", async () => {
    const user = userEvent.setup()
    await renderRegister()

    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), "different")

    await user.click(screen.getByRole("combobox"))
    await user.click(screen.getByRole("option", { name: tAuth("register.role.teacher") }))
    const inviteInput = screen.getByLabelText(matchText(tAuth("fields.inviteCode")))
    expect(inviteInput).toBeInTheDocument()
    expect(screen.getByText(tAuth("register.inviteRequired"))).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))
    expect(await screen.findByText("Passwords do not match")).toBeInTheDocument()

    await user.clear(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))))
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))
    expect(inviteInput).toBeInTheDocument()
  })

  it("describes the role selector with the current invitation requirement", async () => {
    const user = userEvent.setup()
    await renderRegister()

    const selector = screen.getByRole("combobox", { name: tAuth("fields.role") })
    expect(selector).toHaveAccessibleDescription(tAuth("register.inviteOptional"))
    await user.click(selector)
    await user.click(screen.getByRole("option", { name: tAuth("register.role.teacher") }))
    expect(selector).toHaveAccessibleDescription(tAuth("register.inviteRequired"))

    await user.click(selector)
    await user.click(screen.getByRole("option", { name: tAuth("register.role.student") }))
    expect(selector).toHaveAccessibleDescription(tAuth("register.inviteOptional"))
  })

  it("opens the role selector when its visible label is clicked", async () => {
    const user = userEvent.setup()
    await renderRegister()

    const roleLabel = screen.getByText(tAuth("fields.role"), { selector: "label" })
    const roleSelector = screen.getByRole("combobox")
    await user.click(roleLabel)

    expect(roleSelector).toHaveAttribute("aria-expanded", "true")
  })

  it("requires an invite code for administrator accounts and removes it for students", async () => {
    const user = userEvent.setup()
    await renderRegister()

    const selector = screen.getByRole("combobox")
    await user.click(selector)
    await user.click(screen.getByRole("option", { name: tAuth("register.role.admin") }))
    expect(screen.getByLabelText(matchText(tAuth("fields.inviteCode")))).toBeInTheDocument()
    expect(screen.getByText(tAuth("register.inviteRequired"))).toBeInTheDocument()

    await user.click(selector)
    await user.click(screen.getByRole("option", { name: tAuth("register.role.student") }))
    expect(screen.queryByLabelText(matchText(tAuth("fields.inviteCode")))).toBeNull()
    expect(screen.getByText(tAuth("register.inviteOptional"))).toBeInTheDocument()
  })

  it("checks every rule of the password policy and exposes the selected strength", async () => {
    const user = userEvent.setup()
    await renderRegister()
    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirm = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
    const chip = (rule: string) => screen.getByText(tAuth(`register.passwordChip.${rule}`))
    const metRules = () =>
      [...document.querySelectorAll("[data-requirement]")]
        .filter((item) => item.getAttribute("data-met") === "true")
        .map((item) => item.getAttribute("data-requirement"))

    await user.type(password, "a".repeat(11))
    expect(metRules()).toEqual(["lowercase"])
    expect(chip("minLength")).toHaveClass("text-[color:var(--text-secondary)]")
    await user.type(password, "A")
    expect(metRules()).toEqual(["length", "uppercase", "lowercase"])
    expect(chip("minLength")).toHaveClass("text-brand")
    expect(chip("digit")).toHaveClass("text-[color:var(--text-secondary)]")
    await user.type(password, "1!")
    expect(metRules()).toEqual(["length", "uppercase", "lowercase", "digit", "special"])
    expect(document.querySelector('[style="width: 75%;"]')).toBeInTheDocument()
    expect(screen.getByText(tAuth("register.passwordStrengthLevel.good"))).toBeInTheDocument()

    await user.type(confirm, `${"a".repeat(11)}A1!`)
    expect(chip("match")).toHaveClass("text-brand")
    await user.clear(confirm)
    expect(chip("match")).toHaveClass("text-[color:var(--text-secondary)]")
  })

  it.each(["light", "dark"] as const)(
    "keeps registration guidance and unsatisfied chips readable in %s mode",
    async (theme) => {
      const style = document.createElement("style")
      style.textContent = compiledCss
      document.head.append(style)
      const rootClass = document.documentElement.className
      const bodyClass = document.body.className
      document.documentElement.classList.toggle("dark", theme === "dark")
      document.body.classList.toggle("dark", theme === "dark")
      try {
        await renderRegister()
        // Phones show the form on the page background (the card dissolves);
        // wider viewports show it on the card surface. Both must stay readable.
        const card = document.querySelector<HTMLElement>("[data-auth-screen='register']")
        expect(card).not.toBeNull()
        const backgrounds = [card!.parentElement!, card!].map(
          (element) => getComputedStyle(element).backgroundColor
        )
        const expectReadable = (node: HTMLElement | null) => {
          expect(node).not.toBeNull()
          for (const background of backgrounds) {
            expect(contrastRatio(getComputedStyle(node!).color, background)).toBeGreaterThanOrEqual(
              4.5
            )
          }
        }
        const chips = ["minLength", "uppercase", "lowercase", "digit", "special", "match"].map(
          (rule) => screen.getByText(tAuth(`register.passwordChip.${rule}`))
        )
        const nodes = [
          document.getElementById("register-role-description"),
          document.getElementById("register-password-hint"),
          ...chips,
        ]
        for (const node of nodes) expectReadable(node)

        const user = userEvent.setup()
        const password = screen.getByLabelText(matchText(tAuth("fields.password")))
        const confirmation = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
        await user.type(password, "Aa1!aaa")
        expectReadable(await screen.findByText(tAuth("register.passwordStrengthLevel.good")))
        await user.type(password, "aaaaa")
        await user.type(confirmation, "Aa1!aaaaaaaa")
        for (const chip of chips) expectReadable(chip)
      } finally {
        document.documentElement.className = rootClass
        document.body.className = bodyClass
        style.remove()
      }
    }
  )

  it("suggests and accepts a corrected email domain", async () => {
    const user = userEvent.setup()
    await renderRegister()

    const emailInput = screen.getByLabelText(matchText(tAuth("fields.email")))
    fireEvent.blur(emailInput)
    expect(screen.queryByRole("button", { name: /gmail\.com/i })).not.toBeInTheDocument()
    await user.type(emailInput, "student@gmial.com")
    fireEvent.blur(emailInput)

    const suggestion = await screen.findByRole("button", { name: /gmail\.com/i })
    await user.click(suggestion)

    expect(emailInput).toHaveValue("student@gmail.com")
    expect(screen.queryByRole("button", { name: /gmail\.com/i })).not.toBeInTheDocument()
  })

  it("renders password strength, caps-lock hints, and reveal controls", async () => {
    const user = userEvent.setup()
    await renderRegister()

    const passwordInput = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirmInput = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))
    const revealPassword = screen.getByRole("button", { name: "Show password" })
    const revealConfirmation = screen.getByRole("button", {
      name: "Show password confirmation",
    })

    for (const button of [revealPassword, revealConfirmation]) {
      expect(button).toHaveClass("min-h-11", "min-w-11")
      expect(button).not.toHaveAttribute("aria-pressed")
    }

    expect(passwordInput).toHaveAttribute("type", "password")
    expect(confirmInput).toHaveAttribute("type", "password")
    await user.click(revealPassword)
    expect(passwordInput).toHaveAttribute("type", "text")
    expect(confirmInput).toHaveAttribute("type", "password")
    expect(revealPassword).toHaveAccessibleName("Hide password")
    expect(revealPassword).not.toHaveAttribute("aria-pressed")
    await user.click(revealConfirmation)
    expect(confirmInput).toHaveAttribute("type", "text")
    expect(revealConfirmation).toHaveAccessibleName("Hide password confirmation")
    expect(revealConfirmation).not.toHaveAttribute("aria-pressed")
    await user.click(revealPassword)
    await user.click(revealConfirmation)
    expect(passwordInput).toHaveAttribute("type", "password")
    expect(confirmInput).toHaveAttribute("type", "password")

    fireEvent.keyDown(passwordInput, {
      key: "a",
      getModifierState: (key: string) => key === "CapsLock",
    })
    fireEvent.keyDown(confirmInput, {
      key: "a",
      getModifierState: (key: string) => key === "CapsLock",
    })
    const getModifierState = vi
      .spyOn(KeyboardEvent.prototype, "getModifierState")
      .mockReturnValue(true)
    fireEvent.keyDown(passwordInput, { key: "a" })
    fireEvent.keyDown(confirmInput, { key: "a" })
    expect(screen.getAllByText(tAuth("messages.capsLock"))).toHaveLength(2)
    getModifierState.mockRestore()

    await user.type(passwordInput, "correct-horse-battery-staple")
    const meter = screen.getByRole("progressbar", { hidden: true })
    await waitFor(() => expect(meter).toHaveAttribute("aria-valuenow", "75"))
  })

  it("reuses the password analyzer across password changes", async () => {
    await renderRegister()
    const passwordInput = screen.getByLabelText(matchText(tAuth("fields.password")))

    fireEvent.change(passwordInput, { target: { value: "first-password" } })
    await waitFor(() => expect(passwordAnalysis.calls).toBeGreaterThan(0))
    fireEvent.change(passwordInput, { target: { value: "second-password" } })
    await waitFor(() => expect(passwordAnalysis.calls).toBeGreaterThan(1))

    expect(passwordAnalysis.constructors).toBeLessThanOrEqual(1)
  })

  it("keeps the newest password score when an older analysis resolves last", async () => {
    passwordAnalysis.deferred = true
    await renderRegister()
    const passwordInput = screen.getByLabelText(matchText(tAuth("fields.password")))
    const olderInputValue = "older-input-value"
    const newerInputValue = "newer-input-value"

    fireEvent.change(passwordInput, { target: { value: olderInputValue } })
    await waitFor(() =>
      expect(passwordAnalysis.pending.some(({ password }) => password === olderInputValue)).toBe(
        true
      )
    )
    fireEvent.change(passwordInput, { target: { value: newerInputValue } })
    await waitFor(() =>
      expect(passwordAnalysis.pending.some(({ password }) => password === newerInputValue)).toBe(
        true
      )
    )

    const older = passwordAnalysis.pending.find(({ password }) => password === olderInputValue)!
    const newer = passwordAnalysis.pending.find(({ password }) => password === newerInputValue)!
    await act(async () => newer.resolve({ score: 4 }))
    expect(screen.getByText(tAuth("register.passwordStrengthLevel.excellent"))).toBeInTheDocument()

    await act(async () => older.resolve({ score: 0 }))
    expect(screen.getByText(tAuth("register.passwordStrengthLevel.excellent"))).toBeInTheDocument()
    expect(
      screen.queryByText(tAuth("register.passwordStrengthLevel.veryWeak"))
    ).not.toBeInTheDocument()
  })

  it("keeps the newest password score when an older analysis rejects last", async () => {
    passwordAnalysis.deferred = true
    await renderRegister()
    const passwordInput = screen.getByLabelText(matchText(tAuth("fields.password")))

    fireEvent.change(passwordInput, { target: { value: "older-input-value" } })
    await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(1))
    fireEvent.change(passwordInput, { target: { value: "newer-input-value" } })
    await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(2))

    await act(async () => passwordAnalysis.pending[1]!.resolve({ score: 4 }))
    expect(screen.getByText(tAuth("register.passwordStrengthLevel.excellent"))).toBeInTheDocument()
    await act(async () => passwordAnalysis.pending[0]!.reject(new Error("stale analysis")))

    expect(screen.getByText(tAuth("register.passwordStrengthLevel.excellent"))).toBeInTheDocument()
  })

  it("hides password strength when analysis fails", async () => {
    passwordAnalysis.mode = "throw"
    const user = userEvent.setup()
    await renderRegister()

    const passwordInput = screen.getByLabelText(matchText(tAuth("fields.password")))
    await user.type(passwordInput, "password123")

    await waitFor(() => expect(passwordAnalysis.calls).toBeGreaterThan(0))
    const meter = screen.getByRole("progressbar", { hidden: true })
    expect(meter).not.toHaveAttribute("aria-valuenow")
    expect(meter.parentElement).toHaveClass("invisible")
  })

  it("shows no level for a score outside the analyser's range", async () => {
    passwordAnalysis.mode = "unknown"
    const user = userEvent.setup()
    await renderRegister()

    const passwordInput = screen.getByLabelText(matchText(tAuth("fields.password")))
    await user.type(passwordInput, "password123")

    await waitFor(() => expect(passwordAnalysis.calls).toBeGreaterThan(0))
    // A score of 99 is no level: the reserved row stays empty and hidden.
    const meter = screen.getByRole("progressbar", { hidden: true })
    expect(meter).not.toHaveAttribute("aria-valuenow")
    expect(meter.parentElement).toHaveAttribute("data-password-strength", "pending")
    expect(meter.parentElement).toHaveClass("invisible")
    expect(
      screen.queryByText(tAuth("register.passwordStrengthLevel.excellent"))
    ).not.toBeInTheDocument()
  })

  it("omits optional password labels when translations are unavailable", async () => {
    const translationSpy = vi.spyOn(i18n, "t").mockReturnValue(undefined as never)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)

    try {
      await renderRegister()

      expect(document.querySelectorAll("button[aria-label]")).toHaveLength(0)
      expect(document.querySelectorAll("button[title]")).toHaveLength(0)
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
      translationSpy.mockRestore()
    }
  })

  it("does not show structured API validation text", async () => {
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json({ detail: ["Name is invalid", "Email is invalid"] }, { status: 422 })
      )
    )

    const user = userEvent.setup()
    await renderRegister()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe(tAuth("fieldErrors.checkInput"))
    expect(screen.queryByText(/Name is invalid/)).not.toBeInTheDocument()
  })

  it("shows a Pydantic validation error object in the form's own words", async () => {
    const detail = [
      {
        type: "string_too_short",
        loc: ["body", "password"],
        msg: "String should have at least 8 characters",
        input: "short",
        ctx: { min_length: 8 },
      },
    ]
    server.use(http.post("*/auth/register", () => HttpResponse.json({ detail }, { status: 422 })))

    const user = userEvent.setup()
    await renderRegister()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveAttribute("id", "register-password-error")
    expect(alert.textContent).toBe(tAuth("validation.passwordMinLength"))
    expect(screen.queryByText(/String should have/)).not.toBeInTheDocument()
  })

  it("asks to try again later when the registration request gets no response", async () => {
    server.use(http.post("*/auth/register", () => HttpResponse.error()))
    const user = userEvent.setup()
    await renderRegister()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))
    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
    expect(useRegistrationNoticeStore.getState().email).toBeNull()
  })

  it("asks to try again later after a server error", async () => {
    server.use(
      http.post("*/auth/register", () => HttpResponse.json({ error: "internal" }, { status: 500 }))
    )

    const user = userEvent.setup()
    await renderRegister()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)
    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("The service is temporarily unavailable. Try again later.")
    expect(screen.queryByText(tAuth("register.error"))).not.toBeInTheDocument()
  })

  it("asks to try again later after a non-HTTP failure", async () => {
    const post = vi.spyOn(api, "post").mockRejectedValueOnce("offline")
    const user = userEvent.setup()
    await renderRegister()
    await user.type(screen.getByLabelText(matchText(tAuth("fields.name"))), "Test User")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.email"))), "user@example.com")
    await user.type(screen.getByLabelText(matchText(tAuth("fields.password"))), ACCEPTED)
    await user.type(screen.getByLabelText(matchText(tAuth("fields.confirmPassword"))), ACCEPTED)

    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    expect(await screen.findByText(tAuth("messages.serviceUnavailable"))).toBeInTheDocument()
    expect(post).toHaveBeenCalledWith("/auth/register", expect.any(Object), {
      skipRateLimitQueue: true,
    })
    post.mockRestore()
  })

  it("shows client-side validation messages without calling the API", async () => {
    const user = userEvent.setup()
    await renderRegister()

    await user.click(screen.getByRole("button", { name: tAuth("actions.signUp") }))

    const nameError = await screen.findByText("Name must be at least 2 characters")
    const emailError = screen.getByText("Invalid email address")
    const passwordError = screen.getByText("Password must be at least 12 characters")
    const confirmError = screen.getByText("Please confirm your password")

    const name = screen.getByLabelText(matchText(tAuth("fields.name")))
    const email = screen.getByLabelText(matchText(tAuth("fields.email")))
    const password = screen.getByLabelText(matchText(tAuth("fields.password")))
    const confirm = screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))

    expect(name.closest("form")).toHaveAttribute("autocomplete", "on")
    expect(name).toHaveAttribute("aria-describedby", nameError.id)
    expect(email).toHaveAttribute("aria-describedby", emailError.id)
    expect(password).toHaveAttribute("aria-describedby", expect.stringContaining(passwordError.id))
    expect(confirm).toHaveAttribute("aria-describedby", confirmError.id)
    for (const error of [nameError, emailError, passwordError, confirmError]) {
      expect(error).toHaveAttribute("role", "alert")
    }
  })

  it("passes automated accessibility checks", async () => {
    const { container } = await renderRegister()
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})

describe("Register behaviour details", () => {
  const field = (key: string) => screen.getByLabelText(matchText(tAuth(key)))
  const strengthLabel = (level: string) =>
    screen.queryByText(tAuth(`register.passwordStrengthLevel.${level}`))

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    passwordAnalysis.mode = "normal"
    passwordAnalysis.calls = 0
    passwordAnalysis.constructors = 0
    passwordAnalysis.deferred = false
    passwordAnalysis.pending = []
  })

  it("starts without Caps Lock hints or satisfied password chips", async () => {
    await renderRegister()

    expect(screen.queryByText(tAuth("messages.capsLock"))).not.toBeInTheDocument()
    expect(document.querySelectorAll("[data-requirement]")).toHaveLength(6)
    expect(document.querySelectorAll('[data-met="true"]')).toHaveLength(0)
    expect(screen.getByText(tAuth("register.passwordChip.minLength"))).toHaveClass(
      "text-[color:var(--text-secondary)]"
    )
    expect(screen.getByText(tAuth("register.passwordChip.match"))).toHaveClass(
      "text-[color:var(--text-secondary)]"
    )
  })

  it("does not mark different passwords as matching", async () => {
    const user = userEvent.setup()
    await renderRegister()

    await user.type(field("fields.password"), "password123")
    await user.type(field("fields.confirmPassword"), "password124")

    expect(screen.getByText(tAuth("register.passwordChip.match"))).toHaveClass(
      "text-[color:var(--text-secondary)]"
    )
  })

  it("validates a field as soon as it loses focus", async () => {
    const user = userEvent.setup()
    await renderRegister()

    await user.type(field("fields.name"), "A")
    await user.tab()

    expect(await screen.findByText("Name must be at least 2 characters")).toBeInTheDocument()
  })

  it("keeps the offered correction when the address is cleared", async () => {
    const user = userEvent.setup()
    await renderRegister()
    const email = field("fields.email")

    await user.type(email, "student@gmial.com")
    await user.tab()
    expect(await screen.findByRole("button", { name: /gmail\.com/i })).toBeInTheDocument()

    await user.clear(email)
    await user.tab()

    expect(screen.getByRole("button", { name: /gmail\.com/i })).toBeInTheDocument()
  })

  it("sets the profile beside the password in a wide card on a large screen", async () => {
    await renderRegister()

    const card = document.querySelector<HTMLElement>("[data-auth-screen='register']")!
    expect(card).toHaveClass("max-w-[25rem]", "lg:max-w-[46rem]")
    const profile = document.querySelector<HTMLElement>("[data-register-column='profile']")!
    const passwords = document.querySelector<HTMLElement>("[data-register-column='password']")!
    // One grid: stacked in reading order below lg, two columns from lg up.
    expect(profile.parentElement).toBe(passwords.parentElement)
    expect(profile.nextElementSibling).toBe(passwords)
    expect(profile.parentElement).toHaveClass("grid", "lg:grid-cols-2")
    expect(
      [...profile.querySelectorAll("input, button[role='combobox']")].map((control) => control.id)
    ).toEqual(expect.arrayContaining(["full_name", "email"]))
    expect([...passwords.querySelectorAll("input")].map((input) => input.id)).toEqual([
      "password",
      "confirmPassword",
    ])
    // Every required piece of guidance stays on the form.
    expect(within(profile).getByText(tAuth("register.inviteOptional"))).toBeInTheDocument()
    expect(within(passwords).getByText(tAuth("register.policyHint"))).toBeInTheDocument()
    expect(within(passwords).getAllByRole("listitem")).toHaveLength(6)
    // The submit button and the sign-in link span the card below both columns.
    const submit = screen.getByRole("button", { name: tAuth("actions.signUp") })
    expect(profile.parentElement!.contains(submit)).toBe(false)
  })

  it("puts the invite code in the profile column when the role needs one", async () => {
    const user = userEvent.setup()
    await renderRegister()

    await user.click(screen.getByRole("combobox"))
    await user.click(await screen.findByRole("option", { name: tAuth("register.role.teacher") }))

    const profile = document.querySelector<HTMLElement>("[data-register-column='profile']")!
    expect(within(profile).getByLabelText(matchText(tAuth("fields.inviteCode")))).toBeVisible()
  })

  it("hides the strength meter again when the password is cleared", async () => {
    await renderRegister()

    fireEvent.change(field("fields.password"), { target: { value: "password123" } })
    expect(
      await screen.findByText(tAuth("register.passwordStrengthLevel.good"))
    ).toBeInTheDocument()

    fireEvent.change(field("fields.password"), { target: { value: "" } })

    await waitFor(() => expect(strengthLabel("good")).not.toBeInTheDocument())
  })

  it("reserves the strength row with the first character so a late score never moves the form", async () => {
    passwordAnalysis.deferred = true
    await renderRegister()
    const hint = document.getElementById("register-password-hint")!
    const chips = hint.nextElementSibling
    expect(chips).toHaveTextContent(tAuth("register.passwordChip.minLength"))

    fireEvent.change(field("fields.password"), { target: { value: "password123" } })

    // Same commit as the typed value: an invisible row, one label line high,
    // that holds the meter's place while the analyser is still loading.
    const row = hint.nextElementSibling as HTMLElement
    expect(row).not.toBe(chips)
    expect(row.nextElementSibling).toBe(chips)
    expect(row).toHaveClass("invisible")
    const meter = within(row).getByRole("progressbar", { hidden: true })
    expect(meter).not.toHaveAttribute("aria-valuenow")
    expect(meter.firstElementChild).toHaveStyle({ width: "0%" })
    const label = within(row).getByText(tAuth("register.passwordStrength")).nextElementSibling!
    expect(label.textContent).toBe("\u00a0")
    await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(1))

    await act(async () => passwordAnalysis.pending[0]!.resolve({ score: 3 }))

    // The score fills the reserved row in place instead of inserting one.
    expect(hint.nextElementSibling).toBe(row)
    expect(row).not.toHaveClass("invisible")
    expect(meter).toHaveAttribute("aria-valuenow", "75")
    expect(meter.firstElementChild).toHaveStyle({ width: "75%" })
    expect(meter.firstElementChild).toHaveClass("bg-success-text")
    expect(label).toHaveTextContent(tAuth("register.passwordStrengthLevel.good"))

    // A failed analysis hides the meter again but keeps its place.
    passwordAnalysis.deferred = false
    passwordAnalysis.mode = "throw"
    fireEvent.change(field("fields.password"), { target: { value: "password456" } })
    await waitFor(() => expect(row).toHaveClass("invisible"))
    expect(hint.nextElementSibling).toBe(row)
    expect(meter).not.toHaveAttribute("aria-valuenow")
    expect(meter.firstElementChild).toHaveStyle({ width: "0%" })
    expect(label.textContent).toBe("\u00a0")

    // Only an empty password gives the row up.
    fireEvent.change(field("fields.password"), { target: { value: "" } })
    expect(hint.nextElementSibling).toBe(chips)
  })

  it("drops the previous strength when a later analysis fails", async () => {
    await renderRegister()

    fireEvent.change(field("fields.password"), { target: { value: "password123" } })
    expect(
      await screen.findByText(tAuth("register.passwordStrengthLevel.good"))
    ).toBeInTheDocument()

    passwordAnalysis.mode = "throw"
    fireEvent.change(field("fields.password"), { target: { value: "password456" } })

    await waitFor(() => expect(strengthLabel("good")).not.toBeInTheDocument())
    expect(screen.getByRole("progressbar", { hidden: true })).not.toHaveAttribute("aria-valuenow")
  })

  it("analyses strength in the resolved interface language", async () => {
    const selectedLanguage = window.__UE_SELECTED_LANG__
    passwordAnalysis.mode = "locale"
    window.__UE_SELECTED_LANG__ = "ru"
    try {
      await renderRegister()
      fireEvent.change(field("fields.password"), { target: { value: "password123" } })

      expect(
        await screen.findByText(tAuth("register.passwordStrengthLevel.excellent"))
      ).toBeInTheDocument()
    } finally {
      if (selectedLanguage === undefined) delete window.__UE_SELECTED_LANG__
      else window.__UE_SELECTED_LANG__ = selectedLanguage
    }
  })
})

describe("registration validation locale regression", () => {
  it("renders field validation in the active Russian language provider", async () => {
    const selectedLanguage = window.__UE_SELECTED_LANG__
    window.__UE_SELECTED_LANG__ = "ru"
    try {
      const user = userEvent.setup()
      await renderRegister()
      const name = screen.getByLabelText(matchText(tAuth("fields.name")))
      await user.type(name, "A")
      await user.tab()
      await waitFor(() => expect(name).toHaveAttribute("aria-invalid", "true"))
      expect(document.querySelector("#register-name-error")?.textContent).toBe(
        "Имя должно содержать не менее 2 символов"
      )
    } finally {
      cleanup()
      await i18n.changeLanguage("en")
      if (selectedLanguage === undefined) delete window.__UE_SELECTED_LANG__
      else window.__UE_SELECTED_LANG__ = selectedLanguage
    }
  })
})
