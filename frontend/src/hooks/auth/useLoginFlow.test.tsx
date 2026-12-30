import { render, renderHook, act, waitFor, screen, fireEvent } from "@testing-library/react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { AxiosError, AxiosHeaders } from "axios"

import { resolveAuthErrorMessage, useLoginForm, useMfaFlow } from "./useLoginFlow"
import { ChallengeLockedError } from "@/types/Auth"
import type { LoginOutcome, PendingMfaState } from "@/types/Auth"
import { MfaChallengeView } from "@/components/auth/MfaChallengeView"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"

// ---------------------------------------------------------------------------
// Module mocks — auth API + router. No real network.
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  login: vi.fn((..._a: unknown[]) => Promise.resolve(null as LoginOutcome)),
  submitMfaChallenge: vi.fn((..._a: unknown[]) => Promise.resolve(true)),
  resendEmailMfaChallenge: vi.fn(),
  pendingMfa: null as PendingMfaState | null,
  navigate: vi.fn(),
  routerSearch: {} as Record<string, unknown>,
  routerState: null as unknown,
  suggestEmailDomain: vi.fn((v: string) => v),
}))

vi.mock("@/contexts/AuthContext", async () => {
  const { ChallengeLockedError: RealChallengeLockedError } =
    await vi.importActual<typeof import("@/types/Auth")>("@/types/Auth")
  return {
    useAuth: () => ({
      login: mocks.login,
      submitMfaChallenge: mocks.submitMfaChallenge,
      pendingMfa: mocks.pendingMfa,
    }),
    ChallengeLockedError: RealChallengeLockedError,
  }
})

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { search: mocks.routerSearch, state: mocks.routerState } }),
}))

vi.mock("@/api/mfa", () => ({
  resendEmailMfaChallenge: mocks.resendEmailMfaChallenge,
}))

