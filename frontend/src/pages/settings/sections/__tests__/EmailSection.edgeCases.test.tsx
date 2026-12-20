import { Suspense } from "react"
import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { EmailSection } from "../EmailSection"

const SAMPLE_INPUT = ["example", "input"].join("-")

const makeProps = () => ({
  setSnackbar: vi.fn(),
  emailValue: "student@example.test",
  emailPassword: SAMPLE_INPUT,
  emailBusy: false,
  identityPending: false,
  emailError: null,
  emailPasswordError: null,
  pendingEmail: null,
  onEmailChange: vi.fn(),
  onPasswordChange: vi.fn(),
  onSubmit: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
})

describe("EmailSection edge cases", () => {
  afterEach(() => {
    cleanup()
  })

  it("loads settings and common namespaces lazily and renders translated headings, labels, and save button", async () => {
    const user = userEvent.setup()
    const props = makeProps()
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <EmailSection {...props} />
        </Suspense>
      </I18nextProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 2, name: enSettings.security.account.title })
    ).toBeInTheDocument()
    expect(screen.getByText(enSettings.security.account.subtitle)).toBeVisible()

    const emailToggle = screen.getByRole("button", { name: enSettings.security.email.title })
    expect(emailToggle).toHaveAccessibleDescription(enSettings.security.email.subtitle)

    await user.click(emailToggle)

    const newEmailField = screen.getByLabelText(enSettings.security.email.newLabel)
    const passwordField = screen.getByLabelText(enSettings.security.email.passwordLabel)
    const saveButton = screen.getByRole("button", { name: enCommon.buttons.save })

    expect(newEmailField).toHaveAttribute("type", "email")
    expect(newEmailField).toHaveValue("student@example.test")
    expect(passwordField).toHaveAttribute("type", "password")
    expect(passwordField).toHaveValue(SAMPLE_INPUT)
    expect(saveButton).toBeEnabled()
    expect(failedNamespaces).toEqual([])
  })

  it("prevents native form submission both when ready and while identity is pending", async () => {
    const user = userEvent.setup()
    const props = makeProps()
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )

    const { rerender } = render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <EmailSection {...props} />
        </Suspense>
      </I18nextProvider>
    )

    const emailToggle = await screen.findByRole("button", {
      name: enSettings.security.email.title,
    })
    await user.click(emailToggle)

    const saveButton = screen.getByRole("button", { name: enCommon.buttons.save })
    const form = saveButton.closest("form")
    expect(form).not.toBeNull()

    const activeSubmit = new Event("submit", { bubbles: true, cancelable: true })
    act(() => {
      form?.dispatchEvent(activeSubmit)
    })
    expect(activeSubmit.defaultPrevented).toBe(true)
    expect(props.onSubmit).toHaveBeenCalledTimes(1)

    rerender(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <EmailSection {...props} identityPending />
        </Suspense>
      </I18nextProvider>
    )

    const pendingSubmit = new Event("submit", { bubbles: true, cancelable: true })
    act(() => {
      form?.dispatchEvent(pendingSubmit)
    })
    expect(pendingSubmit.defaultPrevented).toBe(true)
    expect(props.onSubmit).toHaveBeenCalledTimes(1)
  })
})
