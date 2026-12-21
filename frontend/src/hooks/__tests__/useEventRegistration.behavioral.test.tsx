// Behavioral tests for event registration scoping, QR cleanup, i18n, and error recovery.
import { Activity, Suspense, use, useLayoutEffect, type ReactNode } from "react"
import { act, render, renderHook, screen } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { User } from "@/types/User"

const mockGet = vi.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPost = vi.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockDelete = vi.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()

vi.mock("@/api/client", () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}))

import { useEventRegistration } from "../useEventRegistration"
import { deferred } from "@/tests/helpers/testHarness"

type HookProps = Parameters<typeof useEventRegistration>[0]
type RegistrationReturn = ReturnType<typeof useEventRegistration>

const userA: User = {
  id: "user-1",
  email: "student-a@example.edu",
  is_active: true,
}

const createHttpError = (status: number, detail?: string) => {
  const config = { headers: new AxiosHeaders() }
  return new AxiosError(
    `Request failed with status ${status}`,
    "ERR_BAD_REQUEST",
    config,
    undefined,
    {
      config,
      status,
      statusText: "Error",
      headers: new AxiosHeaders(),
      data: detail === undefined ? {} : { detail },
    }
  )
}

const createNonNumericStatusError = (detail: string) =>
  Object.assign(new AxiosError("Bad gateway", "ERR_BAD_RESPONSE"), {
    response: {
      status: "500",
      data: { detail },
    },
  })

function RegistrationProbe({
  onCapture,
}: {
  onCapture: (registration: RegistrationReturn) => void
}) {
  const registration = useEventRegistration({
    eventId: "event-1",
    user: userA,
    initialRegistered: false,
  })
  useLayoutEffect(() => {
    onCapture(registration)
  })
  return <output aria-label="loading">{String(registration.isLoading)}</output>
}

