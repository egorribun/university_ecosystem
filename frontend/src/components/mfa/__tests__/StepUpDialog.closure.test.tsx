import { useState, type ComponentProps } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosError, AxiosHeaders } from "axios"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { PendingMfaState } from "@/types/Auth"

const auth = vi.hoisted(() => ({
  value: {
    requireMfa: vi.fn(),
    submitMfaChallenge: vi.fn(),
    endExpiredSession: vi.fn(),
  },
}))

const challengeErrors = vi.hoisted(() => {
  class MockChallengeLockedError extends Error {
    refreshable: boolean

    constructor(message: string, options?: { refreshable?: boolean }) {
      super(message)
      this.name = "ChallengeLockedError"
      this.refreshable = Boolean(options?.refreshable)
    }
  }

  return { MockChallengeLockedError }
})

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => auth.value,
  ChallengeLockedError: challengeErrors.MockChallengeLockedError,
}))

const i18n = vi.hoisted(() => {
  const makeT =
    (language: string) =>
    (key: string, values?: { count?: number }): string => {
      if (key !== "mfa.otp.attemptsRemaining") return key
      const count = String(values?.count ?? "")
      return language === "ru" ? `осталось попыток: ${count}` : `${count} attempts remaining`
    }
  return {
    language: "en",
    namespaces: [] as unknown[],
    translators: { en: makeT("en"), ru: makeT("ru") } as Record<string, ReturnType<typeof makeT>>,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces?: unknown) => {
    i18n.namespaces.push(namespaces)
    return { t: i18n.translators[i18n.language], i18n: { language: i18n.language } }
  },
}))

const mfaApi = vi.hoisted(() => ({ resendEmailMfaChallenge: vi.fn() }))

vi.mock("@/api/mfa", () => ({
  resendEmailMfaChallenge: mfaApi.resendEmailMfaChallenge,
}))

vi.mock("@/components/mfa/OtpEntry", () => ({
  OtpEntry: ({
    method,
    loading,
    error,
    helperText,
    onSubmit,
    onErrorClear,
  }: {
    method?: string
    loading?: boolean
    error?: string | null
    helperText?: string | null
    onSubmit: (code: string) => Promise<void> | void
    onErrorClear?: () => void
  }) => (
    <div data-testid="otp-entry" data-method={method}>
      {error && <p>{error}</p>}
      {helperText && <p>{helperText}</p>}
      <button type="button" onClick={() => onErrorClear?.()}>
        otp-clear-error
      </button>
      <button type="button" disabled={loading} onClick={() => void onSubmit("123456")}>
        otp-submit
      </button>
    </div>
  ),
}))

import { StepUpDialog } from "@/components/mfa/StepUpDialog"

const makePending = (
  methodOverrides: Partial<PendingMfaState["methods"][number]> = {},
  methods?: PendingMfaState["methods"]
): PendingMfaState => ({
  status: "mfa_required",
  reason: "step-up",
  user_id: "0194d2e7-9b84-7f04-b2ff-c087ea96a257",
  session_id: "0194d2e7-9b84-7f04-b2ff-c087ea96a258",
  default_method: "totp",
  methods: methods ?? [
    {
      method: "totp",
      challenge_token: "challenge-token-1234567890",
      challenge_expires_at: "2026-08-01T12:00:00Z",
      attempt_count: 0,
      attempt_limit: 5,
      remaining_attempts: 2,
      ...methodOverrides,
    },
  ],
})

const renderDialog = (props: Partial<ComponentProps<typeof StepUpDialog>> = {}) =>
  render(<StepUpDialog open onClose={vi.fn()} {...props} />)

const StepUpDialogHarness = () => {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open step-up
      </button>
      {open ? <StepUpDialog open onClose={() => setOpen(false)} /> : null}
    </>
  )
}

const StepUpDialogSuccessHarness = () => {
  const [open, setOpen] = useState(false)
  const [completed, setCompleted] = useState(false)

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open step-up
      </button>
      {completed ? <span role="status">verified</span> : null}
      {open ? (
        <StepUpDialog open onClose={() => setOpen(false)} onCompleted={() => setCompleted(true)} />
      ) : null}
    </>
  )
}

const openStepUpDialogFromTrigger = async () => {
  const user = userEvent.setup()
  render(<StepUpDialogHarness />)
  const opener = screen.getByRole("button", { name: "open step-up" })
  await user.click(opener)
  const dialog = await screen.findByRole("dialog")
  await screen.findByTestId("otp-entry")
  return { user, opener, dialog }
}

