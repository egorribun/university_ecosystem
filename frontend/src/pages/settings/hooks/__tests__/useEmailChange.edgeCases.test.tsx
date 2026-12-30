import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError, AxiosHeaders } from "axios"
import { createLazyI18n, createSyncI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { createHookWrapper, deferred } from "@/tests/helpers/testHarness"
import { I18nextProvider } from "react-i18next"
import { renderToStaticMarkup } from "react-dom/server"
import { act, cleanup, renderHook, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enAuth from "@/i18n/locales/en/auth.json"
import enSettings from "@/i18n/locales/en/settings.json"
import ruAuth from "@/i18n/locales/ru/auth.json"
import ruSettings from "@/i18n/locales/ru/settings.json"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  loading: false,
  setUser: vi.fn(),
  post: vi.fn(),
  fetchCurrentUser: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: { post: mocks.post },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: mocks.loading, setUser: mocks.setUser }),
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: mocks.fetchCurrentUser,
}))

import { useEmailChange } from "../useEmailChange"

function makeUser(
  id: string,
  email = `${id}@example.test`,
  pendingEmail: string | null = null
): User {
  return {
    id,
    email,
    is_active: true,
    pending_email: pendingEmail,
  }
}

function createHttpError(status: number, detail?: unknown): AxiosError {
  return new AxiosError("request failed", "ERR_BAD_RESPONSE", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: detail === undefined ? undefined : { detail },
  })
}

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

