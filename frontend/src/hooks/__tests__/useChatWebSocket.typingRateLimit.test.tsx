import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { chatApi } from "@/api/chat"
import api from "@/api/client"
import { isRateLimited } from "@/api/interceptors/rateLimit"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { WebSocketProvider, useChatWebSocket } from "../useChatWebSocket"

vi.mock("@/db/lazy", () => ({ getDatabaseLazily: vi.fn() }))

/**
 * A typing signal that the server limited is dropped, not retried: after its
 * Retry-After the person may have stopped typing. Nothing goes out for any chat
 * until then, nothing else waits for it, and an ended account clears the wait.
 */

const START = Date.UTC(2026, 11, 16, 12, 0, 0)
const USER_A = "11111111-1111-4111-8111-111111111111"
const USER_B = "22222222-2222-4222-8222-222222222222"
const CHAT_A = "33333333-3333-4333-8333-333333333333"
const CHAT_B = "44444444-4444-4444-8444-444444444444"

const limited = (retryAfter?: string) =>
  new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 429,
    statusText: "Too Many Requests",
    headers: AxiosHeaders.from(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
    data: { detail: "slow down" },
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse)

const mountHook = (currentUserId: string | undefined = USER_A) => {
  const queryClient = new QueryClient()
  const initialProps: { userId: string | undefined } = { userId: currentUserId }
  return renderHook(
    ({ userId }: { userId: string | undefined }) =>
      useChatWebSocket({ enabled: false, currentUserId: userId }),
    {
      initialProps,
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <WebSocketProvider>{children}</WebSocketProvider>
        </QueryClientProvider>
      ),
    }
  )
}

/** Lets pending promise callbacks run, then moves the fake clock by `ms`. */
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

