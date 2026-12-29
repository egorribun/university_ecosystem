import { act, StrictMode, type ReactNode } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { useForm, type SubmitHandler } from "react-hook-form"

import type { LoginValues } from "@/features/auth/schemas"
import { useLoginForm } from "@/hooks/auth/useLoginFlow"
import { LoginCredentialForm } from "./LoginCredentialForm"

type FormStub = Parameters<typeof LoginCredentialForm>[0]["form"]
type LinkStubProps = {
  to: string
  children: ReactNode
  className?: string
}

// Keep the form, native controls, and RHF real; navigation, the signed-out
// session and translated labels are outside this hydration regression.
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ login: async () => null, pendingMfa: null }),
  ChallengeLockedError: class extends Error {},
}))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => () => undefined,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { search: {} } }),
  Link: ({ to, children, className }: LinkStubProps) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

let root: Root | undefined
let container: HTMLDivElement | undefined

function Harness({
  onValid,
  submitting = false,
}: {
  onValid: SubmitHandler<LoginValues>
  submitting?: boolean
}) {
  const rhf = useForm<LoginValues>({
    defaultValues: { email: "", password: "", rememberEmail: false, trustDevice: false },
  })
  const form: FormStub = {
    form: rhf,
    caps: false,
    setCaps: () => undefined,
    showPassword: false,
    setShowPassword: () => undefined,
    emailSuggestion: "person@example.test",
    applySuggestion: () => undefined,
    handleEmailBlur: async () => undefined,
    activeEmail: "",
    submitting,
    submitError: undefined,
    onSubmit: async (event) => {
      await rhf.handleSubmit(onValid)(event)
    },
    pendingMfa: null,
    savedEmail: "",
  }
  return <LoginCredentialForm form={form} />
}

function renderServerMarkup(onValid: SubmitHandler<LoginValues>): string {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")!
  Object.defineProperty(globalThis, "window", { configurable: true, value: undefined })
  try {
    return renderToString(
      <StrictMode>
        <Harness onValid={onValid} />
      </StrictMode>
    )
  } finally {
    Object.defineProperty(globalThis, "window", originalWindow)
  }
}

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  container?.remove()
  container = undefined
})

it("keeps every server-rendered form control disabled before handlers attach", () => {
  const serverMarkup = document.createElement("div")
  serverMarkup.innerHTML = renderServerMarkup(vi.fn())

  expect(serverMarkup.querySelector("form")?.method).toBe("post")
  expect(serverMarkup.querySelector("#password")).toHaveAttribute("name", "password")
  const controls = serverMarkup.querySelectorAll("input, button")
  expect(controls).toHaveLength(7)
  for (const control of controls) {
    expect(control).toBeDisabled()
  }
  expect(serverMarkup.querySelector('a[href="/forgot-password"]')).not.toBeNull()
  expect(serverMarkup.querySelector('a[href="/register"]')).not.toBeNull()
})

it("hydrates without recovery and handles the first credential click exactly once", async () => {
  const onValid = vi.fn<SubmitHandler<LoginValues>>()
  const submittedPassword = crypto.randomUUID()
  const recoverableErrors: unknown[] = []
  container = document.createElement("div")
  container.innerHTML = renderServerMarkup(onValid)
  document.body.append(container)

  await act(async () => {
    root = hydrateRoot(
      container!,
      <StrictMode>
        <Harness onValid={onValid} />
      </StrictMode>,
      { onRecoverableError: (error) => recoverableErrors.push(error) }
    )
  })
  const ui = within(container)
  expect(recoverableErrors).toEqual([])
  expect(container.querySelector("form")?.method).toBe("post")
  for (const control of container.querySelectorAll("input, button")) {
    expect(control).toBeEnabled()
  }

  const user = userEvent.setup()
  await user.type(ui.getByRole("textbox", { name: "auth:fields.email" }), "person@example.test")
  await user.type(
    ui.getByLabelText("auth:fields.password", { selector: "input" }),
    submittedPassword
  )
  await user.click(ui.getByRole("button", { name: "auth:actions.signIn" }))
  await waitFor(() => expect(onValid).toHaveBeenCalledOnce())
  expect(onValid.mock.calls[0]?.[0]).toEqual({
    email: "person@example.test",
    password: submittedPassword,
    rememberEmail: false,
    trustDevice: false,
  })

  await act(async () => {
    root!.render(
      <StrictMode>
        <Harness onValid={onValid} submitting />
      </StrictMode>
    )
  })
  for (const control of container.querySelectorAll("input, button")) {
    expect(control).toBeDisabled()
  }
  expect(recoverableErrors).toEqual([])
})

function SavedAddressHarness() {
  return <LoginCredentialForm form={useLoginForm()} />
}

// The server knows nothing about the address this browser remembers.
it("hydrates the server's empty form, then fills the remembered address", async () => {
  const recoverableErrors: unknown[] = []
  container = document.createElement("div")
  container.innerHTML = renderToString(<SavedAddressHarness />)
  document.body.append(container)
  localStorage.setItem("auth:lastEmail", JSON.stringify("saved@example.test"))

  try {
    await act(async () => {
      root = hydrateRoot(container!, <SavedAddressHarness />, {
        onRecoverableError: (error) => recoverableErrors.push(error),
      })
    })

    const ui = within(container)
    expect(recoverableErrors).toEqual([])
    expect(ui.getByRole("textbox", { name: "auth:fields.email" })).toHaveValue("saved@example.test")
    expect(ui.getByRole("checkbox", { name: "auth:actions.rememberEmail" })).toBeChecked()
  } finally {
    localStorage.clear()
  }
})
