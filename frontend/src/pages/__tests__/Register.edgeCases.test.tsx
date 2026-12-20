import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import authEn from "@/i18n/locales/en/auth.json"
import commonEn from "@/i18n/locales/en/common.json"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"
import Register from "../Register"
import { createSyncI18n } from "@/tests/__tests__/lazyI18n.helper"

// Valid password satisfying all client-side policy requirements.
const ACCEPTED_PASSWORD = ["Example", "Pass", "1!"].join("-")
const matchText = (text: string) => (content: string) => content.startsWith(text)

const passwordAnalysis = vi.hoisted(() => ({
  mode: "normal" as "normal" | "locale",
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
      this.locale = options.translations.locale
    }

    check(password: string) {
      if (passwordAnalysis.mode === "locale") {
        return { score: this.locale === "en" ? 0 : 4 }
      }
      if (passwordAnalysis.deferred) {
        return new Promise<{ score: number }>((resolve, reject) => {
          passwordAnalysis.pending.push({ password, resolve, reject })
        })
      }
      return { score: 3 }
    }
  },
}))
vi.mock("@zxcvbn-ts/language-common", () => ({ adjacencyGraphs: {}, dictionary: {} }))
vi.mock("@zxcvbn-ts/language-en", () => ({ dictionary: {}, translations: { locale: "en" } }))
vi.mock("@zxcvbn-ts/language-ru", () => ({ dictionary: {}, translations: { locale: "ru" } }))

const renderRegister = (ui: () => React.JSX.Element = () => <Register />) =>
  renderWithRouter({
    ui,
    path: "/register",
    initialPath: "/register",
    authProvider: false,
    extraRoutes: [{ path: "/login", Component: () => <div>Sign in page</div> }],
  })

const fillValidForm = async (
  user: ReturnType<typeof userEvent.setup>,
  options: { email?: string; inviteCode?: string } = {}
) => {
  const { email = "student@example.com", inviteCode } = options
  await user.type(screen.getByLabelText(matchText("Name")), "Example Student")
  if (inviteCode !== undefined) {
    await user.click(screen.getByRole("combobox", { name: "Role" }))
    await user.click(screen.getByRole("option", { name: "Teacher" }))
    await user.type(screen.getByLabelText(matchText("Invite code")), inviteCode)
  }
  await user.type(screen.getByLabelText(matchText("Email")), email)
  await user.type(screen.getByLabelText(matchText("Password")), ACCEPTED_PASSWORD)
  await user.type(screen.getByLabelText(matchText("Confirm password")), ACCEPTED_PASSWORD)
}