describe("useChatWebSocket — typing after a 429", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("drops the signal, sends none to any chat until the Retry-After is over, then resumes", async () => {
    const sendTyping = vi
      .spyOn(chatApi, "sendTyping")
      .mockRejectedValueOnce(limited("30"))
      .mockResolvedValue(undefined)
    const { result } = mountHook()

    act(() => result.current.sendTyping(CHAT_A))
    await advance(0)
    expect(sendTyping).toHaveBeenCalledTimes(1)

    // Neither the same chat nor another one, however often the person types.
    await advance(1_000)
    act(() => result.current.sendTyping(CHAT_A))
    act(() => result.current.sendTyping(CHAT_B))
    await advance(28_999)
    act(() => result.current.sendTyping(CHAT_A))
    act(() => result.current.sendTyping(CHAT_B))
    expect(sendTyping).toHaveBeenCalledTimes(1)

    // The 30 s are over at t = 30 s; the 500 ms throttle applies again as usual.
    await advance(1)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(2)
    act(() => result.current.sendTyping(CHAT_A))
    act(() => result.current.sendTyping(CHAT_B))
    expect(sendTyping).toHaveBeenCalledTimes(3)
  })

  it("waits the default 2 s when the 429 names no Retry-After, and reads an HTTP date", async () => {
    const sendTyping = vi
      .spyOn(chatApi, "sendTyping")
      .mockRejectedValueOnce(limited())
      .mockRejectedValueOnce(limited("Wed, 16 Dec 2026 12:00:12 GMT"))
      .mockResolvedValue(undefined)
    const { result } = mountHook()

    act(() => result.current.sendTyping(CHAT_A))
    await advance(1_999)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(1)

    await advance(1)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(2)

    // The second 429 came at t = 2 s and named 12:00:12, so 10 s are left.
    await advance(9_999)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(2)
    await advance(1)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(3)
  })

  it.each([
    ["a plain error", () => new Error("offline")],
    ["a network error without a response", () => new AxiosError("Network Error", "ERR_NETWORK")],
    [
      "a server error",
      () =>
        new AxiosError("Server Error", "ERR_BAD_RESPONSE", undefined, undefined, {
          status: 500,
          statusText: "Internal Server Error",
          headers: AxiosHeaders.from({ "retry-after": "30" }),
          data: {},
          config: { headers: new AxiosHeaders() },
        } as AxiosResponse),
    ],
    ["a value that is not an error", () => undefined],
  ])("keeps typing after %s: only a 429 stops the signal", async (_name, makeError) => {
    const sendTyping = vi
      .spyOn(chatApi, "sendTyping")
      .mockRejectedValueOnce(makeError())
      .mockResolvedValue(undefined)
    const { result } = mountHook()

    act(() => result.current.sendTyping(CHAT_A))
    await advance(500)
    act(() => result.current.sendTyping(CHAT_A))

    expect(sendTyping).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["signs out", undefined],
    ["switches to another account", USER_B],
  ])("clears the wait when the person %s", async (_name, nextUserId) => {
    const sendTyping = vi
      .spyOn(chatApi, "sendTyping")
      .mockRejectedValueOnce(limited("60"))
      .mockResolvedValue(undefined)
    const { result, rerender } = mountHook()

    act(() => result.current.sendTyping(CHAT_A))
    await advance(0)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(1)

    rerender({ userId: nextUserId })
    // Not even the 500 ms throttle of the old account carries over.
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(2)
  })

  it("does not let a 429 for an account that has since ended stop the next one", async () => {
    let rejectOldAccountSignal!: (reason: unknown) => void
    const sendTyping = vi
      .spyOn(chatApi, "sendTyping")
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectOldAccountSignal = reject
          })
      )
      .mockResolvedValue(undefined)
    const { result, rerender } = mountHook(USER_A)

    act(() => result.current.sendTyping(CHAT_A))
    rerender({ userId: USER_B })
    await act(async () => {
      rejectOldAccountSignal(limited("60"))
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(2)
  })

  it("never shortens a wait that is already running", async () => {
    const sendTyping = vi
      .spyOn(chatApi, "sendTyping")
      .mockRejectedValueOnce(limited("30"))
      .mockImplementationOnce(() => Promise.reject(limited("1")))
      .mockResolvedValue(undefined)
    const { result } = mountHook()

    // Two signals were in flight when the first answer came back.
    act(() => result.current.sendTyping(CHAT_A))
    act(() => result.current.sendTyping(CHAT_B))
    await advance(0)
    expect(sendTyping).toHaveBeenCalledTimes(2)

    await advance(29_999)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(2)
    await advance(1)
    act(() => result.current.sendTyping(CHAT_A))
    expect(sendTyping).toHaveBeenCalledTimes(3)
  })

  describe("through the real client", () => {
    const sent: Array<{ url: string; at: number }> = []

    beforeEach(() => {
      sent.length = 0
      let typingCalls = 0
      api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
        const url = String(config.url)
        sent.push({ url, at: Date.now() - START })
        if (url.endsWith("/typing")) {
          typingCalls += 1
          if (typingCalls === 1) {
            // The adapter reports a rejected status the way axios does: as an AxiosError.
            throw new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", config, undefined, {
              status: 429,
              statusText: "Too Many Requests",
              headers: AxiosHeaders.from({ "retry-after": "30" }),
              data: { detail: "slow down" },
              config,
            } as AxiosResponse)
          }
        }
        return {
          config,
          data: { id: "message-1" },
          status: 200,
          statusText: "OK",
          headers: new AxiosHeaders(),
          request: {},
        } as AxiosResponse
      })
    })

    const sentTo = (suffix: string) => sent.filter(({ url }) => url.endsWith(suffix))

    it("sends it once, never retries it, and does not delay a message sent meanwhile", async () => {
      const { result } = mountHook()

      act(() => result.current.sendTyping(CHAT_A))
      await advance(0)
      expect(isRateLimited()).toBe(false)

      // The person sends the message they were typing: it goes out at once.
      await act(async () => {
        await expect(chatApi.sendMessage(CHAT_A, "hello")).resolves.toMatchObject({
          id: "message-1",
        })
      })
      expect(sentTo("/messages").map(({ at }) => at)).toEqual([0])

      // The limited signal is not sent again after its 30 s, and none follows it.
      await advance(10_000)
      act(() => result.current.sendTyping(CHAT_A))
      act(() => result.current.sendTyping(CHAT_B))
      await advance(19_999)
      expect(sentTo("/typing").map(({ at }) => at)).toEqual([0])

      // Typing resumes once the wait is over, with the next keystroke.
      await advance(1)
      act(() => result.current.sendTyping(CHAT_A))
      await advance(0)
      expect(sentTo("/typing").map(({ at }) => at)).toEqual([0, 30_000])
      expect(isRateLimited()).toBe(false)
    })
  })
})