vi.mock("@/utils/authUtils", () => ({
  suggestEmailDomain: mocks.suggestEmailDomain,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.login.mockReset().mockResolvedValue("signed-in")
  // A case may queue both actions but exercise only one. Clear unused once
  // responses as well as call history before installing the next defaults.
  mocks.submitMfaChallenge.mockReset().mockResolvedValue(true)
  mocks.resendEmailMfaChallenge.mockReset().mockResolvedValue({
    method: "email_otp",
    challenge_token: "ct-email-rotated",
    challenge_expires_at: "2026-08-25T16:00:00Z",
    resend_available_at: "2026-08-25T15:51:00Z",
  })
  mocks.pendingMfa = null
  mocks.routerSearch = {}
  mocks.routerState = null
  mocks.suggestEmailDomain.mockImplementation((v: string) => v)
  try {
    window.localStorage.clear()
  } catch {
    /* ignore */
  }
})

const mfaLogin = (resendAvailableAt = "2020-01-01T00:00:00Z"): PendingMfaState => ({
  status: "mfa_required",
  user_id: "u-1",
  reason: "login",
  methods: [
    {
      method: "totp",
      challenge_token: "ct-totp",
    } as PendingMfaState["methods"][number],
    {
      method: "email_otp",
      challenge_token: "ct-email",
      challenge_expires_at: "2026-08-25T16:00:00Z",
      delivery_hint: "u***@example.com",
      resend_available_at: resendAvailableAt,
    } as PendingMfaState["methods"][number],
  ],
})

const pendingLoginWithMethods = (methods: PendingMfaState["methods"]): PendingMfaState => ({
  status: "mfa_required",
  user_id: "u-1",
  reason: "login",
  methods,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

describe("resolveAuthErrorMessage", () => {
  it("never shows the transport message of an Axios failure without a detail", () => {
    const response = (status: number, data: unknown) => ({
      status,
      headers: {},
      data,
      statusText: "",
      config: {} as never,
    })
    const error = new AxiosError("Request failed with status code 502")
    error.response = response(502, "<html>Bad Gateway</html>")
    // An unreachable or failing service reads as unavailable.
    expect(resolveAuthErrorMessage(error, "fallback", "unavailable")).toBe("unavailable")
    expect(resolveAuthErrorMessage(error, "fallback")).toBe("fallback")
    expect(
      resolveAuthErrorMessage(new AxiosError("Network Error", "ERR_NETWORK"), "fallback", "down")
    ).toBe("down")
    // A rejection without a detail reads as the caller's own rejection copy.
    error.response = response(403, { detail: undefined })
    expect(resolveAuthErrorMessage(error, "fallback", "unavailable")).toBe("fallback")
  })

  it("shows the server's detail for an Axios rejection", () => {
    const error = new AxiosError("Request failed with status code 400")
    error.response = {
      status: 400,
      headers: {},
      data: { detail: "Invalid code" },
      statusText: "",
      config: {} as never,
    }

    expect(resolveAuthErrorMessage(error, "fallback")).toBe("Invalid code")
  })

  it("uses the fallback for an Error without a message", () => {
    expect(resolveAuthErrorMessage(new Error(""), "fallback")).toBe("fallback")
  })

  it("falls back when an Axios error sends an empty detail string", () => {
    const error = new AxiosError(
      "Request failed with status code 400",
      undefined,
      undefined,
      undefined,
      {
        status: 400,
        headers: {},
        data: { detail: "" },
        statusText: "Bad Request",
        config: { headers: new AxiosHeaders() },
      }
    )

    expect(resolveAuthErrorMessage(error, "fallback", "unavailable")).toBe("fallback")
  })

  it("treats an exact 500 Axios error without a detail as service unavailable", () => {
    const error = new AxiosError(
      "Request failed with status code 500",
      undefined,
      undefined,
      undefined,
      {
        status: 500,
        headers: {},
        data: {},
        statusText: "Internal Server Error",
        config: { headers: new AxiosHeaders() },
      }
    )

    expect(resolveAuthErrorMessage(error, "fallback", "unavailable")).toBe("unavailable")
  })
})

describe("useMfaFlow post-login redirect", () => {
  // As after a password sign-in: the page redirects once the user is published
  // (Login.test.tsx covers it). Leaving earlier drops the return address.
  it.each(["totp", "email_otp", "recovery_code"] as const)(
    "leaves the redirect after %s verification to the page",
    async (method) => {
      mocks.pendingMfa = mfaLogin()
      mocks.routerSearch = { redirect: "/events" }
      const { result } = renderHook(() => useMfaFlow())

      await act(async () => {
        if (method === "totp") await result.current.handleOtpVerify("123456")
        else if (method === "email_otp") await result.current.handleEmailOtpVerify("123456")
        else await result.current.handleRecoveryVerify("RECOVERY-123")
      })

      expect(mocks.submitMfaChallenge).toHaveBeenCalledWith(expect.objectContaining({ method }))
      expect(mocks.navigate).not.toHaveBeenCalled()
    }
  )
})

// ---------------------------------------------------------------------------
// useLoginForm.onSubmit — lines 121-146
// ---------------------------------------------------------------------------

describe("useLoginForm.onSubmit", () => {
  // The page redirects once the user is published (Login.test.tsx covers it).
  it("leaves the redirect after a password sign-in to the page", async () => {
    mocks.routerSearch = { redirect: "/events?tab=archive#list" }
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })
    await act(async () => {
      await result.current.onSubmit()
    })
    expect(mocks.login).toHaveBeenCalledWith("a@b.dev", "Password123!", false)
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("says so, without navigating or persisting, when login signed nobody in", async () => {
    mocks.login.mockResolvedValueOnce(null)
    mocks.routerSearch = { redirect: "/events" }
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "aborted@b.dev")
      result.current.form.setValue("password", "Password123!")
      ;(result.current.form.setValue as (name: string, value: boolean) => void)(
        "rememberEmail",
        true
      )
    })
    await act(async () => {
      await result.current.onSubmit()
    })
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(window.localStorage.getItem("auth:lastEmail")).toBeNull()
    expect(result.current.submitError).toBe("auth:login.sessionChanged")
    expect(result.current.form.formState.errors.root?.type).toBe("server")
  })

  it("remembers the email without requesting trusted-device MFA bypass", async () => {
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "remember@me.dev")
      result.current.form.setValue("password", "Password123!")
      ;(result.current.form.setValue as (name: string, value: boolean) => void)(
        "rememberEmail",
        true
      )
    })
    await act(async () => {
      await result.current.onSubmit()
    })
    expect(mocks.login).toHaveBeenCalledWith("remember@me.dev", "Password123!", false)
    await waitFor(() =>
      expect(window.localStorage.getItem("auth:lastEmail")).toContain("remember@me.dev")
    )
  })

  it("trusts the device only for the current login and does not remember the email", async () => {
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "private@shared.dev")
      result.current.form.setValue("password", "Password123!")
      result.current.form.setValue("trustDevice", true)
    })

    await act(async () => {
      await result.current.onSubmit()
    })

    expect(mocks.login).toHaveBeenCalledWith("private@shared.dev", "Password123!", true)
    expect(JSON.parse(window.localStorage.getItem("auth:lastEmail") ?? "null")).toBe("")
  })

  it("does not hydrate trusted-device consent from legacy localStorage", () => {
    window.localStorage.setItem("auth:trustDevice", JSON.stringify("1"))

    const { result } = renderHook(() => useLoginForm())

    expect(result.current.form.getValues("trustDevice")).toBe(false)
  })

  it("returns early (no navigate) when login surfaces a challenge (lines 130-132)", async () => {
    mocks.login.mockResolvedValue(mfaLogin())
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })
    await act(async () => {
      await result.current.onSubmit()
    })
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("surfaces an Error.message as the root server error (lines 135-144)", async () => {
    mocks.login.mockRejectedValue(new Error("Account locked"))
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })
    await act(async () => {
      await result.current.onSubmit()
    })
    await waitFor(() => expect(result.current.submitError).toBe("Account locked"))
    expect(result.current.form.formState.errors.root?.type).toBe("server")
  })

  it("prefers axios response.data.detail for the root error (line 140-142)", async () => {
    const err = new AxiosError("bad")
    err.response = {
      status: 400,
      headers: {},
      data: { detail: "Invalid credentials" },
      statusText: "",
      config: {} as never,
    }
    mocks.login.mockRejectedValue(err)
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })
    await act(async () => {
      await result.current.onSubmit()
    })
    await waitFor(() => expect(result.current.submitError).toBe("Invalid credentials"))
  })

  it.each(["Could not validate credentials", "Не удалось подтвердить учётные данные"])(
    "uses the UI's generic login message for a backend 401 (%s)",
    async (detail) => {
      const error = new AxiosError("Request failed with status code 401")
      error.response = {
        status: 401,
        headers: {},
        data: { detail },
        statusText: "Unauthorized",
        config: {} as never,
      }
      mocks.login.mockRejectedValue(error)
      const { result } = renderHook(() => useLoginForm())
      act(() => {
        result.current.form.setValue("email", "a@b.dev")
        result.current.form.setValue("password", "Password123!")
      })

      await act(async () => {
        await result.current.onSubmit()
      })

      await waitFor(() => expect(result.current.submitError).toBe("auth:login.error"))
      expect(mocks.navigate).not.toHaveBeenCalled()
    }
  )

  // A 429 reads as on the registration and reset forms, never as the API detail.
  it.each([
    [{ "Retry-After": "30" }, "auth:messages.rateLimitedRetry"],
    [{}, "auth:messages.rateLimited"],
  ])("uses the auth forms' rate-limit copy for a 429 (%o)", async (headers, expected) => {
    const error = new AxiosError("Request failed with status code 429")
    error.response = {
      status: 429,
      headers: new AxiosHeaders(headers),
      data: { detail: "Слишком много запросов" },
      statusText: "Too Many Requests",
      config: {} as never,
    }
    mocks.login.mockRejectedValue(error)
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })

    await act(async () => {
      await result.current.onSubmit()
    })

    await waitFor(() => expect(result.current.submitError).toBe(expected))
    expect(result.current.form.formState.errors.root?.type).toBe("server")
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("keeps the translated fallback when login rejects with a non-Error value", async () => {
    mocks.login.mockRejectedValue("authentication unavailable")
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })

    await act(async () => {
      await result.current.onSubmit()
    })

    await waitFor(() => expect(result.current.submitError).toBe("auth:login.error"))
  })

  it("does not dereference a missing Axios response while mapping login errors", async () => {
    const error = new AxiosError("transport failure")
    mocks.login.mockRejectedValue(error)
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })

    await act(async () => {
      await result.current.onSubmit()
    })

    await waitFor(() => expect(result.current.submitError).toBe("auth:messages.serviceUnavailable"))
  })

  it("uses the persisted email when the current form value is empty", () => {
    window.localStorage.setItem("auth:lastEmail", JSON.stringify("saved@example.com"))
    const { result } = renderHook(() => useLoginForm())

    expect(result.current.activeEmail).toBe("saved@example.com")
  })

  it("does not opt a newly registered email into rememberEmail when another address is saved", () => {
    try {
      window.localStorage.setItem("auth:lastEmail", JSON.stringify("old@example.com"))
      useRegistrationNoticeStore.getState().remember("new@example.com")
      const { result, unmount } = renderHook(() => useLoginForm())
      try {
        expect(result.current.form.getValues("email")).toBe("new@example.com")
        expect(result.current.form.getValues("rememberEmail")).toBe(false)
      } finally {
        unmount()
      }
    } finally {
      useRegistrationNoticeStore.getState().clear()
    }
  })

  it("starts with hidden caps-lock and password state and no active email", () => {
    const { result } = renderHook(() => useLoginForm())

    expect(result.current.caps).toBe(false)
    expect(result.current.showPassword).toBe(false)
    expect(result.current.activeEmail).toBe("")
  })

  it("uses the typed email when nothing is persisted", () => {
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "typed@example.com")
    })

    expect(result.current.activeEmail).toBe("typed@example.com")
  })

  it("validates a field as soon as it loses focus", async () => {
    const { result } = renderHook(() => useLoginForm())

    await act(async () => {
      await result.current.form
        .register("password")
        .onBlur({ target: { name: "password", value: "" }, type: "blur" })
    })

    await waitFor(() =>
      expect(result.current.form.formState.errors.password?.message).toBe(
        "auth:messages.passwordRequired"
      )
    )
  })
})