beforeEach(() => {
  auth.value.requireMfa = vi.fn()
  auth.value.submitMfaChallenge.mockReset()
  auth.value.endExpiredSession.mockReset()
  mfaApi.resendEmailMfaChallenge.mockReset()
  i18n.language = "en"
  i18n.namespaces.length = 0
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("StepUpDialog closure", () => {
  it("renders a loading indicator while requireMfa is initializing and clears error via OtpEntry", async () => {
    const pendingChallenge = deferred<PendingMfaState | null>()
    auth.value.requireMfa.mockReturnValue(pendingChallenge.promise)
    auth.value.submitMfaChallenge.mockResolvedValueOnce(false)

    renderDialog()
    const loading = screen.getByRole("status")
    expect(loading).toHaveTextContent("common:statuses.loading")
    expect(loading.querySelector(".animate-spin")).toHaveClass("motion-reduce:animate-none")

    await act(async () => {
      pendingChallenge.resolve(makePending())
      await pendingChallenge.promise
    })

    expect(await screen.findByTestId("otp-entry")).toBeInTheDocument()
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "otp-clear-error" }))
    expect(screen.queryByText("mfa.stepUp.verifyFailed")).not.toBeInTheDocument()
  })

  it("returns null while closed, reports a missing challenge, and handles Escape", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    auth.value.requireMfa.mockResolvedValue(null)
    const { rerender } = render(<StepUpDialog open={false} onClose={onClose} />)

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    rerender(<StepUpDialog open onClose={onClose} />)
    expect(await screen.findByText("mfa.stepUp.requestFailed")).toBeInTheDocument()

    const preventedEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    })
    preventedEscape.preventDefault()
    window.dispatchEvent(preventedEscape)
    expect(onClose).not.toHaveBeenCalled()

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(<StepUpDialog open={false} onClose={onClose} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await user.click(document.body)

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("renders translated defaults and resets stale state across close and reopen", async () => {
    const onClose = vi.fn()
    auth.value.requireMfa.mockResolvedValueOnce(makePending()).mockResolvedValueOnce(null)

    const { rerender } = render(<StepUpDialog open onClose={onClose} />)
    expect(await screen.findByRole("heading", { name: "mfa.stepUp.title" })).toHaveClass(
      "text-lg",
      "font-semibold"
    )
    // A flat dialog surface over the shared overlay token, like the Settings dialogs.
    expect(screen.getByTestId("step-up-backdrop")).toHaveClass("bg-drawer-overlay")
    expect(screen.getByRole("dialog").firstElementChild).toHaveClass(
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface"
    )
    expect(screen.getByText("mfa.stepUp.description")).toBeInTheDocument()

    rerender(<StepUpDialog open={false} onClose={onClose} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    rerender(<StepUpDialog open onClose={onClose} />)

    expect(await screen.findByText("mfa.stepUp.requestFailed")).toBeInTheDocument()
    expect(screen.queryByTestId("otp-entry")).not.toBeInTheDocument()
  })

  it("shows Error and non-Error request failures", async () => {
    auth.value.requireMfa.mockRejectedValueOnce(new Error("request unavailable"))
    const first = renderDialog()
    expect(await screen.findByText("request unavailable")).toBeInTheDocument()
    first.unmount()

    auth.value.requireMfa.mockRejectedValueOnce("request failed")
    renderDialog()
    expect(await screen.findByText("mfa.stepUp.requestFailed")).toBeInTheDocument()
  })

  it("submits a challenge, forwards callbacks, and exposes remaining attempts", async () => {
    const user = userEvent.setup()
    const pending = makePending()
    auth.value.requireMfa.mockResolvedValue(pending)
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    const onCompleted = vi.fn()
    const onClose = vi.fn()

    renderDialog({ onCompleted, onClose, title: "Custom title", description: "Custom description" })

    expect(await screen.findByRole("heading", { name: "Custom title" })).toBeInTheDocument()
    expect(screen.getByText("Custom description")).toBeInTheDocument()
    expect(await screen.findByText("2 attempts remaining")).toBeInTheDocument()

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    await waitFor(() => {
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "totp",
        code: "123456",
        challengeToken: "challenge-token-1234567890",
      })
      expect(onCompleted).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it("submits the exact email OTP method selected by the challenge", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(
      makePending({ method: "email_otp", delivery_hint: "u***@example.com" })
    )
    auth.value.submitMfaChallenge.mockResolvedValue(true)

    renderDialog()
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))

    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "email_otp",
        code: "123456",
        challengeToken: "challenge-token-1234567890",
      })
    )
  })

  it("prefers the configured default method when several challenges are available", async () => {
    const user = userEvent.setup()
    const email = {
      method: "email_otp" as const,
      challenge_token: "email-token",
      challenge_expires_at: "2026-08-01T12:00:00Z",
      attempt_count: 0,
      attempt_limit: 5,
      remaining_attempts: 4,
    }
    const totp = {
      method: "totp" as const,
      challenge_token: "totp-token",
      challenge_expires_at: "2026-08-01T12:00:00Z",
      attempt_count: 0,
      attempt_limit: 5,
      remaining_attempts: 1,
    }
    auth.value.requireMfa.mockResolvedValue({
      ...makePending(),
      default_method: "email_otp",
      methods: [totp, email],
    })
    auth.value.submitMfaChallenge.mockResolvedValue(true)

    renderDialog()
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))

    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "email_otp",
        code: "123456",
        challengeToken: "email-token",
      })
    )
  })

  it("handles generic verification failures and missing attempt metadata", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: null, remaining_attempts: null })
    )
    auth.value.submitMfaChallenge.mockRejectedValueOnce(new Error("verification failed"))
    const onClose = vi.fn()

    renderDialog({ onClose })

    expect(await screen.findByTestId("otp-entry")).toBeInTheDocument()
    expect(screen.queryByText(/attempts remaining/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("verification failed")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "otp-submit" })).not.toBeDisabled()
  })

  it("shows the dialog's own localized copy, never the English API detail, for HTTP failures", async () => {
    const user = userEvent.setup()
    const httpError = (status: number, data: unknown) =>
      new AxiosError(
        `Request failed with status code ${status}`,
        "ERR_BAD_RESPONSE",
        undefined,
        null,
        {
          status,
          statusText: "",
          headers: {},
          config: { headers: new AxiosHeaders() },
          data,
        }
      )
    auth.value.requireMfa.mockRejectedValueOnce(httpError(404, { error: "missing" }))
    const first = renderDialog()
    expect(await screen.findByRole("alert")).toHaveTextContent("mfa.stepUp.requestFailed")
    first.unmount()

    auth.value.requireMfa.mockRejectedValueOnce(httpError(501, { error: "not implemented" }))
    const second = renderDialog()
    expect(await screen.findByRole("alert")).toHaveTextContent("auth:messages.serviceUnavailable")
    second.unmount()

    auth.value.requireMfa.mockResolvedValue(makePending())
    auth.value.submitMfaChallenge
      .mockRejectedValueOnce(httpError(400, { detail: "Invalid code" }))
      .mockRejectedValueOnce(httpError(502, "<html>Bad Gateway</html>"))
    renderDialog()
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
    expect(screen.queryByText("Invalid code")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("auth:messages.serviceUnavailable")).toBeInTheDocument()
    expect(screen.queryByText(/Request failed/)).not.toBeInTheDocument()
  })

  it("uses the fallback verification message for non-Error failures", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: 0, remaining_attempts: 0 })
    )
    auth.value.submitMfaChallenge.mockRejectedValueOnce("invalid code")

    renderDialog()

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
  })

  it("normalizes negative attempt counts and rejects invalid limits", async () => {
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: -1, remaining_attempts: -2 })
    )
    const { rerender } = renderDialog()

    await waitFor(() => expect(screen.getByTestId("otp-entry")).toBeInTheDocument())
    expect(screen.queryByText(/attempts remaining/)).not.toBeInTheDocument()

    rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: 5, remaining_attempts: -2 })
    )
    rerender(<StepUpDialog open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText("0 attempts remaining")).toBeInTheDocument())
  })

  it("refreshes a refreshable locked challenge and invokes the reset callback", async () => {
    const user = userEvent.setup()
    const refreshed = makePending({ remaining_attempts: 5 })
    auth.value.requireMfa.mockResolvedValueOnce(makePending()).mockResolvedValueOnce(refreshed)
    auth.value.submitMfaChallenge.mockRejectedValueOnce(
      new challengeErrors.MockChallengeLockedError("Locked", { refreshable: true })
    )
    const onChallengeReset = vi.fn()

    renderDialog({ onChallengeReset })
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))

    await waitFor(() => {
      expect(onChallengeReset).toHaveBeenCalledTimes(1)
      expect(screen.getByText("Locked")).toBeInTheDocument()
      expect(screen.getByText("5 attempts remaining")).toBeInTheDocument()
    })
  })

  it("keeps a non-refreshable lock error and handles a failed refresh", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(makePending())
    auth.value.submitMfaChallenge.mockRejectedValueOnce(
      new challengeErrors.MockChallengeLockedError("Permanently locked", { refreshable: false })
    )

    const { unmount: unmountFirst } = renderDialog()
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("Permanently locked")).toBeInTheDocument()
    expect(auth.value.requireMfa).toHaveBeenCalledTimes(1)
    unmountFirst()

    auth.value.requireMfa.mockReset()
    auth.value.requireMfa
      .mockResolvedValueOnce(makePending())
      .mockRejectedValueOnce(new Error("refresh unavailable"))
    auth.value.submitMfaChallenge.mockReset()
    auth.value.submitMfaChallenge.mockRejectedValueOnce(
      new challengeErrors.MockChallengeLockedError("Temporarily locked", { refreshable: true })
    )

    const { unmount } = renderDialog()
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("refresh unavailable")).toBeInTheDocument()
    unmount()
  })

  it("does not reset when a refreshable lock refresh returns no challenge", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValueOnce(makePending()).mockResolvedValueOnce(null)
    auth.value.submitMfaChallenge.mockRejectedValueOnce(
      new challengeErrors.MockChallengeLockedError("Locked", { refreshable: true })
    )
    const onChallengeReset = vi.fn()

    renderDialog({ onChallengeReset })
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    await waitFor(() => expect(screen.getByText("Locked")).toBeInTheDocument())
    expect(onChallengeReset).not.toHaveBeenCalled()
  })

  it("uses the request fallback when a locked challenge refresh rejects a non-Error", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValueOnce(makePending()).mockRejectedValueOnce("offline")
    auth.value.submitMfaChallenge.mockRejectedValueOnce(
      new challengeErrors.MockChallengeLockedError("Locked", { refreshable: true })
    )

    renderDialog()
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.requestFailed")).toBeInTheDocument()
  })

  it("renders no OTP control when the provider returns an empty method list", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending({}, []))

    renderDialog()

    await waitFor(() => expect(auth.value.requireMfa).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId("otp-entry")).not.toBeInTheDocument()
  })

  it("ignores a successful challenge response after unmount", async () => {
    let resolveChallenge!: (value: PendingMfaState) => void
    auth.value.requireMfa.mockReturnValueOnce(
      new Promise<PendingMfaState>((resolve) => {
        resolveChallenge = resolve
      })
    )
    const { unmount } = renderDialog()

    unmount()
    resolveChallenge(makePending())
    await Promise.resolve()

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("ignores a challenge request failure after unmount", async () => {
    let rejectChallenge!: (reason: unknown) => void
    auth.value.requireMfa.mockReturnValueOnce(
      new Promise<PendingMfaState | null>((_resolve, reject) => {
        rejectChallenge = reject
      })
    )
    const { unmount } = renderDialog()

    unmount()
    rejectChallenge(new Error("late failure"))
    await Promise.resolve()

    expect(screen.queryByText("late failure")).not.toBeInTheDocument()
  })

  it("does not request an MFA challenge while closed", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())

    render(<StepUpDialog open={false} onClose={vi.fn()} />)
    await Promise.resolve()

    expect(auth.value.requireMfa).not.toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("clears a stale request error after closing and reopening successfully", async () => {
    auth.value.requireMfa
      .mockRejectedValueOnce(new Error("first request failed"))
      .mockResolvedValueOnce(makePending())
    const { rerender } = render(<StepUpDialog open onClose={vi.fn()} />)

    expect(await screen.findByText("first request failed")).toBeInTheDocument()
    rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    rerender(<StepUpDialog open onClose={vi.fn()} />)

    expect(await screen.findByTestId("otp-entry")).toBeInTheDocument()
    expect(screen.queryByText("first request failed")).not.toBeInTheDocument()
  })

  it("marks the OTP control busy until verification settles", async () => {
    const user = userEvent.setup()
    let resolveSubmit!: (accepted: boolean) => void
    auth.value.requireMfa.mockResolvedValue(makePending())
    auth.value.submitMfaChallenge.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveSubmit = resolve
      })
    )
    const onClose = vi.fn()
    renderDialog({ onClose })

    const submit = await screen.findByRole("button", { name: "otp-submit" })
    await user.click(submit)
    expect(submit).toBeDisabled()

    resolveSubmit(true)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(submit).not.toBeDisabled()
  })

  it("rejects non-numeric attempt metadata instead of displaying misleading counts", async () => {
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: "5" as never, remaining_attempts: 2 })
    )
    const first = renderDialog()
    await waitFor(() => expect(screen.getByTestId("otp-entry")).toBeInTheDocument())
    expect(screen.queryByText(/attempts remaining/)).not.toBeInTheDocument()
    first.unmount()

    auth.value.requireMfa.mockReset()
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: 5, remaining_attempts: "2" as never })
    )
    renderDialog()
    await waitFor(() => expect(screen.getByTestId("otp-entry")).toBeInTheDocument())
    expect(screen.queryByText(/attempts remaining/)).not.toBeInTheDocument()
  })

  it("does not display attempts when the limit is zero or absent", async () => {
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: 0, remaining_attempts: 2 })
    )
    const first = renderDialog()
    await waitFor(() => expect(screen.getByTestId("otp-entry")).toBeInTheDocument())
    expect(screen.queryByText(/attempts remaining/)).not.toBeInTheDocument()
    first.unmount()

    auth.value.requireMfa.mockReset()
    auth.value.requireMfa.mockResolvedValue(
      makePending({ attempt_limit: null, remaining_attempts: 2 })
    )
    renderDialog()
    await waitFor(() => expect(screen.getByTestId("otp-entry")).toBeInTheDocument())
    expect(screen.queryByText(/attempts remaining/)).not.toBeInTheDocument()
  })

  it("exposes keyboard-safe backdrop and panel semantics", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    renderDialog()
    await screen.findByTestId("otp-entry")

    const backdrop = screen.getByTestId("step-up-backdrop")
    expect(backdrop).toHaveAttribute("aria-label", "common:buttons.close")
    expect(backdrop).toHaveAttribute("tabindex", "-1")
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAttribute("aria-labelledby", "step-up-dialog-title")
    expect(dialog.firstElementChild).toHaveAttribute("tabindex", "-1")
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toBeInTheDocument()
  })

  it("loads the auth and common namespaces it renders keys from", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    renderDialog()
    await screen.findByTestId("otp-entry")

    expect(i18n.namespaces.at(-1)).toEqual(["auth", "common"])
  })

  it("closes only on Escape, not on other keys", async () => {
    const onClose = vi.fn()
    auth.value.requireMfa.mockResolvedValue(makePending())
    renderDialog({ onClose })
    await screen.findByTestId("otp-entry")

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }))
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }))
    expect(onClose).not.toHaveBeenCalled()

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("never shows the previous challenge, error or busy state after reopening", async () => {
    const user = userEvent.setup()
    const verification = deferred<boolean>()
    auth.value.requireMfa.mockResolvedValueOnce(makePending())
    auth.value.submitMfaChallenge.mockReturnValueOnce(verification.promise)
    const onClose = vi.fn()
    const { rerender } = render(<StepUpDialog open onClose={onClose} />)

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(screen.getByRole("button", { name: "otp-submit" })).toBeDisabled()

    rerender(<StepUpDialog open={false} onClose={onClose} />)
    const pendingRefresh = deferred<PendingMfaState | null>()
    auth.value.requireMfa.mockReturnValueOnce(pendingRefresh.promise)
    rerender(<StepUpDialog open onClose={onClose} />)

    // The old challenge token must not be offered while the new one loads.
    expect(screen.queryByTestId("otp-entry")).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    pendingRefresh.resolve(makePending({ challenge_token: "fresh-challenge-token-000000" }))
    const submit = await screen.findByRole("button", { name: "otp-submit" })
    expect(submit).not.toBeDisabled()
  })

  it("does not carry a request error into a reopened dialog", async () => {
    auth.value.requireMfa.mockResolvedValueOnce(null)
    const { rerender } = render(<StepUpDialog open onClose={vi.fn()} />)
    expect(await screen.findByRole("alert")).toHaveTextContent("mfa.stepUp.requestFailed")

    rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    auth.value.requireMfa.mockReturnValueOnce(deferred<PendingMfaState | null>().promise)
    rerender(<StepUpDialog open onClose={vi.fn()} />)

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("re-requests with the current auth provider and clears its earlier failure", async () => {
    const firstRequest = vi.fn().mockResolvedValue(null)
    auth.value.requireMfa = firstRequest
    const { rerender } = render(<StepUpDialog open onClose={vi.fn()} />)
    expect(await screen.findByRole("alert")).toHaveTextContent("mfa.stepUp.requestFailed")

    const secondRequest = vi.fn().mockResolvedValue(makePending())
    auth.value.requireMfa = secondRequest
    rerender(<StepUpDialog open onClose={vi.fn()} />)

    expect(await screen.findByTestId("otp-entry")).toBeInTheDocument()
    expect(secondRequest).toHaveBeenCalledOnce()
    expect(firstRequest).toHaveBeenCalledOnce()
    expect(screen.queryByText("mfa.stepUp.requestFailed")).not.toBeInTheDocument()
  })

  it("ignores a superseded request that settles after the dialog was reopened", async () => {
    const stale = deferred<PendingMfaState | null>()
    auth.value.requireMfa.mockReturnValueOnce(stale.promise)
    const { rerender } = render(<StepUpDialog open onClose={vi.fn()} />)

    rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    auth.value.requireMfa.mockResolvedValueOnce(null)
    rerender(<StepUpDialog open onClose={vi.fn()} />)
    expect(await screen.findByRole("alert")).toHaveTextContent("mfa.stepUp.requestFailed")

    await act(async () => {
      stale.resolve(null)
      await stale.promise
    })
    expect(screen.getByRole("alert")).toHaveTextContent("mfa.stepUp.requestFailed")
  })

  it("ignores a superseded request failure after the dialog was reopened", async () => {
    const stale = deferred<PendingMfaState | null>()
    auth.value.requireMfa.mockReturnValueOnce(stale.promise)
    const { rerender } = render(<StepUpDialog open onClose={vi.fn()} />)

    rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    auth.value.requireMfa.mockReturnValueOnce(deferred<PendingMfaState | null>().promise)
    rerender(<StepUpDialog open onClose={vi.fn()} />)

    await act(async () => {
      stale.reject(new Error("superseded failure"))
      await stale.promise.catch(() => undefined)
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("superseded failure")).not.toBeInTheDocument()
  })

  it("clears the previous verification error while a retry is verifying", async () => {
    const user = userEvent.setup()
    const retry = deferred<boolean>()
    auth.value.requireMfa.mockResolvedValue(makePending())
    auth.value.submitMfaChallenge
      .mockRejectedValueOnce(new Error("verification failed"))
      .mockReturnValueOnce(retry.promise)
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("verification failed")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    expect(screen.queryByText("verification failed")).not.toBeInTheDocument()

    await act(async () => {
      retry.resolve(true)
      await retry.promise
    })
  })

  it("invokes the latest completion callbacks passed by the parent", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(makePending())
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    const staleClose = vi.fn()
    const staleCompleted = vi.fn()
    const { rerender } = render(
      <StepUpDialog open onClose={staleClose} onCompleted={staleCompleted} />
    )
    await screen.findByTestId("otp-entry")

    const onClose = vi.fn()
    const onCompleted = vi.fn()
    rerender(<StepUpDialog open onClose={onClose} onCompleted={onCompleted} />)
    await user.click(screen.getByRole("button", { name: "otp-submit" }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onCompleted).toHaveBeenCalledOnce()
    expect(staleClose).not.toHaveBeenCalled()
    expect(staleCompleted).not.toHaveBeenCalled()
  })

  it("re-translates the remaining attempts when the language changes", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending({ remaining_attempts: 3 }))
    const { rerender } = renderDialog()
    expect(await screen.findByText("3 attempts remaining")).toBeInTheDocument()

    i18n.language = "ru"
    rerender(<StepUpDialog open onClose={vi.fn()} />)

    expect(await screen.findByText("осталось попыток: 3")).toBeInTheDocument()
  })

  it("associates the dialog with its visible description", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    const { dialog } = await openStepUpDialogFromTrigger()

    expect(dialog).toHaveAttribute("aria-describedby", "step-up-dialog-description")
    expect(screen.getByText("mfa.stepUp.description")).toHaveAttribute(
      "id",
      "step-up-dialog-description"
    )
  })

  it("keeps focus inside the dialog when tabbing from its last control", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    const { user, dialog } = await openStepUpDialogFromTrigger()
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button:not([disabled])"))
    const lastButton = buttons.at(-1)!
    lastButton.focus()
    await user.tab()
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
  })

  it("restores focus to the trigger after the dialog closes", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    const { user, opener } = await openStepUpDialogFromTrigger()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("restores focus to the trigger after successful verification closes the dialog", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    const user = userEvent.setup()
    render(<StepUpDialogSuccessHarness />)

    const opener = screen.getByRole("button", { name: "open step-up" })
    await user.click(opener)
    await screen.findByTestId("otp-entry")
    await user.click(screen.getByRole("button", { name: "otp-submit" }))

    expect(await screen.findByRole("status")).toHaveTextContent("verified")
    await waitFor(() => expect(opener).toHaveFocus())
  })
})