function withOtherTabSession(run: () => Promise<void> | void) {
  const previous = localStorage.getItem(SESSION_GENERATION_KEY)
  localStorage.setItem(SESSION_GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
  const restore = () => {
    if (previous === null) localStorage.removeItem(SESSION_GENERATION_KEY)
    else localStorage.setItem(SESSION_GENERATION_KEY, previous)
  }
  try {
    const result = run()
    if (result instanceof Promise) return result.finally(restore)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

function createSettingsI18n() {
  return createSyncI18n(
    { en: { settings: enSettings } },
    { ns: ["settings"], defaultNS: "settings" }
  )
}

describe("useEmailChange edge cases", () => {
  beforeEach(() => {
    rotateBrowserSession()
    mocks.user = makeUser("user-1", "current@example.test")
    mocks.loading = false
    mocks.setUser.mockReset()
    mocks.post.mockReset().mockResolvedValue({ data: {} })
    mocks.fetchCurrentUser.mockReset().mockImplementation(async () => mocks.user)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads the settings namespace lazily and reports localized required-email validation", async () => {
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const { wrapper } = createHookWrapper(lazyI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })

    await waitFor(() => expect(result.current).not.toBeNull())
    expect(failedNamespaces).toEqual([])

    act(() => {
      result.current.setEmailValue("")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.errors.required)
  })

  it("initializes empty email, empty password, and idle state during server rendering without a user", async () => {
    mocks.user = null
    const syncI18n = await createSettingsI18n()
    const queryClient = new QueryClient()

    function EmailFormSnapshot() {
      const { emailValue, emailPassword, emailBusy } = useEmailChange({ setSnackbar: vi.fn() })
      return (
        <form>
          <input aria-label="New email" value={emailValue} readOnly />
          <input aria-label="Current password" value={emailPassword} readOnly />
          <button type="submit" disabled={emailBusy}>
            Update email
          </button>
        </form>
      )
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={syncI18n}>
          <EmailFormSnapshot />
        </I18nextProvider>
      </QueryClientProvider>
    )
    const ssrContainer = document.createElement("div")
    ssrContainer.innerHTML = html

    expect(within(ssrContainer).getByRole("textbox", { name: "New email" })).toHaveValue("")
    expect(within(ssrContainer).getByRole("textbox", { name: "Current password" })).toHaveValue("")
    expect(within(ssrContainer).getByRole("button", { name: "Update email" })).toBeEnabled()
  })

  it("initializes the current user email in server-rendered markup before client effects run", async () => {
    mocks.user = makeUser("user-1", "ssr-user@example.test")
    const syncI18n = await createSettingsI18n()
    const queryClient = new QueryClient()

    function EmailFormSnapshot() {
      const { emailValue } = useEmailChange({ setSnackbar: vi.fn() })
      return <input aria-label="New email" value={emailValue} readOnly />
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={syncI18n}>
          <EmailFormSnapshot />
        </I18nextProvider>
      </QueryClientProvider>
    )
    const ssrContainer = document.createElement("div")
    ssrContainer.innerHTML = html

    expect(within(ssrContainer).getByRole("textbox", { name: "New email" })).toHaveValue(
      "ssr-user@example.test"
    )
  })

  it("initializes the pending email in server-rendered markup before client effects run", async () => {
    mocks.user = makeUser("user-1", "ssr-user@example.test", "pending@example.test")
    const syncI18n = await createSettingsI18n()
    const queryClient = new QueryClient()

    function PendingEmailSnapshot() {
      const { pendingEmail } = useEmailChange({ setSnackbar: vi.fn() })
      return <span data-testid="pending">{pendingEmail ?? "none"}</span>
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={syncI18n}>
          <PendingEmailSnapshot />
        </I18nextProvider>
      </QueryClientProvider>
    )
    const ssrContainer = document.createElement("div")
    ssrContainer.innerHTML = html

    expect(within(ssrContainer).getByTestId("pending")).toHaveTextContent("pending@example.test")
  })

  it("clears draft password, validation errors, and busy state when switching accounts", async () => {
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result, rerender } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), {
      wrapper,
    })

    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.noChange)
    expect(result.current.emailPasswordError).toBe(
      enSettings.security.email.errors.passwordRequired
    )

    act(() => {
      result.current.setEmailPassword("typed-example-pass")
    })
    expect(result.current.emailPassword).toBe("typed-example-pass")

    rotateBrowserSession()
    mocks.user = makeUser("user-2", "second@example.test")
    rerender()

    expect(result.current.emailPassword).toBe("")
    expect(result.current.emailError).toBeNull()
    expect(result.current.emailPasswordError).toBeNull()
    expect(result.current.emailBusy).toBe(false)

    const pendingPost = deferred<{ data: object }>()
    mocks.post.mockReturnValueOnce(pendingPost.promise)
    act(() => {
      result.current.setEmailValue("third@example.test")
      result.current.setEmailPassword("second-example-pass")
    })
    let inflight!: Promise<void>
    act(() => {
      inflight = result.current.handleEmailSubmit()
    })
    expect(result.current.emailBusy).toBe(true)

    rotateBrowserSession()
    mocks.user = makeUser("user-3", "third-account@example.test")
    rerender()
    expect(result.current.emailBusy).toBe(false)

    await act(async () => {
      pendingPost.resolve({ data: {} })
      await inflight
    })
  })

  it("clears stale email and password errors on subsequent validation passes", async () => {
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })

    act(() => {
      result.current.setEmailValue("")
      result.current.setEmailPassword("")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.errors.required)
    expect(result.current.emailPasswordError).toBe(
      enSettings.security.email.errors.passwordRequired
    )

    act(() => {
      result.current.setEmailValue("next@example.test")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBeNull()
    expect(result.current.emailPasswordError).toBe(
      enSettings.security.email.errors.passwordRequired
    )

    act(() => {
      result.current.setEmailValue("")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.errors.required)
    expect(result.current.emailPasswordError).toBeNull()
  })

  it("blocks submitting an unchanged address even when a password is provided", async () => {
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })

    act(() => {
      result.current.setEmailValue("CURRENT@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(result.current.emailError).toBe(enSettings.security.email.noChange)
    expect(result.current.emailPasswordError).toBeNull()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("submits a different new email even when another pending email already exists", async () => {
    mocks.user = makeUser("user-1", "current@example.test", "pending@example.test")
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })

    const enteredCredential = ["current", "example", "pass"].join("-")
    act(() => {
      result.current.setEmailValue("another@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(mocks.post).toHaveBeenCalledWith("/users/me/email", {
      email: "another@example.test",
      password: enteredCredential,
    })
    expect(result.current.pendingEmail).toBe("another@example.test")
    expect(result.current.emailError).toBeNull()
  })

  it.each([
    [
      "value is not a valid email address: The part after the @-sign is a special-use or reserved name that cannot be used with email.",
      enAuth.fieldErrors.emailReserved,
    ],
    [
      "value is not a valid email address: An email address must have an @-sign.",
      enAuth.validation.emailInvalid,
    ],
  ])("words the server's reason for a rejected address: %s", async (msg, shown) => {
    mocks.post.mockRejectedValueOnce(createHttpError(422, [{ msg }]))
    const syncI18n = await createSyncI18n(
      { en: { settings: enSettings, auth: enAuth } },
      { ns: ["settings", "auth"], defaultNS: "settings" }
    )
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })

    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(result.current.emailError).toBe(shown)
  })

  it("words a rejected address in the new language after switching locales", async () => {
    mocks.post.mockRejectedValueOnce(
      createHttpError(422, [
        { msg: "value is not a valid email address: An email address must have an @-sign." },
      ])
    )
    const syncI18n = createSyncI18n(
      {
        en: { settings: enSettings, auth: enAuth },
        ru: { settings: ruSettings, auth: ruAuth },
      },
      { language: "en", ns: ["settings", "auth"], defaultNS: "settings" }
    )
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })

    await act(async () => {
      await syncI18n.changeLanguage("ru")
    })
    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(result.current.emailError).toBe(ruAuth.validation.emailInvalid)
  })

  it("ignores primitive entries inside Axios validation detail arrays", async () => {
    mocks.post.mockRejectedValueOnce(
      createHttpError(422, ["plain-string-entry", 42, { msg: "Address already registered" }])
    )
    const setSnackbar = vi.fn()
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar }), { wrapper })

    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(result.current.emailError).toBe("Address already registered")
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "Address already registered",
      severity: "error",
    })
  })

  it("does not invoke step-up for non-428 Axios errors or non-Axios errors when step-up is configured", async () => {
    const openStepUpFor = vi.fn()
    const setSnackbar = vi.fn()
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar, openStepUpFor }), {
      wrapper,
    })

    mocks.post.mockRejectedValueOnce(createHttpError(400, "Address rejected"))
    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.emailError).toBe("Address rejected")

    mocks.post.mockRejectedValueOnce(new Error("network offline"))
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.emailError).toBe(enSettings.security.email.failed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.email.failed,
      severity: "error",
    })

    mocks.post.mockRejectedValueOnce(new AxiosError("network error without response"))
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.emailError).toBe(enSettings.security.email.failed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.email.failed,
      severity: "error",
    })

    mocks.post.mockRejectedValueOnce(
      Object.assign(new Error("spoofed"), {
        response: { data: { detail: "Not from Axios" } },
      })
    )
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.failed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.email.failed,
      severity: "error",
    })

    mocks.post.mockRejectedValueOnce(
      Object.assign(new Error("spoofed array"), {
        response: { data: { detail: [{ msg: "Not from Axios array" }] } },
      })
    )
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.failed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.email.failed,
      severity: "error",
    })
  })

  it("falls back to an error message instead of re-entering step-up when a step-up retry returns 428 again", async () => {
    let retryAction: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      retryAction = action
    })
    const setSnackbar = vi.fn()
    mocks.post
      .mockRejectedValueOnce(createHttpError(428))
      .mockRejectedValueOnce(createHttpError(428))

    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useEmailChange({ setSnackbar, openStepUpFor }), {
      wrapper,
    })

    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(openStepUpFor).toHaveBeenCalledOnce()

    await act(async () => {
      await retryAction?.()
    })

    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(openStepUpFor).toHaveBeenCalledOnce()
    expect(result.current.emailError).toBe(enSettings.security.email.failed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.email.failed,
      severity: "error",
    })
  })

  it("does not replay a captured step-up retry after the user leaves and returns within the same session", async () => {
    let retryAction: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      retryAction = action
    })
    mocks.post.mockRejectedValueOnce(createHttpError(428))

    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result, rerender } = renderHook(
      () => useEmailChange({ setSnackbar: vi.fn(), openStepUpFor }),
      { wrapper }
    )

    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword("current-example-pass")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(mocks.post).toHaveBeenCalledOnce()
    expect(openStepUpFor).toHaveBeenCalledOnce()

    mocks.user = null
    rerender()
    mocks.user = makeUser("user-1", "current@example.test")
    rerender()

    await act(async () => {
      await retryAction?.()
    })
    expect(mocks.post).toHaveBeenCalledOnce()
  })

  it("does not let an obsolete account's settling submit clear the next account's busy state", async () => {
    const obsoletePending = deferred<{ data: object }>()
    const activePending = deferred<{ data: object }>()
    mocks.post
      .mockReturnValueOnce(obsoletePending.promise)
      .mockReturnValueOnce(activePending.promise)

    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result, rerender } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), {
      wrapper,
    })

    act(() => {
      result.current.setEmailValue("next-a@example.test")
      result.current.setEmailPassword("pass-a-example")
    })
    let obsoleteOp!: Promise<void>
    act(() => {
      obsoleteOp = result.current.handleEmailSubmit()
    })
    expect(result.current.emailBusy).toBe(true)

    rotateBrowserSession()
    mocks.user = makeUser("user-2", "user-2@example.test")
    rerender()
    expect(result.current.emailBusy).toBe(false)

    act(() => {
      result.current.setEmailValue("next-b@example.test")
      result.current.setEmailPassword("pass-b-example")
    })
    let activeOp!: Promise<void>
    act(() => {
      activeOp = result.current.handleEmailSubmit()
    })
    expect(result.current.emailBusy).toBe(true)

    await act(async () => {
      obsoletePending.resolve({ data: {} })
      await obsoleteOp
    })
    expect(result.current.emailBusy).toBe(true)

    await act(async () => {
      activePending.resolve({ data: {} })
      await activeOp
    })
    expect(result.current.emailBusy).toBe(false)
  })

  it("ignores submit at entry when the browser session belongs to another tab", async () => {
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useEmailChange({ setSnackbar }), { wrapper })

    act(() => {
      result.current.setEmailValue("")
      result.current.setEmailPassword("")
    })
    await withOtherTabSession(async () => {
      await act(async () => {
        await result.current.handleEmailSubmit()
      })
    })
    expect(result.current.emailError).toBeNull()
    expect(result.current.emailPasswordError).toBeNull()
    expect(mocks.post).not.toHaveBeenCalled()

    const enteredCredential = ["current", "example", "pass"].join("-")
    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    await withOtherTabSession(async () => {
      await act(async () => {
        await result.current.handleEmailSubmit()
      })
    })
    expect(mocks.post).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
    expect(result.current.emailBusy).toBe(false)
  })

  it("trims the submitted address, stores lowercase pending email, and rejects resubmitting it", async () => {
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useEmailChange({ setSnackbar }), { wrapper })
    const enteredCredential = ["current", "example", "pass"].join("-")

    act(() => {
      result.current.setEmailValue("  NEW@Example.TEST  ")
      result.current.setEmailPassword(enteredCredential)
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(mocks.post).toHaveBeenCalledOnce()
    expect(mocks.post).toHaveBeenCalledWith("/users/me/email", {
      email: "NEW@Example.TEST",
      password: enteredCredential,
    })
    expect(result.current.pendingEmail).toBe("new@example.test")
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.email.confirmationSent.replace("{{email}}", "NEW@Example.TEST"),
      severity: "success",
    })

    act(() => {
      result.current.setEmailValue("NEW@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })

    expect(mocks.post).toHaveBeenCalledOnce()
    expect(result.current.emailError).toBe(
      enSettings.security.email.pendingSame.replace("{{email}}", "new@example.test")
    )
  })

  it("compares addresses case-insensitively against mixed-case current and pending emails", async () => {
    mocks.user = makeUser("user-1", "Current@Example.TEST", "Pending@Example.TEST")
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), { wrapper })
    const enteredCredential = ["current", "example", "pass"].join("-")

    act(() => {
      result.current.setEmailValue("current@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.noChange)

    act(() => {
      result.current.setEmailValue("pending@example.test")
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(
      enSettings.security.email.pendingSame.replace("{{email}}", "Pending@Example.TEST")
    )
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("syncs email and pending email when they update for the same account ID", async () => {
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result, rerender } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), {
      wrapper,
    })
    expect(result.current.emailValue).toBe("current@example.test")
    expect(result.current.pendingEmail).toBeNull()

    mocks.user = makeUser("user-1", "updated@example.test", "waiting@example.test")
    rerender()
    expect(result.current.emailValue).toBe("updated@example.test")
    expect(result.current.pendingEmail).toBe("waiting@example.test")

    mocks.user = makeUser("user-1", "waiting@example.test", null)
    rerender()
    expect(result.current.emailValue).toBe("waiting@example.test")
    expect(result.current.pendingEmail).toBeNull()
  })

  it("empties the address field when the account signs out", async () => {
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result, rerender } = renderHook(() => useEmailChange({ setSnackbar: vi.fn() }), {
      wrapper,
    })
    expect(result.current.emailValue).toBe("current@example.test")

    mocks.user = null
    rerender()

    expect(result.current.emailValue).toBe("")
  })

  it("ignores a resolved submit from an earlier account without overwriting the new account", async () => {
    const pendingPost = deferred<{ data: object }>()
    mocks.post.mockReturnValueOnce(pendingPost.promise)
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result, rerender } = renderHook(() => useEmailChange({ setSnackbar }), { wrapper })
    const oldCredential = ["old", "example", "pass"].join("-")
    const nextCredential = ["next", "example", "pass"].join("-")

    act(() => {
      result.current.setEmailValue("next-a@example.test")
      result.current.setEmailPassword(oldCredential)
    })
    let obsoleteOp!: Promise<void>
    act(() => {
      obsoleteOp = result.current.handleEmailSubmit()
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-2", "second@example.test", null)
    rerender()
    act(() => {
      result.current.setEmailPassword(nextCredential)
    })

    await act(async () => {
      pendingPost.resolve({ data: {} })
      await obsoleteOp
    })

    expect(result.current.pendingEmail).toBeNull()
    expect(result.current.emailPassword).toBe(nextCredential)
    expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("suppresses step-up, errors, and snackbar when an earlier account's submit rejects after switching", async () => {
    const pending428 = deferred<{ data: object }>()
    const pending400 = deferred<{ data: object }>()
    const activePending = deferred<{ data: object }>()
    mocks.post
      .mockReturnValueOnce(pending428.promise)
      .mockReturnValueOnce(pending400.promise)
      .mockReturnValueOnce(activePending.promise)
    const openStepUpFor = vi.fn()
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result, rerender } = renderHook(() => useEmailChange({ setSnackbar, openStepUpFor }), {
      wrapper,
    })
    const enteredCredential = ["current", "example", "pass"].join("-")

    act(() => {
      result.current.setEmailValue("next-a@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    let obsolete428!: Promise<void>
    act(() => {
      obsolete428 = result.current.handleEmailSubmit()
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-2", "second@example.test")
    rerender()
    await act(async () => {
      pending428.reject(createHttpError(428))
      await obsolete428
    })
    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.emailError).toBeNull()
    expect(result.current.emailPasswordError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    act(() => {
      result.current.setEmailValue("next-b@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    let obsolete400!: Promise<void>
    act(() => {
      obsolete400 = result.current.handleEmailSubmit()
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-3", "third@example.test")
    rerender()
    act(() => {
      result.current.setEmailValue("next-c@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    let activeOp!: Promise<void>
    act(() => {
      activeOp = result.current.handleEmailSubmit()
    })
    expect(result.current.emailBusy).toBe(true)

    try {
      await act(async () => {
        pending400.reject(createHttpError(400, "Stale account error"))
        await obsolete400
      })
      expect(result.current.emailError).toBeNull()
      expect(result.current.emailPasswordError).toBeNull()
      expect(setSnackbar).not.toHaveBeenCalled()
      expect(result.current.emailBusy).toBe(true)
    } finally {
      await act(async () => {
        activePending.resolve({ data: {} })
        await activeOp
      })
    }
    expect(result.current.emailBusy).toBe(false)
  })

  it("routes the localized invalid-password detail to the password field and other strings to the email field", async () => {
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useEmailChange({ setSnackbar }), { wrapper })
    const enteredCredential = ["wrong", "example", "pass"].join("-")

    mocks.post.mockRejectedValueOnce(
      createHttpError(400, enSettings.security.email.errors.invalidPassword)
    )
    act(() => {
      result.current.setEmailValue("next@example.test")
      result.current.setEmailPassword(enteredCredential)
    })
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailPasswordError).toBe(enSettings.security.email.errors.invalidPassword)
    expect(result.current.emailError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    mocks.post.mockRejectedValueOnce(createHttpError(400, "Domain not allowed"))
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe("Domain not allowed")
    expect(result.current.emailPasswordError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    mocks.post.mockRejectedValueOnce(createHttpError(428))
    await act(async () => {
      await result.current.handleEmailSubmit()
    })
    expect(result.current.emailError).toBe(enSettings.security.email.failed)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: enSettings.security.email.failed,
      severity: "error",
    })
  })
})
