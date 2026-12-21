import { renderHook, act, waitFor } from "@testing-library/react"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { useEventRegistration } from "../useEventRegistration"
import { http, HttpResponse } from "msw"
import { server } from "@/tests/mocks/server"

describe("useEventRegistration", () => {
  const mockUser = {
    id: 123,
    username: "testuser",
    email: "test@example.com",
    is_active: true,
    avatar_url_optimized: null,
    cover_url_optimized: null,
  } as any
  const eventId = "event-456"

  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  it("initializes with provided state", () => {
    const { result } = renderHook(() =>
      useEventRegistration({
        eventId,
        user: mockUser,
        initialRegistered: true,
        initialParticipantCount: 5,
      })
    )

    expect(result.current.isRegistered).toBe(true)
    expect(result.current.participantCount).toBe(5)
  })

  it("registers for an event optimistically", async () => {
    server.use(
      http.post("*/events/attendance", () => {
        return HttpResponse.json({ qr_token: "mock-qr-token" })
      })
    )

    const { result } = renderHook(() =>
      useEventRegistration({
        eventId,
        user: mockUser,
        initialRegistered: false,
        initialParticipantCount: 10,
      })
    )

    await act(async () => {
      await result.current.register()
    })

    await waitFor(() => expect(result.current.isRegistered).toBe(true))
    expect(result.current.participantCount).toBe(11)
    // The optimistic flag above flips before the server answers; the QR token
    // only arrives with that answer, so wait for it rather than race the request.
    await waitFor(() => expect(result.current.qrToken).toBe("mock-qr-token"))
    expect(localStorage.getItem(`event:qr:${eventId}:123`)).toBe("mock-qr-token")
  })

  it("unregisters from an event optimistically", async () => {
    server.use(
      http.delete("*/events/attendance", () => {
        return new HttpResponse(null, { status: 204 })
      })
    )

    const { result } = renderHook(() =>
      useEventRegistration({
        eventId,
        user: mockUser,
        initialRegistered: true,
        initialParticipantCount: 10,
      })
    )

    await act(async () => {
      await result.current.unregister()
    })

    await waitFor(() => expect(result.current.isRegistered).toBe(false))
    expect(result.current.participantCount).toBe(9)
    expect(result.current.qrToken).toBeUndefined()
  })

  it("reverts optimistic state on API failure", async () => {
    server.use(
      http.post("*/events/attendance", () => {
        return new HttpResponse(null, { status: 500 })
      }),
      http.get("*/events/:id", () => {
        return HttpResponse.json({
          id: eventId,
          title: "Test Event",
          is_registered: false,
          participant_count: 10,
        })
      })
    )

    const onNotify = vi.fn()
    const { result } = renderHook(() =>
      useEventRegistration({
        eventId,
        user: mockUser,
        initialRegistered: false,
        initialParticipantCount: 10,
        onNotify,
      })
    )

    await act(async () => {
      result.current.register()
    })

    // It should briefly be true, but we want to see it go back to false
    await waitFor(() => expect(result.current.isRegistered).toBe(false), { timeout: 2000 })
    expect(result.current.participantCount).toBe(10)
    expect(onNotify).toHaveBeenCalled()
  })

  describe("the cached registration flag", () => {
    const cachedFlag = `event:reg:${eventId}:123`
    const cachedQr = `event:qr:${eventId}:123`

    it("stands in for the server's answer until it arrives", () => {
      localStorage.setItem(cachedFlag, "1")

      const { result } = renderHook(() => useEventRegistration({ eventId, user: mockUser }))

      expect(result.current.isRegistered).toBe(true)
    })

    it("never overrides an answer the server already gave", () => {
      localStorage.setItem(cachedFlag, "1")
      localStorage.setItem(cachedQr, "stale-qr")

      const { result } = renderHook(() =>
        useEventRegistration({ eventId, user: mockUser, initialRegistered: false })
      )

      expect(result.current.isRegistered).toBe(false)
      expect(result.current.qrToken).toBeUndefined()
      expect(localStorage.getItem(cachedFlag)).toBeNull()
      expect(localStorage.getItem(cachedQr)).toBeNull()
    })

    it("is dropped, with its QR token, when the server then says unregistered", async () => {
      localStorage.setItem(cachedFlag, "1")
      localStorage.setItem(cachedQr, "stale-qr")
      type Props = { initialRegistered?: boolean }
      const { result, rerender } = renderHook(
        ({ initialRegistered }: Props) =>
          useEventRegistration({ eventId, user: mockUser, initialRegistered }),
        { initialProps: {} as Props }
      )
      expect(result.current.isRegistered).toBe(true)

      rerender({ initialRegistered: false })

      await waitFor(() => expect(result.current.isRegistered).toBe(false))
      expect(localStorage.getItem(cachedFlag)).toBeNull()
      expect(localStorage.getItem(cachedQr)).toBeNull()
      expect(result.current.qrToken).toBeUndefined()
    })

    it("is kept when the server confirms the registration", async () => {
      localStorage.setItem(cachedFlag, "1")
      type Props = { initialRegistered?: boolean }
      const { result, rerender } = renderHook(
        ({ initialRegistered }: Props) =>
          useEventRegistration({ eventId, user: mockUser, initialRegistered }),
        { initialProps: {} as Props }
      )

      rerender({ initialRegistered: true })

      await waitFor(() => expect(result.current.isRegistered).toBe(true))
      expect(localStorage.getItem(cachedFlag)).toBe("1")
    })
  })
})