// ---------------------------------------------------------------------------
// useLoginForm.applySuggestion — lines 157-161
// ---------------------------------------------------------------------------

describe("useLoginForm suggestion", () => {
  it.each([
    ["JSON null", "null", null],
    ["literal undefined", "undefined", undefined],
  ] as const)("safely validates a persisted %s email on blur", async (_label, stored, email) => {
    window.localStorage.setItem("auth:lastEmail", stored)
    const { result, unmount } = renderHook(() => useLoginForm())

    try {
      expect(result.current.form.getValues("email")).toBe(email)
      expect(result.current.form.formState.errors.email).toBeUndefined()

      await act(async () => {
        await expect(result.current.handleEmailBlur()).resolves.toBeUndefined()
      })
      await waitFor(() => expect(result.current.form.formState.errors.email).toBeDefined())

      expect(mocks.suggestEmailDomain).not.toHaveBeenCalled()
      expect(result.current.emailSuggestion).toBeNull()
    } finally {
      unmount()
    }
  })

  it("applySuggestion writes the suggestion + clears the banner (lines 158-160)", async () => {
    mocks.suggestEmailDomain.mockReturnValue("user@gmail.com")
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "user@gmial.com")
    })
    await act(async () => {
      await result.current.handleEmailBlur()
    })
    // React Hook Form publishes the resolver result through its subscription
    // after `trigger` resolves.  Wait for that observable state transition so
    // the subsequent suggestion assertions do not race a post-act update.
    await waitFor(() => expect(result.current.emailSuggestion).toBe("user@gmail.com"))
    await act(async () => {
      result.current.applySuggestion()
      // `setValue(..., { shouldValidate: true })` starts RHF's resolver
      // asynchronously.  Await an equivalent trigger in the same act scope
      // so that both the value write and its subscription update are drained.
      await result.current.form.trigger("email")
    })
    expect(result.current.emailSuggestion).toBeNull()
    expect(result.current.form.getValues("email")).toBe("user@gmail.com")
  })

  it("applySuggestion is a no-op when there is no suggestion (line 158 guard)", async () => {
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "keep@example.com")
    })
    await act(async () => {
      result.current.applySuggestion()
    })
    expect(result.current.emailSuggestion).toBeNull()
    expect(result.current.form.getValues("email")).toBe("keep@example.com")
  })

  it("re-validates the email after applying a suggestion", async () => {
    mocks.suggestEmailDomain.mockReturnValue("user@gmail.com")
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "user@gmail")
    })
    await act(async () => {
      await result.current.handleEmailBlur()
    })
    await waitFor(() =>
      expect(result.current.form.formState.errors.email?.message).toBe("auth:messages.invalidEmail")
    )
    await waitFor(() => expect(result.current.emailSuggestion).toBe("user@gmail.com"))

    await act(async () => {
      result.current.applySuggestion()
    })

    await waitFor(() => expect(result.current.form.formState.errors.email).toBeUndefined())
    expect(result.current.form.getValues("email")).toBe("user@gmail.com")
  })

  it("does not ask for a domain suggestion when the trimmed email is empty", async () => {
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "   ")
    })

    await act(async () => {
      await result.current.handleEmailBlur()
    })
    // The empty value is rejected by the resolver; waiting for the surfaced
    // error also drains React Hook Form's asynchronous state notification.
    await waitFor(() => expect(result.current.form.formState.errors.email).toBeDefined())

    expect(mocks.suggestEmailDomain).not.toHaveBeenCalled()
    expect(result.current.emailSuggestion).toBeNull()
  })

  it("clears the suggestion when the helper returns the same email", async () => {
    mocks.suggestEmailDomain.mockReturnValue("same@example.com")
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "same@example.com")
    })

    await act(async () => {
      await result.current.handleEmailBlur()
    })

    expect(mocks.suggestEmailDomain).toHaveBeenCalledWith("same@example.com")
    expect(result.current.emailSuggestion).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// useMfaFlow.handleRecoveryVerify — lines 356-395