describe("useEventRegistration (behavioral)", () => {
  beforeEach(() => {
    localStorage.clear()
    mockGet.mockReset()
    mockPost.mockReset()
    mockDelete.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it("loads the events translation namespace when notifying on registration success", async () => {
    const instance = createLazyI18n({
      events: {
        card: {
          messages: {
            registerSuccess: "You're registered for the event",
          },
        },
      },
    })

    mockPost.mockResolvedValueOnce({ data: { qr_token: "qr-1" } })
    const onNotify = vi.fn()

    const wrapper = ({ children }: { children: ReactNode }) => (
      <Suspense fallback={null}>
        <I18nextProvider i18n={instance}>{children}</I18nextProvider>
      </Suspense>
    )

    const { result } = renderHook(
      () =>
        useEventRegistration({
          eventId: "event-1",
          user: userA,
          initialRegistered: false,
          onNotify,
        }),
      { wrapper }
    )

    await act(async () => {
      await result.current.register()
    })

    expect(onNotify).toHaveBeenCalledWith("You're registered for the event")
  })

  it("preserves a persisted QR token when switching events while still signed in", async () => {
    mockPost.mockResolvedValueOnce({ data: { qr_token: "qr-event-a" } })

    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: false,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })

    await act(async () => {
      await result.current.register()
    })
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBe("qr-event-a")

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: false,
    })

    expect(localStorage.getItem("event:qr:event-a:user-1")).toBe("qr-event-a")
  })

  it("keeps isLoading true while a second operation on the active scope is still pending", async () => {
    const firstActiveReq = deferred<{ data: { qr_token: string } }>()
    const secondActiveReq = deferred<{ data: { qr_token: string } }>()
    mockPost
      .mockReturnValueOnce(firstActiveReq.promise)
      .mockResolvedValueOnce({ data: { qr_token: "stale-qr" } })
      .mockReturnValueOnce(secondActiveReq.promise)

    const initialProps: HookProps = {
      eventId: "event-old",
      user: userA,
      initialRegistered: false,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })
    const staleRegister = result.current.register

    rerender({
      eventId: "event-active",
      user: userA,
      initialRegistered: false,
    })

    act(() => {
      void result.current.register()
    })
    expect(result.current.isLoading).toBe(true)

    await act(async () => {
      await staleRegister()
    })
    expect(result.current.isLoading).toBe(true)

    act(() => {
      void result.current.register()
    })
    expect(mockPost).toHaveBeenCalledTimes(3)
    expect(result.current.isLoading).toBe(true)

    await act(async () => {
      firstActiveReq.resolve({ data: { qr_token: "active-qr-1" } })
      await firstActiveReq.promise
    })
    expect(result.current.isLoading).toBe(true)

    await act(async () => {
      secondActiveReq.resolve({ data: { qr_token: "active-qr-2" } })
      await secondActiveReq.promise
    })
    expect(result.current.isLoading).toBe(false)
    expect(result.current.qrToken).toBe("active-qr-2")
  })

  it("resets participant count when switching to a new event with the same initialParticipantCount prop", async () => {
    mockPost.mockResolvedValueOnce({ data: { qr_token: "qr-a" } })

    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: false,
      initialParticipantCount: 5,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })

    await act(async () => {
      await result.current.register()
    })
    expect(result.current.participantCount).toBe(6)

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: false,
      initialParticipantCount: 5,
    })

    expect(result.current.participantCount).toBe(5)
  })

  it("resets qrToken when switching between registered events and the new event has no token", () => {
    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: true,
      initialQrToken: "qr-a",
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })
    expect(result.current.qrToken).toBe("qr-a")

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: true,
      initialQrToken: undefined,
    })

    expect(result.current.qrToken).toBeUndefined()
  })

  it("clears the in-memory QR token when signed out so switching storage mode later cannot reveal it", () => {
    const initialProps: HookProps = {
      eventId: "event-a",
      user: null,
      initialRegistered: true,
      initialQrToken: "stale-secret",
      qrStorage: "memory",
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })
    expect(result.current.qrToken).toBeUndefined()

    rerender({
      eventId: "event-a",
      user: null,
      initialRegistered: true,
      initialQrToken: undefined,
      qrStorage: "persistent",
    })

    expect(result.current.qrToken).toBeUndefined()
  })

  it("never exposes a memory-mode QR token for a signed-out visitor on initial mount or after registration", async () => {
    const observedTokens: Array<string | undefined> = []
    mockPost.mockResolvedValueOnce({ data: { qr_token: "anon-memory-qr" } })

    const { result } = renderHook(() => {
      const registration = useEventRegistration({
        eventId: "event-a",
        user: null,
        initialRegistered: true,
        initialQrToken: "secret-before-effect",
        qrStorage: "memory",
      })
      useLayoutEffect(() => {
        observedTokens.push(registration.qrToken)
      }, [registration.qrToken])
      return registration
    })

    expect(observedTokens).toEqual([undefined])

    await act(async () => {
      await result.current.register()
    })

    expect(result.current.isRegistered).toBe(true)
    expect(result.current.qrToken).toBeUndefined()
  })

  it("treats an empty null event payload from sync as unregistered", async () => {
    mockGet.mockResolvedValueOnce({ data: null })

    const { result } = renderHook(() =>
      useEventRegistration({
        eventId: "event-a",
        user: userA,
        initialRegistered: true,
        initialParticipantCount: 9,
        initialQrToken: "qr-old",
      })
    )

    let outcome: "registered" | "unregistered" | null = null
    await act(async () => {
      outcome = await result.current.sync()
    })

    expect(outcome).toBe("unregistered")
    expect(result.current.isRegistered).toBe(false)
    expect(result.current.participantCount).toBe(9)
    expect(result.current.qrToken).toBeUndefined()
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBeNull()
  })

  it("preserves an existing persistent-mode QR token when sync omits my_qr_token", async () => {
    mockGet.mockResolvedValueOnce({
      data: { is_registered: true, participant_count: 5 },
    })

    const { result } = renderHook(() =>
      useEventRegistration({
        eventId: "event-a",
        user: userA,
        initialRegistered: true,
        initialQrToken: "existing-qr",
        qrStorage: "persistent",
      })
    )

    let outcome: "registered" | "unregistered" | null = null
    await act(async () => {
      outcome = await result.current.sync()
    })

    expect(outcome).toBe("registered")
    expect(result.current.qrToken).toBe("existing-qr")
  })

  it("does not request push education when an anonymous visitor registers directly", async () => {
    mockPost.mockResolvedValueOnce({ data: { qr_token: "anon-qr" } })
    const onEducationRequest = vi.fn()
    window.addEventListener("ecosystem:push-education-requested", onEducationRequest)
    try {
      const { result } = renderHook(() =>
        useEventRegistration({
          eventId: "event-a",
          user: null,
          initialRegistered: false,
        })
      )

      await act(async () => {
        await result.current.register()
      })

      expect(result.current.isRegistered).toBe(true)
      expect(onEducationRequest).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener("ecosystem:push-education-requested", onEducationRequest)
    }
  })

  it.each(["register", "unregister"] as const)(
    "does not resynchronize when %s fails with a non-numeric response status",
    async (operation) => {
      const error = createNonNumericStatusError("Malformed status")
      if (operation === "register") mockPost.mockRejectedValueOnce(error)
      else mockDelete.mockRejectedValueOnce(error)

      const onNotify = vi.fn()
      const { result } = renderHook(() =>
        useEventRegistration({
          eventId: "event-a",
          user: userA,
          initialRegistered: operation === "unregister",
          onNotify,
        })
      )

      await act(async () => {
        await result.current[operation]()
      })

      expect(mockGet).not.toHaveBeenCalled()
      expect(onNotify).toHaveBeenCalledWith("Malformed status")
    }
  )

  it("keeps deduplicating the active registration after a stale registration settles", async () => {
    const reqA = deferred<{ data: { qr_token: string } }>()
    const reqB = deferred<{ data: { qr_token: string } }>()
    mockPost.mockReturnValueOnce(reqA.promise).mockReturnValueOnce(reqB.promise)

    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: false,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })

    act(() => {
      void result.current.register()
    })

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: false,
    })

    act(() => {
      void result.current.register()
    })
    expect(mockPost).toHaveBeenCalledTimes(2)

    await act(async () => {
      reqA.resolve({ data: { qr_token: "qr-a" } })
      await reqA.promise
    })

    act(() => {
      void result.current.register()
    })
    expect(mockPost).toHaveBeenCalledTimes(2)

    await act(async () => {
      reqB.resolve({ data: { qr_token: "qr-b" } })
      await reqB.promise
    })
    expect(result.current.isRegistered).toBe(true)
    expect(result.current.qrToken).toBe("qr-b")
  })

  it("keeps deduplicating the active unregistration after a stale unregistration settles", async () => {
    const reqA = deferred<{ data: null }>()
    const reqB = deferred<{ data: null }>()
    mockDelete.mockReturnValueOnce(reqA.promise).mockReturnValueOnce(reqB.promise)

    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: true,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })

    act(() => {
      void result.current.unregister()
    })

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: true,
    })

    act(() => {
      void result.current.unregister()
    })
    expect(mockDelete).toHaveBeenCalledTimes(2)

    await act(async () => {
      reqA.resolve({ data: null })
      await reqA.promise
    })

    act(() => {
      void result.current.unregister()
    })
    expect(mockDelete).toHaveBeenCalledTimes(2)

    await act(async () => {
      reqB.resolve({ data: null })
      await reqB.promise
    })
    expect(result.current.isRegistered).toBe(false)
  })

  it("allows retrying unregistration on the same scope after a previous unregistration settles", async () => {
    mockDelete
      .mockRejectedValueOnce(createHttpError(400, "Try again"))
      .mockResolvedValueOnce({ data: null })

    const onNotify = vi.fn()
    const { result } = renderHook(() =>
      useEventRegistration({
        eventId: "event-a",
        user: userA,
        initialRegistered: true,
        onNotify,
      })
    )

    await act(async () => {
      await result.current.unregister()
    })
    expect(result.current.isRegistered).toBe(true)
    expect(onNotify).toHaveBeenCalledWith("Try again")

    await act(async () => {
      await result.current.unregister()
    })
    expect(mockDelete).toHaveBeenCalledTimes(2)
    expect(result.current.isRegistered).toBe(false)
  })

  it("clears both the in-memory QR token and cached storage entry when unregistering in memory mode", async () => {
    mockDelete.mockResolvedValueOnce({ data: null })

    const { result } = renderHook(() =>
      useEventRegistration({
        eventId: "event-a",
        user: userA,
        initialRegistered: true,
        initialQrToken: "memory-qr",
        qrStorage: "memory",
      })
    )
    expect(result.current.qrToken).toBe("memory-qr")

    localStorage.setItem("event:qr:event-a:user-1", "other-card-qr")

    await act(async () => {
      await result.current.unregister()
    })

    expect(result.current.isRegistered).toBe(false)
    expect(result.current.qrToken).toBeUndefined()
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBeNull()
  })

  it("still clears an earlier event's persisted QR token on logout after unregistering a different event", async () => {
    mockPost.mockResolvedValueOnce({ data: { qr_token: "qr-a" } })
    mockDelete.mockResolvedValueOnce({ data: null })

    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: false,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })

    await act(async () => {
      await result.current.register()
    })
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBe("qr-a")

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: true,
    })

    await act(async () => {
      await result.current.unregister()
    })
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBe("qr-a")

    rerender({
      eventId: "event-b",
      user: null,
      initialRegistered: false,
    })

    expect(localStorage.getItem("event:qr:event-a:user-1")).toBeNull()
  })

  it("stops tracking a persisted QR token for logout cleanup once that same event is unregistered", async () => {
    mockPost.mockResolvedValueOnce({ data: { qr_token: "qr-a" } })
    mockDelete.mockResolvedValueOnce({ data: null })

    const initialProps: HookProps = {
      eventId: "event-a",
      user: userA,
      initialRegistered: false,
    }
    const { result, rerender } = renderHook((props: HookProps) => useEventRegistration(props), {
      initialProps,
    })

    await act(async () => {
      await result.current.register()
    })
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBe("qr-a")

    await act(async () => {
      await result.current.unregister()
    })
    expect(localStorage.getItem("event:qr:event-a:user-1")).toBeNull()

    rerender({
      eventId: "event-b",
      user: userA,
      initialRegistered: false,
    })
    localStorage.setItem("event:qr:event-a:user-1", "other-card-qr")

    rerender({
      eventId: "event-b",
      user: null,
      initialRegistered: false,
    })

    expect(localStorage.getItem("event:qr:event-a:user-1")).toBe("other-card-qr")
  })

  it.each([
    ["registration", "post"],
    ["unregistration", "delete"],
  ] as const)(
    "stops reporting a pending %s that settled while the card was hidden",
    async (_operation, method) => {
      const request = deferred<{ data: Record<string, never> }>()
      ;(method === "post" ? mockPost : mockDelete).mockReturnValueOnce(request.promise)
      let latest!: RegistrationReturn
      const capture = (registration: RegistrationReturn) => (latest = registration)
      const view = (mode: "visible" | "hidden") => (
        <Activity mode={mode}>
          <RegistrationProbe onCapture={capture} />
        </Activity>
      )
      const { rerender } = render(view("visible"))

      act(() => {
        void (method === "post" ? latest.register() : latest.unregister())
      })
      expect(screen.getByLabelText("loading")).toHaveTextContent("true")

      rerender(view("hidden"))
      await act(async () => {
        request.resolve({ data: {} })
        await request.promise
      })
      rerender(view("visible"))

      expect(screen.getByLabelText("loading")).toHaveTextContent("false")
    }
  )

  it.each([
    ["registration", "post"],
    ["unregistration", "delete"],
  ] as const)(
    "does not leave a card loading after a Suspense boundary re-suspended around a pending %s",
    async (_operation, method) => {
      const request = deferred<{ data: Record<string, never> }>()
      ;(method === "post" ? mockPost : mockDelete).mockReturnValueOnce(request.promise)
      let latest!: RegistrationReturn
      const capture = (registration: RegistrationReturn) => (latest = registration)
      function Gate({ ready }: { ready: Promise<void> | null }) {
        if (ready) use(ready)
        return null
      }
      const view = (ready: Promise<void> | null) => (
        <Suspense fallback={<p>refreshing</p>}>
          <RegistrationProbe onCapture={capture} />
          <Gate ready={ready} />
        </Suspense>
      )
      const { rerender } = render(view(null))

      act(() => {
        void (method === "post" ? latest.register() : latest.unregister())
      })
      expect(screen.getByLabelText("loading")).toHaveTextContent("true")

      const reveal = deferred<void>()
      await act(async () => {
        rerender(view(reveal.promise))
      })
      expect(screen.getByText("refreshing")).toBeInTheDocument()
      await act(async () => {
        request.resolve({ data: {} })
        await request.promise
      })
      await act(async () => {
        reveal.resolve()
        await reveal.promise
      })

      expect(screen.queryByText("refreshing")).not.toBeInTheDocument()
      expect(screen.getByLabelText("loading")).toHaveTextContent("false")
    }
  )
})
