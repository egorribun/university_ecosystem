import type { MutableRefObject, PropsWithChildren } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { createQueryClient } from "@/app/queryClient"
import { useAuthApi } from "@/hooks/auth/useAuthApi"
import { broadcastProfileEvent, useProfileSync } from "@/hooks/auth/useProfileSync"
import { getSessionEpoch } from "@/stores/sessionEpoch"
import { deferred } from "@/tests/helpers/testHarness"

// Real channels under a name of this file's own, so no other test file can speak.
const NativeBroadcastChannel = globalThis.BroadcastChannel
const suffix = crypto.randomUUID()
class FileBroadcastChannel extends NativeBroadcastChannel {
  constructor(name: string) {
    super(`${name}:${suffix}`)
  }
}

const otherTabs: BroadcastChannel[] = []

/** Another tab of the origin: a channel object of its own. */
const openOtherTab = () => {
  const channel = new BroadcastChannel("ecosystem.profile.sync")
  const received: unknown[] = []
  channel.onmessage = ({ data }) => received.push(data)
  otherTabs.push(channel)
  return { channel, received }
}

/**
 * A channel gets its messages in posting order: once this tab has dropped the
 * challenge it was given, it has handled everything that was posted to it before.
 */
const settle = async (other: BroadcastChannel, tab: () => ReturnType<typeof useProfileSync>) => {
  act(() => tab().updatePendingMfa({ ticket: "probe", methods: [] } as never, { broadcast: false }))
  other.postMessage({ type: "mfa-cleared" })
  await waitFor(() => expect(tab().pendingMfa).toBeNull())
}

const renderTab = (hook = useProfileSync, options: { reactStrictMode?: boolean } = {}) => {
  const queryClient = createQueryClient()
  vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
    new Promise<never>(() => undefined) as ReturnType<typeof queryClient.fetchQuery>
  )
  const signingKeyRef: MutableRefObject<string | null> = { current: null }
  const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
  // Called exactly once by every sign-out of this tab.
  const updateSessionSigningKey = vi.fn()
  const view = renderHook(
    () => hook(updateSessionSigningKey, signingKeyRef, promiseRef, async () => null),
    {
      ...options,
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    }
  )
  return { ...view, updateSessionSigningKey }
}

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", FileBroadcastChannel)
})