// ---------------------------------------------------------------------------

describe("useMfaFlow.handleRecoveryVerify", () => {
  it("surfaces a general expired error when the login challenge is absent", async () => {
    mocks.pendingMfa = null
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("RECOVERY")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("submits a recovery code and leaves the redirect to the page", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.routerSearch = { redirect: "/secure" }
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("RECOVERY-123")
    })

    expect(mocks.submitMfaChallenge).toHaveBeenCalledWith({
      method: "recovery_code",
      code: "RECOVERY-123",
      challengeToken: "ct-totp",
    })
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(result.current.mfaBusy).toBe(false)
  })

  it("submits the recovery code with the rotated email challenge after a resend", async () => {
    mocks.pendingMfa = pendingLoginWithMethods([
      {
        method: "email_otp",
        challenge_token: "ct-email",
        challenge_expires_at: "2026-08-25T16:00:00Z",
        delivery_hint: "u***@example.com",
        resend_available_at: "2020-01-01T00:00:00Z",
      } as PendingMfaState["methods"][number],
    ])
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleResendEmailOtp())
    await act(() => result.current.handleRecoveryVerify("RECOVERY-123"))

    expect(mocks.submitMfaChallenge).toHaveBeenCalledWith({
      method: "recovery_code",
      code: "RECOVERY-123",
      challengeToken: "ct-email-rotated",
    })
  })

  it("routes a locked recovery challenge to the general banner", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValue(new ChallengeLockedError("Recovery locked"))
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("LOCKED")
    })

    expect(result.current.mfaError).toBe("Recovery locked")
    expect(result.current.mfaErrorSource).toBe("general")
  })

  it("keeps an oversized recovery-code validation response render-safe", async () => {
    mocks.pendingMfa = mfaLogin()
    const validationError = new AxiosError("Request failed")
    validationError.response = {
      status: 422,
      headers: {},
      data: {
        detail: [
          {
            loc: ["body", "code"],
            msg: "String should have at most 19 characters",
            type: "string_too_long",
          },
        ],
      },
      statusText: "Unprocessable Entity",
      config: {} as never,
    }
    mocks.submitMfaChallenge.mockRejectedValue(validationError)
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      result.current.setShowRecoveryInput(true)
      await result.current.handleRecoveryVerify("x".repeat(20))
    })

    render(<MfaChallengeView activeEmail="student@example.invalid" mfa={result.current} />)
    expect(screen.getByRole("alert")).toHaveTextContent("auth:mfa.errors.generic")
    expect(mocks.submitMfaChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ method: "recovery_code", code: "x".repeat(20) })
    )
  })

  it("keeps a generic recovery error in the general banner", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValue(new Error("Invalid recovery code"))
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("BAD")
    })

    expect(result.current.mfaError).toBe("Invalid recovery code")
    expect(result.current.mfaErrorSource).toBe("general")
  })

  it("shows the localized message instead of an English recovery detail", async () => {
    mocks.pendingMfa = mfaLogin()
    const err = new AxiosError("bad")
    err.response = {
      status: 400,
      headers: {},
      data: { detail: "Recovery code rejected" },
      statusText: "",
      config: {} as never,
    }
    mocks.submitMfaChallenge.mockRejectedValue(err)
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("BAD")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("general")
  })

  it("keeps the translated fallback when recovery verification rejects with a non-Error", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValue("recovery unavailable")
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("BAD")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("general")
  })
})