describe("Register edge cases", () => {
  beforeEach(() => {
    passwordAnalysis.mode = "normal"
    passwordAnalysis.deferred = false
    passwordAnalysis.pending = []
  })

  afterEach(() => {
    for (const item of passwordAnalysis.pending.splice(0)) {
      item.resolve({ score: 3 })
    }
    cleanup()
    useRegistrationNoticeStore.getState().clear()
    vi.restoreAllMocks()
  })

  it("falls back to i18n.language for password strength analysis when resolvedLanguage is undefined", async () => {
    passwordAnalysis.mode = "locale"
    const customI18n = createSyncI18n(
      { en: { auth: authEn, common: commonEn } },
      { ns: ["auth", "common"], defaultNS: "common" }
    )
    customI18n.resolvedLanguage = undefined

    await renderRegister(() => (
      <I18nextProvider i18n={customI18n}>
        <Register />
      </I18nextProvider>
    ))

    const passwordInput = screen.getByLabelText(matchText("Password"))
    fireEvent.change(passwordInput, { target: { value: "example-strength-check" } })

    expect(await screen.findByText("Very weak")).toBeInTheDocument()
    expect(screen.queryByText("Excellent")).not.toBeInTheDocument()
  })

  it("clears the previous password strength score when the password is emptied before a deferred analysis settles", async () => {
    await renderRegister()
    const passwordInput = screen.getByLabelText(matchText("Password"))

    fireEvent.change(passwordInput, { target: { value: "First-Example-1!" } })
    expect(await screen.findByText("Good")).toBeInTheDocument()
    expect(screen.getByRole("progressbar", { hidden: true })).toHaveAttribute("aria-valuenow", "75")

    fireEvent.change(passwordInput, { target: { value: "" } })
    expect(screen.queryByRole("progressbar", { hidden: true })).not.toBeInTheDocument()

    passwordAnalysis.deferred = true
    fireEvent.change(passwordInput, { target: { value: "Second-Example-2!" } })

    const meter = screen.getByRole("progressbar", { hidden: true })
    expect(meter).not.toHaveAttribute("aria-valuenow")
    expect(screen.queryByText("Good")).not.toBeInTheDocument()

    await waitFor(() => expect(passwordAnalysis.pending).toHaveLength(1))
    await act(async () => {
      passwordAnalysis.pending[0]?.resolve({ score: 4 })
    })
    expect(screen.getByText("Excellent")).toBeInTheDocument()
  })

  it("shows the localized registration fallback error when a 400 response has no detail", async () => {
    server.use(http.post("*/auth/register", () => HttpResponse.json({}, { status: 400 })))
    const user = userEvent.setup()
    await renderRegister()

    await fillValidForm(user)
    await user.click(screen.getByRole("button", { name: "Sign up" }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Registration failed")
  })

  it("exposes input placeholders, the match requirement identifier, and the spaced sign-in prompt", async () => {
    const user = userEvent.setup()
    await renderRegister()

    expect(screen.getByLabelText(matchText("Name"))).toHaveAttribute("placeholder", "Full name")
    expect(screen.getByLabelText(matchText("Email"))).toHaveAttribute(
      "placeholder",
      "name@university.edu"
    )

    const matchItem = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Passwords match"))
    expect(matchItem).toHaveAttribute("data-requirement", "match")

    const loginLink = screen.getByRole("link", { name: "Sign in" })
    expect(loginLink.parentElement?.textContent).toBe("Already have an account? Sign in")

    await user.click(screen.getByRole("combobox", { name: "Role" }))
    await user.click(screen.getByRole("option", { name: "Teacher" }))
    expect(screen.getByLabelText(matchText("Invite code"))).toHaveAttribute(
      "placeholder",
      "ABCD-1234"
    )
  })

  it("tracks aria-invalid and invite error description across valid and invalid field states", async () => {
    const user = userEvent.setup()
    await renderRegister()

    await user.click(screen.getByRole("combobox", { name: "Role" }))
    await user.click(screen.getByRole("option", { name: "Teacher" }))

    const emailInput = screen.getByLabelText(matchText("Email"))
    const inviteInput = screen.getByLabelText(matchText("Invite code"))
    const passwordInput = screen.getByLabelText(matchText("Password"))
    const confirmInput = screen.getByLabelText(matchText("Confirm password"))

    for (const control of [emailInput, inviteInput, passwordInput, confirmInput]) {
      expect(control).toHaveAttribute("aria-invalid", "false")
    }
    expect(inviteInput).not.toHaveAttribute("aria-describedby")

    await user.click(screen.getByRole("button", { name: "Sign up" }))

    expect(await screen.findByText("Invalid email address")).toBeInTheDocument()
    for (const control of [emailInput, passwordInput, confirmInput]) {
      expect(control).toHaveAttribute("aria-invalid", "true")
    }

    await user.type(screen.getByLabelText(matchText("Name")), "Example Teacher")
    await user.type(emailInput, "teacher@example.com")
    await user.type(passwordInput, ACCEPTED_PASSWORD)
    await user.type(confirmInput, ACCEPTED_PASSWORD)
    await user.click(screen.getByRole("button", { name: "Sign up" }))

    expect(await screen.findByText("Invite code is required for this role")).toBeInTheDocument()
    expect(inviteInput).toHaveAttribute("aria-invalid", "true")
    expect(inviteInput).toHaveAttribute("aria-describedby", "register-invite-error")
    expect(inviteInput).toHaveAccessibleDescription("Invite code is required for this role")
  })

  it("preserves the student role value initially and when switching back from teacher", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/auth/register", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ status: "ok" })
      })
    )
    const user = userEvent.setup()
    await renderRegister()

    const roleSelect = screen.getByRole("combobox", { name: "Role" })
    expect(roleSelect).toHaveTextContent("Student")

    await user.click(roleSelect)
    await user.click(screen.getByRole("option", { name: "Teacher" }))
    expect(roleSelect).toHaveTextContent("Teacher")

    await user.click(roleSelect)
    await user.click(screen.getByRole("option", { name: "Student" }))
    expect(roleSelect).toHaveTextContent("Student")

    await fillValidForm(user)
    await user.click(screen.getByRole("button", { name: "Sign up" }))

    expect(await screen.findByText("Sign in page")).toBeInTheDocument()
    expect(payloads).toEqual([
      {
        full_name: "Example Student",
        email: "student@example.com",
        password: ACCEPTED_PASSWORD,
        role: "student",
        invite_code: "",
      },
    ])
  })

  it("submits the entered invite code in the registration payload for invite-required roles", async () => {
    const payloads: unknown[] = []
    server.use(
      http.post("*/auth/register", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ status: "ok" })
      })
    )
    const user = userEvent.setup()
    await renderRegister()

    await fillValidForm(user, {
      email: "teacher@example.com",
      inviteCode: "INVITE-CODE-2026",
    })
    await user.click(screen.getByRole("button", { name: "Sign up" }))

    expect(await screen.findByText("Sign in page")).toBeInTheDocument()
    expect(payloads).toEqual([
      {
        full_name: "Example Student",
        email: "teacher@example.com",
        password: ACCEPTED_PASSWORD,
        role: "teacher",
        invite_code: "INVITE-CODE-2026",
      },
    ])
  })

  it("describes the role combobox with both its hint and server error after a role rejection", async () => {
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json(
          { detail: [{ type: "enum", loc: ["body", "role"], msg: "invalid role", input: null }] },
          { status: 422 }
        )
      )
    )
    const user = userEvent.setup()
    await renderRegister()

    await fillValidForm(user)
    await user.click(screen.getByRole("button", { name: "Sign up" }))

    expect(await screen.findByText("Choose a role from the list")).toBeInTheDocument()
    const roleSelect = screen.getByRole("combobox", { name: "Role" })
    expect(roleSelect).toHaveAttribute(
      "aria-describedby",
      "register-role-description register-role-error"
    )
    expect(roleSelect).toHaveAccessibleDescription(
      "Invitation is optional Choose a role from the list"
    )
  })

  it("revalidates and clears an invalid email error when accepting a domain suggestion", async () => {
    const user = userEvent.setup()
    await renderRegister()

    const emailInput = screen.getByLabelText(matchText("Email"))
    await user.type(emailInput, "student@gmailcom")
    await user.tab()

    expect(await screen.findByText("Invalid email address")).toBeInTheDocument()
    expect(emailInput).toHaveAttribute("aria-invalid", "true")

    const suggestion = screen.getByRole("button", { name: "Fix to student@gmail.com" })
    await user.click(suggestion)

    expect(emailInput).toHaveValue("student@gmail.com")
    await waitFor(() => expect(emailInput).toHaveAttribute("aria-invalid", "false"))
    expect(screen.queryByText("Invalid email address")).not.toBeInTheDocument()
  })

  it("renders server errors for name, email, and invite code verbatim without re-translating i18n keys", async () => {
    const customI18n = createSyncI18n(
      {
        en: {
          auth: {
            ...authEn,
            fieldErrors: {
              ...authEn.fieldErrors,
              nameInvalid: "auth:fields.name",
              emailReserved: "auth:fields.email",
              inviteInvalid: "auth:fields.inviteCode",
            },
          },
          common: commonEn,
        },
      },
      { ns: ["auth", "common"], defaultNS: "common" }
    )
    server.use(
      http.post("*/auth/register", () =>
        HttpResponse.json(
          {
            detail: [
              { type: "value_error", loc: ["body", "full_name"], msg: "invalid", input: null },
              {
                type: "value_error",
                loc: ["body", "email"],
                msg: "special-use or reserved name",
                input: null,
              },
              { type: "value_error", loc: ["body", "invite_code"], msg: "invalid", input: null },
            ],
          },
          { status: 422 }
        )
      )
    )

    const user = userEvent.setup()
    await renderRegister(() => (
      <I18nextProvider i18n={customI18n}>
        <Register />
      </I18nextProvider>
    ))

    await fillValidForm(user, { inviteCode: "ABCD-1234" })
    await user.click(screen.getByRole("button", { name: "Sign up" }))

    expect(await screen.findByText("auth:fields.name")).toBeInTheDocument()
    expect(screen.getByText("auth:fields.email")).toBeInTheDocument()
    expect(screen.getByText("auth:fields.inviteCode")).toBeInTheDocument()
  })

  it("toggles Caps Lock warnings on keyUp for both password and confirmation inputs", async () => {
    await renderRegister()

    const passwordInput = screen.getByLabelText(matchText("Password"))
    const confirmInput = screen.getByLabelText(matchText("Confirm password"))

    for (const field of [passwordInput, confirmInput]) {
      fireEvent.keyUp(field, { key: "A", modifierCapsLock: true })
      expect(screen.getByText("Caps Lock is on")).toBeInTheDocument()

      fireEvent.keyUp(field, { key: "a", modifierCapsLock: false })
      expect(screen.queryByText("Caps Lock is on")).not.toBeInTheDocument()
    }
  })
})