afterEach(() => {
  for (const channel of otherTabs.splice(0)) channel.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("the profile broadcast reaches other tabs only", () => {
  it("signs the tab out once and raises the epoch once for one event", async () => {
    const tab = renderTab()
    const other = openOtherTab()
    const before = getSessionEpoch()

    act(() => tab.result.current.handleUnauthorized())
    const signedOutEpoch = getSessionEpoch()
    await settle(other.channel, () => tab.result.current)

    expect(signedOutEpoch).toBeGreaterThan(before)
    expect(getSessionEpoch()).toBe(signedOutEpoch)
    expect(tab.updateSessionSigningKey).toHaveBeenCalledOnce()
    expect(other.received).toEqual([{ type: "unauthorized" }])
  })

  it("signs a second tab out exactly once", async () => {
    // A tab is its own module instance: its own channel and its own epoch.
    vi.resetModules()
    const secondSync = await import("@/hooks/auth/useProfileSync")
    const secondStore = await import("@/stores/sessionEpoch")
    const first = renderTab()
    const second = renderTab(secondSync.useProfileSync)
    const other = openOtherTab()
    const firstBefore = getSessionEpoch()
    const secondBefore = secondStore.getSessionEpoch()

    act(() => first.result.current.handleUnauthorized())
    const firstRise = getSessionEpoch() - firstBefore
    await settle(other.channel, () => second.result.current)

    expect(second.updateSessionSigningKey).toHaveBeenCalledOnce()
    expect(secondStore.getSessionEpoch() - secondBefore).toBe(firstRise)
    await settle(other.channel, () => first.result.current)
    expect(first.updateSessionSigningKey).toHaveBeenCalledOnce()
  })

  it("keeps mounted hooks of one tab silent to each other until the last one leaves", async () => {
    const close = vi.spyOn(NativeBroadcastChannel.prototype, "close")
    const leaving = renderTab()
    const staying = renderTab()
    const other = openOtherTab()

    act(() => leaving.result.current.handleUnauthorized())
    await settle(other.channel, () => staying.result.current)
    expect(staying.updateSessionSigningKey).not.toHaveBeenCalled()
    expect(other.received).toEqual([{ type: "unauthorized" }])

    leaving.unmount()
    expect(close).not.toHaveBeenCalled()
    other.channel.postMessage({ type: "unauthorized" })
    await settle(other.channel, () => staying.result.current)
    expect(staying.updateSessionSigningKey).toHaveBeenCalledOnce()
    expect(leaving.updateSessionSigningKey).toHaveBeenCalledOnce()

    staying.unmount()
    expect(close).toHaveBeenCalledOnce()
  })

  it("tells other tabs while nothing is mounted, without hearing it later", async () => {
    const other = openOtherTab()
    // Before the first mount: whoever subscribes afterwards must not get it.
    broadcastProfileEvent({ type: "unauthorized", signedOut: true })
    const tab = renderTab()
    await settle(other.channel, () => tab.result.current)
    expect(tab.updateSessionSigningKey).not.toHaveBeenCalled()

    // After the last unmount the shared channel is closed.
    tab.unmount()
    broadcastProfileEvent({ type: "mfa-cleared" })
    await waitFor(() =>
      expect(other.received).toEqual([
        { type: "unauthorized", signedOut: true },
        { type: "mfa-cleared" },
      ])
    )
  })

  it("keeps a challenge in the tab that asked for it and announces only its end", async () => {
    const tab = renderTab()
    const other = openOtherTab()

    act(() => tab.result.current.updatePendingMfa({ ticket: "own", methods: [] } as never))
    act(() => tab.result.current.updatePendingMfa(null))

    await waitFor(() => expect(other.received).toEqual([{ type: "mfa-cleared" }]))
  })

  it("closes the channel it opened only to tell the other tabs", () => {
    const close = vi.spyOn(NativeBroadcastChannel.prototype, "close")

    broadcastProfileEvent({ type: "mfa-cleared" })

    expect(close).toHaveBeenCalledOnce()
  })

  it("keeps one working subscription through StrictMode's replayed effects", async () => {
    const tab = renderTab(useProfileSync, { reactStrictMode: true })
    const other = openOtherTab()

    act(() => tab.result.current.handleUnauthorized())
    await settle(other.channel, () => tab.result.current)
    expect(tab.updateSessionSigningKey).toHaveBeenCalledOnce()
    expect(other.received).toEqual([{ type: "unauthorized" }])

    other.channel.postMessage({ type: "unauthorized" })
    await settle(other.channel, () => tab.result.current)
    expect(tab.updateSessionSigningKey).toHaveBeenCalledTimes(2)
  })

  it("lets a sign-in started right after a 401 finish", async () => {
    const answer = deferred<{ status: number; data: unknown }>()
    vi.spyOn(api, "post").mockImplementation(() => answer.promise)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as ReturnType<typeof queryClient.fetchQuery>
    )
    const signingKeyRef: MutableRefObject<string | null> = { current: null }
    const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
    const updateSessionSigningKey = vi.fn()
    // Wired as AuthProvider wires them.
    const { result, unmount } = renderHook(
      () => {
        const sync = useProfileSync(
          updateSessionSigningKey,
          signingKeyRef,
          promiseRef,
          async () => null
        )
        const { login } = useAuthApi(
          sync.user,
          sync.setUser,
          sync.updatePendingMfa,
          sync.handleUnauthorized,
          updateSessionSigningKey,
          sync.authOperation,
          sync.setAuthOperation,
          () => undefined,
          sync.pendingMfa
        )
        return { ...sync, login }
      },
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      }
    )
    const other = openOtherTab()

    // What every 401 path calls, then the next sign-in before any later task runs.
    act(() => result.current.handleUnauthorized())
    let signIn!: Promise<unknown>
    act(() => {
      signIn = result.current.login("student@example.test", "not-a-real-password")
    })
    await settle(other.channel, () => result.current)
    expect(result.current.authOperation).toBe(true)
    await act(async () => {
      answer.resolve({ status: 202, data: { ticket: "second-factor", methods: [] } })
      await signIn
    })

    const challenge = { ticket: "second-factor", methods: [], reason: "login" }
    await expect(signIn).resolves.toEqual(challenge)
    expect(result.current.pendingMfa).toEqual(challenge)
    unmount()
  })
})
