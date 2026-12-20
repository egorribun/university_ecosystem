import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enAuth from "@/i18n/locales/en/auth.json"
import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { PasswordSection } from "../PasswordSection"

function createProps() {
  return {
    setSnackbar: vi.fn(),
    currentPasswordValue: "",
    newPasswordValue: "",
    confirmPasswordValue: "",
    currentPasswordError: null as string | null,
    passwordError: null as string | null,
    isNewPasswordError: false,
    confirmPasswordMessage: null as string | null,
    passwordBusy: false,
    identityPending: false,
    onCurrentPasswordChange: vi.fn(),
    onNewPasswordChange: vi.fn(),
    onConfirmPasswordChange: vi.fn(),
    onSubmit: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  }
}

describe("PasswordSection edge cases", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads settings translations lazily and renders localized title, subtitle, labels, and submit button states", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
        auth: enAuth,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const props = createProps()

    const wrap = (nextProps: ReturnType<typeof createProps>) => (
      <LazyMotion features={domAnimation}>
        <I18nextProvider i18n={instance}>
          <PasswordSection {...nextProps} />
        </I18nextProvider>
      </LazyMotion>
    )

    const { rerender } = render(wrap(props))

    const accordion = await screen.findByRole("button", {
      name: enSettings.security.password.title,
    })
    expect(accordion).toHaveAccessibleDescription(enSettings.security.password.subtitle)
    expect(screen.getByText(enSettings.security.password.subtitle)).toBeInTheDocument()

    fireEvent.click(accordion)

    const currentField = screen.getByLabelText(enSettings.security.password.currentLabel)
    const newField = screen.getByLabelText(enSettings.security.password.newLabel)
    const confirmField = screen.getByLabelText(enSettings.security.password.confirmLabel)

    expect(currentField).toBeInTheDocument()
    expect(currentField).toHaveAttribute("type", "password")
    expect(newField).toBeInTheDocument()
    expect(newField).toHaveAttribute("type", "password")
    expect(confirmField).toBeInTheDocument()
    expect(confirmField).toHaveAttribute("type", "password")
    expect(
      screen.getByRole("button", { name: enSettings.security.password.updateButton })
    ).toBeEnabled()

    rerender(wrap({ ...props, passwordBusy: true }))

    expect(
      screen.getByRole("button", { name: enSettings.security.password.updating })
    ).toBeDisabled()
    expect(failedNamespaces).toEqual([])
  })

  it("cancels native form submission both when interactive and while identity is pending", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
        auth: enAuth,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const props = createProps()

    const wrap = (nextProps: ReturnType<typeof createProps>) => (
      <LazyMotion features={domAnimation}>
        <I18nextProvider i18n={instance}>
          <PasswordSection {...nextProps} />
        </I18nextProvider>
      </LazyMotion>
    )

    const { rerender } = render(wrap(props))

    const accordion = await screen.findByRole("button", {
      name: enSettings.security.password.title,
    })
    fireEvent.click(accordion)

    const currentField = screen.getByLabelText(enSettings.security.password.currentLabel)
    const form = currentField.closest("form")
    expect(form).not.toBeNull()
    if (!form) {
      throw new Error("Expected password update form")
    }

    const activeSubmit = new Event("submit", { bubbles: true, cancelable: true })
    fireEvent(form, activeSubmit)
    expect(activeSubmit.defaultPrevented).toBe(true)
    expect(props.onSubmit).toHaveBeenCalledOnce()

    rerender(wrap({ ...props, identityPending: true }))

    const pendingSubmit = new Event("submit", { bubbles: true, cancelable: true })
    fireEvent(form, pendingSubmit)
    expect(pendingSubmit.defaultPrevented).toBe(true)
    expect(props.onSubmit).toHaveBeenCalledOnce()
    expect(failedNamespaces).toEqual([])
  })
})