describe("StepUpDialog factors", () => {
  const totp = {
    method: "totp" as const,
    challenge_token: "totp-token",
    challenge_expires_at: "2026-08-01T12:00:00Z",
    attempt_count: 0,
    attempt_limit: 5,
    remaining_attempts: 5,
  }
  const email = {
    method: "email_otp" as const,
    challenge_token: "email-token",
    challenge_expires_at: "2026-08-01T12:00:00Z",
    delivery_hint: "u***@example.com",
    resend_available_at: "2020-01-01T00:00:00Z",
  }
  const both = (defaultMethod: "totp" | "email_otp" = "totp"): PendingMfaState => ({
    ...makePending(),
    default_method: defaultMethod,
    methods: [totp, email],
  })
  const httpError = (status: number, data: unknown) =>
    new AxiosError("failed", "ERR_BAD_RESPONSE", undefined, null, {
      status,
      statusText: "",
      headers: {},
      config: { headers: new AxiosHeaders() },
      data,
    })

  it("switches between the available factors and submits the one on screen", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both())
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    renderDialog()

    expect(await screen.findByTestId("otp-entry")).toHaveAttribute("data-method", "totp")
    expect(screen.queryByRole("button", { name: "mfa.otp.methods.totp" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "mfa.otp.methods.email_otp" }))
    expect(screen.getByTestId("otp-entry")).toHaveAttribute("data-method", "email_otp")

    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "email_otp",
        code: "123456",
        challengeToken: "email-token",
      })
    )

    await user.click(screen.getByRole("button", { name: "mfa.otp.methods.totp" }))
    expect(screen.getByTestId("otp-entry")).toHaveAttribute("data-method", "totp")
  })

  it("offers no switch when the account has one factor", async () => {
    auth.value.requireMfa.mockResolvedValue(makePending())
    renderDialog()

    await screen.findByTestId("otp-entry")
    expect(screen.queryByRole("button", { name: "mfa.otp.methods.email_otp" })).toBeNull()
    expect(screen.queryByRole("button", { name: "mfa.email.resend" })).toBeNull()
  })

  it("sends a new email code and verifies it with the rotated token", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    mfaApi.resendEmailMfaChallenge.mockResolvedValue({
      ...email,
      challenge_token: "email-token-rotated",
      resend_available_at: new Date(Date.now() + 60_000).toISOString(),
    })
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    expect(mfaApi.resendEmailMfaChallenge).toHaveBeenCalledWith("email-token")
    expect(await screen.findByRole("button", { name: /mfa\.email\.resendIn/ })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "email_otp",
        code: "123456",
        challengeToken: "email-token-rotated",
      })
    )
  })

  it.each([
    ["signs out without an error", 401, 1],
    ["keeps a rejected request on screen", 400, 0],
  ])("%s when a resend answers %i", async (_name, status, signOuts) => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    mfaApi.resendEmailMfaChallenge.mockRejectedValue(httpError(status, {}))
    renderDialog()

    const resend = await screen.findByRole("button", { name: "mfa.email.resend" })
    await user.click(resend)

    await waitFor(() => expect(resend).toBeEnabled())
    expect(auth.value.endExpiredSession).toHaveBeenCalledTimes(signOuts)
    expect(screen.queryAllByText("mfa.errors.generic")).toHaveLength(1 - signOuts)
  })

  it("keeps the authenticator challenge when only the email code was resent", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    mfaApi.resendEmailMfaChallenge.mockResolvedValue({ ...email, challenge_token: "rotated" })
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.otp.methods.email_otp" }))
    await user.click(screen.getByRole("button", { name: "mfa.email.resend" }))
    await waitFor(() => expect(mfaApi.resendEmailMfaChallenge).toHaveBeenCalled())
    await user.click(await screen.findByRole("button", { name: "mfa.otp.methods.totp" }))
    await user.click(screen.getByRole("button", { name: "otp-submit" }))

    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "totp",
        code: "123456",
        challengeToken: "totp-token",
      })
    )
  })

  it("explains a rejected or rate-limited resend in the dialog's language", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    mfaApi.resendEmailMfaChallenge
      .mockRejectedValueOnce(httpError(429, { detail: "MFA request rejected" }))
      .mockRejectedValueOnce(httpError(400, { detail: "MFA request rejected" }))
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    expect(await screen.findByText("auth:messages.rateLimited")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "mfa.email.resend" }))
    expect(await screen.findByText("mfa.errors.generic")).toBeInTheDocument()
    expect(screen.queryByText("MFA request rejected")).toBeNull()
  })

  it("disables the resend while the server's wait has not passed", async () => {
    auth.value.requireMfa.mockResolvedValue({
      ...makePending(),
      default_method: "email_otp",
      methods: [{ ...email, resend_available_at: new Date(Date.now() + 60_000).toISOString() }],
    })
    renderDialog()

    expect(await screen.findByRole("button", { name: /mfa\.email\.resendIn/ })).toBeDisabled()
  })

  it("ignores a resend that settles after the dialog was closed", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    const pendingResend = deferred<typeof email>()
    mfaApi.resendEmailMfaChallenge.mockReturnValue(pendingResend.promise)
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    pendingResend.resolve({ ...email, challenge_token: "late-token" })
    await act(async () => {
      await pendingResend.promise
    })
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ challengeToken: "email-token" })
    )
  })

  it("ignores a resend failure that settles after the dialog was closed", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    const pendingResend = deferred<typeof email>()
    mfaApi.resendEmailMfaChallenge.mockReturnValue(pendingResend.promise)
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    pendingResend.reject(httpError(400, {}))
    await act(async () => {
      await pendingResend.promise.catch(() => undefined)
    })
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    await screen.findByTestId("otp-entry")
    expect(screen.queryByText("mfa.errors.generic")).toBeNull()
  })

  it("redeems a recovery code against the challenge on screen", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    mfaApi.resendEmailMfaChallenge.mockResolvedValue({
      ...email,
      challenge_token: "email-token-rotated",
    })
    const onCompleted = vi.fn()
    renderDialog({ onCompleted })

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    await waitFor(() => expect(mfaApi.resendEmailMfaChallenge).toHaveBeenCalled())
    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    const input = screen.getByLabelText("mfa.recovery.inputLabel")
    await waitFor(() => expect(input).toHaveFocus())
    await user.type(input, "  AAAA-BBBB  ")
    await user.click(screen.getByRole("button", { name: "mfa.recovery.submit" }))

    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "recovery_code",
        code: "AAAA-BBBB",
        challengeToken: "email-token-rotated",
      })
    )
    expect(onCompleted).toHaveBeenCalled()
  })

  it("requires a recovery code and shows a rejected one", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    auth.value.submitMfaChallenge.mockRejectedValueOnce(
      httpError(400, { detail: "MFA verification failed" })
    )
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    await user.click(screen.getByRole("button", { name: "mfa.recovery.submit" }))
    expect(screen.getByRole("alert")).toHaveTextContent("mfa.recovery.required")
    expect(auth.value.submitMfaChallenge).not.toHaveBeenCalled()

    await user.type(screen.getByLabelText("mfa.recovery.inputLabel"), "WRONG")
    expect(screen.queryByText("mfa.recovery.required")).toBeNull()
    await user.click(screen.getByRole("button", { name: "mfa.recovery.submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
    expect(screen.queryByText("MFA verification failed")).toBeNull()
    expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ method: "recovery_code", challengeToken: "totp-token" })
    )

    await user.type(screen.getByLabelText("mfa.recovery.inputLabel"), "X")
    expect(screen.queryByText("mfa.stepUp.verifyFailed")).toBeNull()
  })

  it("returns from the recovery field to the code entry and clears it", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(screen.queryByTestId("otp-entry")).toBeNull()
    await user.type(screen.getByLabelText("mfa.recovery.inputLabel"), "ABC")
    await user.click(screen.getByRole("button", { name: "mfa.recovery.useOtp" }))
    expect(await screen.findByTestId("otp-entry")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(screen.getByLabelText("mfa.recovery.inputLabel")).toHaveValue("")
  })

  it("starts from the default factor again after the dialog is reopened", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.otp.methods.email_otp" }))
    await user.click(screen.getByRole("button", { name: "mfa.recovery.useRecovery" }))
    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    expect(await screen.findByTestId("otp-entry")).toHaveAttribute("data-method", "totp")
    expect(screen.queryByLabelText("mfa.recovery.inputLabel")).toBeNull()
  })

  it("resets a rotated email challenge after closing and reopening the dialog", async () => {
    const user = userEvent.setup()
    const freshEmail = {
      ...email,
      challenge_token: "fresh-email-token",
      resend_available_at: "2020-01-01T00:00:00Z",
    }
    auth.value.requireMfa.mockResolvedValueOnce(both("email_otp")).mockResolvedValueOnce({
      ...makePending(),
      default_method: "email_otp",
      methods: [totp, freshEmail],
    })
    auth.value.submitMfaChallenge.mockResolvedValue(true)
    mfaApi.resendEmailMfaChallenge.mockResolvedValueOnce({
      ...email,
      challenge_token: "email-token-rotated",
      resend_available_at: new Date(Date.now() + 60_000).toISOString(),
    })
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    expect(await screen.findByRole("button", { name: /mfa\.email\.resendIn/ })).toBeDisabled()

    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    expect(await screen.findByRole("button", { name: "mfa.email.resend" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "otp-submit" }))

    await waitFor(() =>
      expect(auth.value.submitMfaChallenge).toHaveBeenCalledWith({
        method: "email_otp",
        code: "123456",
        challengeToken: "fresh-email-token",
      })
    )
  })

  it("disables email resend while verification is in flight", async () => {
    const user = userEvent.setup()
    const verification = deferred<boolean>()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    auth.value.submitMfaChallenge.mockReturnValueOnce(verification.promise)
    renderDialog()

    const resend = await screen.findByRole("button", { name: "mfa.email.resend" })
    expect(resend).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "otp-submit" }))
    expect(resend).toBeDisabled()

    await act(async () => {
      verification.resolve(true)
      await verification.promise
    })
  })

  it("keeps resend disabled for an active resend even when a superseded resend finishes", async () => {
    const user = userEvent.setup()
    const firstResend = deferred<typeof email>()
    const secondResend = deferred<typeof email>()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    mfaApi.resendEmailMfaChallenge
      .mockReturnValueOnce(firstResend.promise)
      .mockReturnValueOnce(secondResend.promise)
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    expect(screen.getByRole("button", { name: "mfa.email.resend" })).toBeDisabled()

    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    const activeResend = await screen.findByRole("button", { name: "mfa.email.resend" })
    await user.click(activeResend)
    expect(activeResend).toBeDisabled()

    await act(async () => {
      firstResend.resolve({ ...email, challenge_token: "superseded-token" })
      await firstResend.promise
    })
    expect(activeResend).toBeDisabled()

    await act(async () => {
      secondResend.resolve({ ...email, challenge_token: "active-token" })
      await secondResend.promise
    })
    expect(activeResend).toBeEnabled()
  })

  it("clears an active verification error when starting an email resend", async () => {
    const user = userEvent.setup()
    const pendingResend = deferred<typeof email>()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    auth.value.submitMfaChallenge.mockResolvedValueOnce(false)
    mfaApi.resendEmailMfaChallenge.mockReturnValueOnce(pendingResend.promise)
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "mfa.email.resend" }))
    expect(screen.queryByText("mfa.stepUp.verifyFailed")).toBeNull()

    await act(async () => {
      pendingResend.resolve({ ...email, challenge_token: "email-token-rotated" })
      await pendingResend.promise
    })
  })

  it("ignores a superseded resend failure that rejects after the reopened dialog loads", async () => {
    const user = userEvent.setup()
    const pendingResend = deferred<typeof email>()
    auth.value.requireMfa.mockResolvedValue(both("email_otp"))
    mfaApi.resendEmailMfaChallenge.mockReturnValueOnce(pendingResend.promise)
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.email.resend" }))
    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)
    await screen.findByTestId("otp-entry")

    await act(async () => {
      pendingResend.reject(httpError(400, {}))
      await pendingResend.promise.catch(() => undefined)
    })

    expect(screen.queryByText("mfa.errors.generic")).toBeNull()
  })

  it("clears recovery input and validation error when closing and reopening the dialog", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    const view = renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    await user.type(screen.getByLabelText("mfa.recovery.inputLabel"), "OLD-CODE")
    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(screen.getByLabelText("mfa.recovery.inputLabel")).toHaveValue("")

    await user.click(screen.getByRole("button", { name: "mfa.recovery.submit" }))
    expect(screen.getByRole("alert")).toHaveTextContent("mfa.recovery.required")
    view.rerender(<StepUpDialog open={false} onClose={vi.fn()} />)
    view.rerender(<StepUpDialog open onClose={vi.fn()} />)

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(screen.getByLabelText("mfa.recovery.inputLabel")).toHaveValue("")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("prevents native form submission when submitting a recovery code", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    auth.value.submitMfaChallenge.mockResolvedValueOnce(true)
    renderDialog({ onClose })

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    const input = screen.getByLabelText("mfa.recovery.inputLabel")
    await user.type(input, "RECOV-1234")

    expect(fireEvent.submit(input.closest("form")!)).toBe(false)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    await act(async () => {
      await Promise.resolve()
    })
  })

  it("clears a factor verification error when opening recovery or switching factors", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    auth.value.submitMfaChallenge.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(screen.queryByText("mfa.stepUp.verifyFailed")).toBeNull()

    await user.click(screen.getByRole("button", { name: "mfa.recovery.useOtp" }))
    await user.click(await screen.findByRole("button", { name: "otp-submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "mfa.otp.methods.email_otp" }))
    expect(screen.getByTestId("otp-entry")).toHaveAttribute("data-method", "email_otp")
    expect(screen.queryByText("mfa.stepUp.verifyFailed")).toBeNull()
  })

  it("clears recovery server and validation errors when returning to code entry", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    auth.value.submitMfaChallenge.mockResolvedValueOnce(false)
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    await user.type(screen.getByLabelText("mfa.recovery.inputLabel"), "WRONG")
    await user.click(screen.getByRole("button", { name: "mfa.recovery.submit" }))
    expect(await screen.findByText("mfa.stepUp.verifyFailed")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "mfa.recovery.useOtp" }))
    expect(await screen.findByTestId("otp-entry")).toBeInTheDocument()
    expect(screen.queryByText("mfa.stepUp.verifyFailed")).toBeNull()

    await user.click(screen.getByRole("button", { name: "mfa.recovery.useRecovery" }))
    await user.click(screen.getByRole("button", { name: "mfa.recovery.submit" }))
    expect(screen.getByRole("alert")).toHaveTextContent("mfa.recovery.required")
    await user.click(screen.getByRole("button", { name: "mfa.recovery.useOtp" }))
    await screen.findByTestId("otp-entry")
    await user.click(screen.getByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("renders the recovery heading and instructions inside the recovery form", async () => {
    const user = userEvent.setup()
    auth.value.requireMfa.mockResolvedValue(both("totp"))
    renderDialog()

    await user.click(await screen.findByRole("button", { name: "mfa.recovery.useRecovery" }))
    expect(
      screen.getByRole("heading", { level: 3, name: "mfa.recovery.heading" })
    ).toBeInTheDocument()
    expect(screen.getByText("mfa.recovery.description")).toBeInTheDocument()
  })
})