describe("useMfaFlow challenge guards", () => {
  it("treats a login MFA challenge without a TOTP method as expired", async () => {
    mocks.pendingMfa = pendingLoginWithMethods([
      {
        method: "email_otp",
        challenge_token: "ct-email",
      } as PendingMfaState["methods"][number],
    ])
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleOtpVerify("123456")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("treats a login MFA challenge without an email method as expired", async () => {
    mocks.pendingMfa = pendingLoginWithMethods([
      {
        method: "totp",
        challenge_token: "ct-totp",
      } as PendingMfaState["methods"][number],
    ])
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleEmailOtpVerify("123456")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("treats a challenge with no methods as expired for recovery verification", async () => {
    mocks.pendingMfa = pendingLoginWithMethods([])
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleRecoveryVerify("RECOVERY")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// useMfaFlow.handleOtpVerify — lines 269-309
// ---------------------------------------------------------------------------

describe("useMfaFlow.handleOtpVerify", () => {
  it("surfaces a general 'expired' error when there is no challenge (lines 271-275)", async () => {
    mocks.pendingMfa = null
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleOtpVerify("123456")
    })
    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("verifies the otp challenge (lines 277-288)", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.routerSearch = { redirect: "/secure" }
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleOtpVerify("654321")
    })
    expect(mocks.submitMfaChallenge).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "totp",
        code: "654321",
        challengeToken: "ct-totp",
      })
    )
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(result.current.mfaBusy).toBe(false)
  })

  it("routes a ChallengeLockedError to the general banner (lines 290-292)", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValue(new ChallengeLockedError("Locked out"))
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleOtpVerify("000000")
    })
    expect(result.current.mfaError).toBe("Locked out")
    expect(result.current.mfaErrorSource).toBe("general")
  })

  it("keeps non-locked totp errors in the per-input source (lines 293-303)", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValue(new Error("Bad code"))
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleOtpVerify("999999")
    })
    expect(result.current.mfaError).toBe("Bad code")
    expect(result.current.mfaErrorSource).toBe("totp")
  })

  it("shows the localized message instead of an English totp detail", async () => {
    mocks.pendingMfa = mfaLogin()
    const err = new AxiosError("bad")
    err.response = {
      status: 400,
      headers: {},
      data: { detail: "Code expired" },
      statusText: "",
      config: {} as never,
    }
    mocks.submitMfaChallenge.mockRejectedValue(err)
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleOtpVerify("111111")
    })
    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("totp")
  })

  it("keeps the translated fallback when OTP verification rejects with a non-Error", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValue("otp unavailable")
    const { result } = renderHook(() => useMfaFlow())

    await act(async () => {
      await result.current.handleOtpVerify("111111")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("totp")
  })
})

// ---------------------------------------------------------------------------
// useMfaFlow email OTP verify + resend
// ---------------------------------------------------------------------------

