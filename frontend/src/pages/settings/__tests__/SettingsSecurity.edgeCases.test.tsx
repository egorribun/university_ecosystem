import { Suspense, type ReactNode } from "react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import type { UsePasswordChangeOptions } from "@/pages/settings/hooks/usePasswordChange"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  auth: {
    user: null as User | null,
    loading: false,
  },
  usePasswordChange: vi.fn(),
  email: {} as Record<string, unknown>,
  password: {} as Record<string, unknown>,
  totp: {} as Record<string, unknown>,
  emailMfa: {} as Record<string, unknown>,
  recovery: {} as Record<string, unknown>,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => mocks.auth,
}))

vi.mock("@/pages/settings/hooks", () => ({
  useEmailChange: () => mocks.email,
  usePasswordChange: (options: UsePasswordChangeOptions) => {
    mocks.usePasswordChange(options)
    return mocks.password
  },
  useTotpEnrollment: () => mocks.totp,
  useEmailMfa: () => mocks.emailMfa,
  useRecoveryCodes: () => mocks.recovery,
}))

vi.mock("@/pages/settings/sections", () => ({
  EmailSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  PasswordSection: () => <section />,
  RecoveryCodesSection: () => <section />,
}))

vi.mock("@/components/settings", () => ({
  Alert: ({ children, severity }: { children: ReactNode; severity: string }) => (
    <div role={severity === "error" ? "alert" : "status"}>{children}</div>
  ),
  AccordionSection: ({
    title,
    subtitle,
    children,
  }: {
    title: ReactNode
    subtitle: ReactNode
    children: ReactNode
  }) => (
    <section>
      <h3>{title}</h3>
      <p>{subtitle}</p>
      {children}
    </section>
  ),
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode
    onClick?: () => void
    disabled?: boolean
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  SectionCard: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SectionTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SectionSubtitle: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}))

vi.mock("@/components/mfa/TotpQrDisplay", () => ({
  TotpQrDisplay: () => <div />,
}))

vi.mock("@/components/mfa/OtpEntry", () => ({
  OtpEntry: () => <div />,
}))

import { SettingsSecurity } from "../SettingsSecurity"

const makeEmailState = () => ({
  emailValue: "",
  emailPassword: "",
  emailBusy: false,
  emailError: null,
  emailPasswordError: null,
  pendingEmail: null,
  setEmailValue: vi.fn(),
  setEmailPassword: vi.fn(),
  handleEmailSubmit: vi.fn(),
})

const makePasswordState = () => ({
  currentPasswordValue: "",
  newPasswordValue: "",
  confirmPasswordValue: "",
  passwordBusy: false,
  passwordError: null,
  currentPasswordError: null,
  isNewPasswordError: false,
  confirmPasswordMessage: null,
  setCurrentPasswordValue: vi.fn(),
  setNewPasswordValue: vi.fn(),
  setConfirmPasswordValue: vi.fn(),
  handlePasswordSubmit: vi.fn(),
})

const makeTotpState = () => ({
  totpDraft: null as { secret: string; otpauth_url: string } | null,
  totpBusy: false,
  totpError: null as string | null,
  activeTotp: [] as Array<{ id: string; label: string; created_at: string }>,
  handleStartTotp: vi.fn(),
  handleConfirmTotp: vi.fn(),
  handleCancelTotp: vi.fn(),
  handleDisableTotp: vi.fn(),
  formatDateTime: vi.fn(() => "Jan 15, 2026"),
})

const makeEmailMfaState = () => ({
  emailChallenge: null as {
    method: "email_otp"
    challenge_token: string
    challenge_expires_at: string
    delivery_hint?: string | null
  } | null,
  emailMfaBusy: false,
  emailMfaError: null as string | null,
  emailMfaEnabled: false,
  emailVerified: true,
  handleStartEmailMfa: vi.fn(),
  handleConfirmEmailMfa: vi.fn(),
  handleResendEmailMfa: vi.fn(),
  handleCancelEmailMfa: vi.fn(),
  handleDisableEmailMfa: vi.fn(),
})

const makeRecoveryState = () => ({
  recoveryCodes: null,
  recoveryBusy: false,
  recoveryError: null,
  recoveryCodesLeft: 0,
  handleGenerateRecoveryCodes: vi.fn(),
  handleDismissRecoveryCodes: vi.fn(),
})

describe("SettingsSecurity edge cases", () => {
  beforeEach(() => {
    mocks.auth = {
      user: { id: "user-42", email: "student@example.test", is_active: true },
      loading: false,
    }
    mocks.usePasswordChange.mockReset()
    mocks.email = makeEmailState()
    mocks.password = makePasswordState()
    mocks.totp = makeTotpState()
    mocks.emailMfa = makeEmailMfaState()
    mocks.recovery = makeRecoveryState()
  })

  afterEach(() => {
    cleanup()
  })

  it("loads settings and common namespaces lazily and renders security copy and email MFA cancel button", async () => {
    mocks.emailMfa = {
      ...makeEmailMfaState(),
      emailChallenge: {
        method: "email_otp",
        challenge_token: "example-challenge-token",
        challenge_expires_at: "2026-12-01T00:00:00Z",
        delivery_hint: "s***@example.test",
      },
    }
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsSecurity setSnackbar={vi.fn()} openStepUpFor={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByText(enSettings.security.subtitle)).toBeInTheDocument()
    expect(screen.getByText("Enter the code sent to s***@example.test.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.cancel })).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("passes user-scoped and fallback session query keys to password change", async () => {
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )
    const view = () => (
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsSecurity setSnackbar={vi.fn()} openStepUpFor={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    const { rerender } = render(view())
    await screen.findByText(enSettings.security.title)
    expect(mocks.usePasswordChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionsQueryKey: ["auth", "sessions", "user-42"],
      })
    )

    mocks.auth = { user: null, loading: false }
    rerender(view())
    expect(mocks.usePasswordChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionsQueryKey: ["auth", "sessions", "me"],
      })
    )
  })

  it("interpolates unnamed authenticator label, added timestamp, and pending setup description", async () => {
    mocks.totp = {
      ...makeTotpState(),
      activeTotp: [{ id: "totp-1", label: "", created_at: "2026-01-15T10:00:00Z" }],
      totpDraft: {
        secret: ["example", "totp", "value"].join("-"),
        otpauth_url: "otpauth://totp/example",
      },
      formatDateTime: () => "Jan 15, 2026",
    }
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsSecurity setSnackbar={vi.fn()} openStepUpFor={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByText("Authenticator 1")).toBeInTheDocument()
    expect(screen.getByText("Added on Jan 15, 2026")).toBeInTheDocument()
    expect(screen.getByText(enSettings.security.totp.pendingDescription)).toBeInTheDocument()
  })

  it("falls back to the account email and then an empty string for email MFA delivery hint", async () => {
    mocks.emailMfa = {
      ...makeEmailMfaState(),
      emailChallenge: {
        method: "email_otp",
        challenge_token: "example-challenge-token",
        challenge_expires_at: "2026-12-01T00:00:00Z",
      },
    }
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )
    const view = () => (
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsSecurity setSnackbar={vi.fn()} openStepUpFor={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    const { rerender } = render(view())
    expect(
      await screen.findByText("Enter the code sent to student@example.test.")
    ).toBeInTheDocument()

    mocks.auth = { user: null, loading: false }
    rerender(view())
    expect(screen.getByText("Enter the code sent to .")).toBeInTheDocument()
  })
})
