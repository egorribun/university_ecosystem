import { AxiosError, AxiosHeaders } from "axios"
import { act, renderHook, waitFor } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useLoginForm } from "../useLoginFlow"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"

const loginMock = vi.fn()

vi.mock("@/contexts/AuthContext", async () => {
  const { ChallengeLockedError: RealChallengeLockedError } =
    await vi.importActual<typeof import("@/types/Auth")>("@/types/Auth")
  return {
    useAuth: () => ({
      login: loginMock,
      pendingMfa: null,
    }),
    ChallengeLockedError: RealChallengeLockedError,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

function LoginFormSnapshot() {
  const { form } = useLoginForm()
  return (
    <output
      data-email={form.watch("email")}
      data-remember-email={String(form.watch("rememberEmail"))}
    />
  )
}

describe("useLoginForm edge behavior", () => {
  beforeEach(() => {
    loginMock.mockReset()
    window.localStorage.clear()
    useRegistrationNoticeStore.setState({ email: null })
  })

  afterEach(() => {
    window.localStorage.clear()
    useRegistrationNoticeStore.setState({ email: null })
  })

  it("starts empty and unchecked before effects run with a saved address", () => {
    window.localStorage.setItem("auth:lastEmail", JSON.stringify("saved@example.com"))

    const markup = renderToString(<LoginFormSnapshot />)
    const doc = new DOMParser().parseFromString(markup, "text/html")
    const snapshot = doc.querySelector("output")

    expect(snapshot?.getAttribute("data-email")).toBe("")
    expect(snapshot?.getAttribute("data-remember-email")).toBe("false")
  })

  it("uses the localized session-limit message when every session slot is taken", async () => {
    const error = new AxiosError(
      "Request failed with status code 409",
      undefined,
      undefined,
      undefined,
      {
        status: 409,
        headers: new AxiosHeaders(),
        data: { detail: "too_many_sessions" },
        statusText: "Conflict",
        config: { headers: new AxiosHeaders() },
      }
    )
    loginMock.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useLoginForm())
    act(() => {
      result.current.form.setValue("email", "a@b.dev")
      result.current.form.setValue("password", "Password123!")
    })

    await act(async () => {
      await result.current.onSubmit()
    })

    await waitFor(() => expect(result.current.submitError).toBe("common:errors.tooManySessions"))
    expect(result.current.form.formState.errors.root?.type).toBe("server")
  })
})