describe("useMfaFlow email OTP", () => {
  it("surfaces a general expired error when the email challenge is absent", async () => {
    mocks.pendingMfa = null
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleEmailOtpVerify("123456")
    })
    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("submits the email method with the current rotated token", async () => {
    mocks.pendingMfa = mfaLogin()
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleResendEmailOtp()
    })
    await waitFor(() =>
      expect(result.current.emailChallenge?.challenge_token).toBe("ct-email-rotated")
    )
    await act(async () => {
      await result.current.handleEmailOtpVerify("654321")
    })
    expect(mocks.submitMfaChallenge).toHaveBeenCalledWith({
      method: "email_otp",
      code: "654321",
      challengeToken: "ct-email-rotated",
    })
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("atomically replaces the challenge after resend", async () => {
    mocks.pendingMfa = mfaLogin()
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleResendEmailOtp()
    })
    expect(mocks.resendEmailMfaChallenge).toHaveBeenCalledWith("ct-email")
    expect(result.current.emailChallenge?.challenge_token).toBe("ct-email-rotated")
  })

  it("keeps resend errors in the general live banner", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.resendEmailMfaChallenge.mockRejectedValue(new Error("Cooldown active"))
    const { result } = renderHook(() => useMfaFlow())
    await act(async () => {
      await result.current.handleResendEmailOtp()
    })
    expect(result.current.mfaError).toBe("Cooldown active")
    expect(result.current.mfaErrorSource).toBe("general")
  })

  it("counts down a future resend window and cancels its timer on unmount", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-08-25T15:50:00Z"))
      mocks.pendingMfa = mfaLogin("2026-08-25T15:50:02Z")
      const clearTimeoutSpy = vi.spyOn(window, "clearTimeout")
      const { result, unmount } = renderHook(() => useMfaFlow())

      expect(result.current.resendSeconds).toBe(2)
      act(() => vi.advanceTimersByTime(1000))
      expect(result.current.resendSeconds).toBe(1)

      unmount()
      expect(clearTimeoutSpy).toHaveBeenCalled()
      clearTimeoutSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not resend before the server cooldown expires", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-08-25T15:50:00Z"))
      mocks.pendingMfa = mfaLogin("2026-08-25T15:51:00Z")
      const { result } = renderHook(() => useMfaFlow())

      await act(() => result.current.handleResendEmailOtp())

      expect(result.current.resendSeconds).toBe(60)
      expect(mocks.resendEmailMfaChallenge).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps a regular email-code error beside the email input", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValueOnce(new Error("Invalid email code"))
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleEmailOtpVerify("000000"))

    expect(result.current.mfaError).toBe("Invalid email code")
    expect(result.current.mfaErrorSource).toBe("email_otp")
    expect(result.current.mfaBusy).toBe(false)
  })

  it("shows the localized message instead of an English email-code detail", async () => {
    mocks.pendingMfa = mfaLogin()
    const error = new AxiosError("bad")
    error.response = {
      status: 400,
      headers: {},
      data: { detail: "Email code expired" },
      statusText: "",
      config: {} as never,
    }
    mocks.submitMfaChallenge.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleEmailOtpVerify("000000"))

    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("email_otp")
  })

  it("routes a locked email-code challenge to the general banner", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValueOnce(new ChallengeLockedError("Email MFA locked"))
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleEmailOtpVerify("000000"))

    expect(result.current.mfaError).toBe("Email MFA locked")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(result.current.generalMfaError).toBe("Email MFA locked")
  })

  it("uses the translated fallback for a non-Error email-code rejection", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.submitMfaChallenge.mockRejectedValueOnce("email verification unavailable")
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleEmailOtpVerify("000000"))

    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("email_otp")
  })

  it("reports a rate-limited resend with the localized limit message", async () => {
    mocks.pendingMfa = mfaLogin()
    const error = new AxiosError("bad")
    error.response = {
      status: 429,
      headers: {},
      data: { detail: "Resend cooldown active" },
      statusText: "",
      config: {} as never,
    }
    mocks.resendEmailMfaChallenge.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleResendEmailOtp())

    expect(result.current.mfaError).toBe("auth:messages.rateLimited")
    expect(result.current.mfaErrorSource).toBe("general")
  })

  it.each([
    ["a server failure", { status: 503 }],
    ["a missing response", undefined],
  ])("reports the service as unavailable after %s", async (_name, response) => {
    mocks.pendingMfa = mfaLogin()
    const error = new AxiosError("bad")
    if (response) {
      error.response = {
        status: response.status,
        headers: {},
        data: { detail: "MFA service unavailable" },
        statusText: "",
        config: {} as never,
      }
    }
    mocks.submitMfaChallenge.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleEmailOtpVerify("000000"))

    expect(result.current.mfaError).toBe("auth:messages.serviceUnavailable")
  })

  it("uses the translated fallback for a non-Error resend rejection", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.resendEmailMfaChallenge.mockRejectedValueOnce("resend unavailable")
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleResendEmailOtp())

    expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
    expect(result.current.mfaErrorSource).toBe("general")
  })
})

describe("useMfaFlow challenge lifecycle", () => {
  it("ignores a pending step-up challenge on the login screen", async () => {
    mocks.pendingMfa = { ...mfaLogin(), reason: "step-up" }
    const { result } = renderHook(() => useMfaFlow())

    expect(result.current.loginChallenge).toBeNull()
    expect(result.current.emailChallenge).toBeUndefined()

    await act(async () => {
      await result.current.handleOtpVerify("123456")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("treats a login challenge without a methods list as expired", async () => {
    mocks.pendingMfa = {
      status: "mfa_required",
      user_id: "u-1",
      reason: "login",
    } as unknown as PendingMfaState
    const { result } = renderHook(() => useMfaFlow())

    expect(result.current.emailChallenge).toBeUndefined()

    await act(async () => {
      await result.current.handleRecoveryVerify("RECOVERY")
    })

    expect(result.current.mfaError).toBe("auth:mfa.errors.expired")
    expect(result.current.mfaErrorSource).toBe("general")
    expect(mocks.submitMfaChallenge).not.toHaveBeenCalled()
  })

  it("picks up a login challenge that arrives after mount", async () => {
    const { result, rerender } = renderHook(() => useMfaFlow())
    expect(result.current.emailChallenge).toBeUndefined()
    expect(result.current.showRecoveryInput).toBe(false)

    mocks.pendingMfa = mfaLogin()
    rerender()

    expect(result.current.emailChallenge?.challenge_token).toBe("ct-email")
    await act(async () => {
      await result.current.handleRecoveryVerify("RECOVERY-123")
    })
    expect(mocks.submitMfaChallenge).toHaveBeenCalledWith({
      method: "recovery_code",
      code: "RECOVERY-123",
      challengeToken: "ct-totp",
    })
  })

  it("resends with the most recently rotated email token", async () => {
    mocks.pendingMfa = mfaLogin()
    mocks.resendEmailMfaChallenge
      .mockResolvedValueOnce({
        method: "email_otp",
        challenge_token: "ct-email-rotated",
        resend_available_at: "2020-01-01T00:00:00Z",
      })
      .mockResolvedValueOnce({
        method: "email_otp",
        challenge_token: "ct-email-rotated-again",
        resend_available_at: "2020-01-01T00:00:00Z",
      })
    const { result } = renderHook(() => useMfaFlow())

    await act(() => result.current.handleResendEmailOtp())
    await act(() => result.current.handleResendEmailOtp())

    expect(mocks.resendEmailMfaChallenge).toHaveBeenNthCalledWith(1, "ct-email")
    expect(mocks.resendEmailMfaChallenge).toHaveBeenNthCalledWith(2, "ct-email-rotated")
    expect(result.current.emailChallenge?.challenge_token).toBe("ct-email-rotated-again")
  })

  it("restarts the resend countdown from the moment of the resend", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-08-25T15:50:00Z"))
      mocks.pendingMfa = mfaLogin()
      const { result } = renderHook(() => useMfaFlow())
      expect(result.current.resendSeconds).toBe(0)

      vi.setSystemTime(new Date("2026-08-25T15:50:30Z"))
      await act(() => result.current.handleResendEmailOtp())

      expect(result.current.resendSeconds).toBe(30)
    } finally {
      vi.useRealTimers()
    }
  })

  it("counts from now when the challenge arrives long after the page opened", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-08-25T15:40:00Z"))
      const { result, rerender } = renderHook(() => useMfaFlow())

      vi.setSystemTime(new Date("2026-08-25T15:50:00Z"))
      mocks.pendingMfa = mfaLogin("2026-08-25T15:50:30Z")
      rerender()

      expect(result.current.resendSeconds).toBe(30)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps counting down every second until resend becomes available", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-08-25T15:50:00Z"))
      mocks.pendingMfa = mfaLogin("2026-08-25T15:50:02Z")
      const { result } = renderHook(() => useMfaFlow())

      act(() => vi.advanceTimersByTime(1000))
      expect(result.current.resendSeconds).toBe(1)
      act(() => vi.advanceTimersByTime(1000))
      expect(result.current.resendSeconds).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not tick while no resend countdown is running", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-08-25T15:50:00Z"))
      mocks.pendingMfa = mfaLogin("2026-08-25T15:49:00Z")
      let renders = 0
      const { result } = renderHook(() => {
        renders += 1
        return useMfaFlow()
      })
      const settledRenders = renders

      act(() => vi.advanceTimersByTime(5000))

      expect(result.current.resendSeconds).toBe(0)
      expect(renders).toBe(settledRenders)
    } finally {
      vi.useRealTimers()
    }
  })

  type MfaAction = (flow: ReturnType<typeof useMfaFlow>) => Promise<void>
  const inFlightActions: Array<[string, MfaAction]> = [
    ["totp verification", (flow) => flow.handleOtpVerify("123456")],
    ["email verification", (flow) => flow.handleEmailOtpVerify("123456")],
    ["recovery verification", (flow) => flow.handleRecoveryVerify("RECOVERY-123")],
    ["email resend", (flow) => flow.handleResendEmailOtp()],
  ]

  it.each(inFlightActions)(
    "is busy and clears the previous error while %s is in flight",
    async (label, action) => {
      mocks.pendingMfa = mfaLogin()
      const verification = deferred<boolean>()
      const resend = deferred<unknown>()
      mocks.submitMfaChallenge.mockReturnValueOnce(verification.promise)
      mocks.resendEmailMfaChallenge.mockReturnValueOnce(resend.promise)
      const { result } = renderHook(() => useMfaFlow())
      act(() => {
        result.current.setMfaError("Previous failure")
        result.current.setMfaErrorSource("general")
      })

      let run: Promise<void> = Promise.resolve()
      act(() => {
        run = action(result.current)
      })

      expect(result.current.mfaBusy).toBe(true)
      expect(result.current.mfaError).toBeNull()
      expect(result.current.mfaErrorSource).toBeNull()
      expect(result.current.generalMfaError).toBeNull()

      await act(async () => {
        verification.resolve(true)
        resend.resolve({
          method: "email_otp",
          challenge_token: "ct-email-rotated",
          resend_available_at: "2020-01-01T00:00:00Z",
        })
        await run
      })

      expect(result.current.mfaBusy, label).toBe(false)
      expect(result.current.mfaError).toBeNull()
    }
  )

  it.each(["totp", "email_otp", "recovery_code"] as const)(
    "reports a generic banner error when %s verification resolves false",
    async (method) => {
      mocks.pendingMfa = mfaLogin()
      mocks.submitMfaChallenge.mockResolvedValueOnce(false)
      const { result } = renderHook(() => useMfaFlow())

      await act(async () => {
        if (method === "totp") await result.current.handleOtpVerify("123456")
        else if (method === "email_otp") await result.current.handleEmailOtpVerify("123456")
        else await result.current.handleRecoveryVerify("RECOVERY-123")
      })

      expect(mocks.submitMfaChallenge).toHaveBeenCalledOnce()
      expect(result.current.mfaBusy).toBe(false)
      expect(result.current.mfaError).toBe("auth:mfa.errors.generic")
      expect(result.current.mfaErrorSource).toBe("general")
      expect(result.current.generalMfaError).toBe("auth:mfa.errors.generic")
    }
  )
})

// ---------------------------------------------------------------------------
// MfaChallengeView — a typed code is sent by itself once
// ---------------------------------------------------------------------------

describe("MfaChallengeView automatic code submission", () => {
  function LoginMfaScreen() {
    return <MfaChallengeView activeEmail="student@example.invalid" mfa={useMfaFlow()} />
  }

  const methods = {
    totp: { method: "totp", challenge_token: "ct-totp" },
    email_otp: {
      method: "email_otp",
      challenge_token: "ct-email",
      challenge_expires_at: "2026-08-25T16:00:00Z",
      resend_available_at: "2020-01-01T00:00:00Z",
    },
  }

  const boxes = () => screen.getAllByRole("textbox")
  const enterCode = (code: string) =>
    fireEvent.paste(boxes()[0]!, { clipboardData: { getData: () => code } })

  /** The first request stays open until it is settled; a repeat never ends. */
  const openSignIn = (method: keyof typeof methods) => {
    mocks.pendingMfa = pendingLoginWithMethods([
      methods[method] as PendingMfaState["methods"][number],
    ])
    let accept!: (value: boolean) => void
    let refuse!: (reason: Error) => void
    mocks.submitMfaChallenge
      .mockReturnValueOnce(
        new Promise<boolean>((resolve, reject) => {
          accept = resolve
          refuse = reject
        })
      )
      .mockReturnValue(new Promise<boolean>(() => undefined))
    render(<LoginMfaScreen />)
    enterCode("123456")
    expect(mocks.submitMfaChallenge).toHaveBeenCalledOnce()
    return { accept, refuse }
  }

  it.each(["totp", "email_otp"] as const)(
    "does not repeat a locked %s code and keeps the lockout announced",
    async (method) => {
      const attempt = openSignIn(method)

      await act(async () => attempt.refuse(new ChallengeLockedError("Locked out")))

      expect(mocks.submitMfaChallenge).toHaveBeenCalledOnce()
      expect(screen.getByRole("alert")).toHaveTextContent("Locked out")

      // A corrected code is still sent by itself.
      fireEvent.change(boxes()[5]!, { target: { value: "7" } })
      expect(mocks.submitMfaChallenge).toHaveBeenCalledTimes(2)
      expect(mocks.submitMfaChallenge).toHaveBeenLastCalledWith(
        expect.objectContaining({ method, code: "123457" })
      )
    }
  )

  it("does not repeat a code that signed nobody in without an error", async () => {
    const attempt = openSignIn("totp")

    await act(async () => attempt.accept(false))

    expect(mocks.submitMfaChallenge).toHaveBeenCalledOnce()
    expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toBeEnabled()
  })

  it.each(["totp", "email_otp"] as const)(
    "announces a generic error without repeating when %s verification resolves false",
    async (method) => {
      const attempt = openSignIn(method)

      await act(async () => attempt.accept(false))

      expect(mocks.submitMfaChallenge).toHaveBeenCalledOnce()
      expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toBeEnabled()
      expect(screen.getByRole("alert")).toHaveTextContent("auth:mfa.errors.generic")
    }
  )

  it("sends the same code again when it is typed anew after a refusal", async () => {
    const attempt = openSignIn("totp")

    await act(async () => attempt.refuse(new Error("Wrong code")))
    expect(boxes()[0]).toHaveValue("")
    enterCode("123456")

    expect(mocks.submitMfaChallenge).toHaveBeenCalledTimes(2)
  })
})
