import { MessageChannel } from "node:worker_threads"
import type { MutableRefObject, PropsWithChildren } from "react"
import { Suspense, startTransition, useRef } from "react"
import { renderHook, act, waitFor, cleanup } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import * as logger from "@/app/logger"
import { createQueryClient, getQueryCacheIdentity, setQueryCacheIdentity } from "@/app/queryClient"
import { ENCRYPTED_CACHE_PLACEHOLDER_USER_ID } from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import {
  getStrictConsoleDiagnostics,
  resetStrictConsoleDiagnostics,
  withExpectedConsole,
} from "@/tests/strictConsole"
import {
  PROFILE_CACHE_SCHEMA_VERSION,
  PROFILE_CACHE_STORAGE_KEY,
  broadcastProfileEvent,
  currentUserQueryKey,
  encryptData,
  fetchCurrentUser,
  readCachedUserAsync,
  resolveInitialInitializingStateWithoutLhci,
  signPayload,
  shouldBroadcastProfileUnauthorized,
  useProfileSync,
  type CacheSignaturePayload,
  type CachedUserSnapshot,
} from "@/hooks/auth/useProfileSync"

/**
 * useProfileSync.branches — drives the heavy hook-body effects + the
 * exported `fetchCurrentUser` branches that the AuthProvider-level specs
 * cannot easily isolate.
 *
 * The hook takes its session-key plumbing as args, so renderHook lets us
 * control the signing key, the auto-fetch effect, the storage /
 * BroadcastChannel sync, handleUnauthorized + clearProfile, and the
 * synchronous bootstrap (verifySignatureSync) directly.
 *
 * NEVER hits MSW for /users/me — `api.get` is spied per test.
 */

const mockSigningKey = Array.from({ length: 32 }, (_, i) => ((i * 13 + 7) % 16).toString(16)).join(
  ""
)
const PROFILE_CACHE_VERSION_KEY = "ecosystem.profile.cache.version"
const SESSION_GENERATION_STORAGE_KEY = "ecosystem.session.generation.v1"

const markCurrentCacheVersion = () => {
  localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
}

const base64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

const signSync = (payload: CacheSignaturePayload, key: string): string =>
  base64(hmac(sha256, utf8ToBytes(key), utf8ToBytes(JSON.stringify(payload))))

// ---------------------------------------------------------------------------
// renderHook harness: drives useProfileSync with controllable refs/callbacks.
// ---------------------------------------------------------------------------

type HarnessOpts = {
  signingKey?: string | null
  updateSessionSigningKey?: (key: string | null) => void
  ensureSessionSigningKey?: () => Promise<string | null>
  queryClient?: ReturnType<typeof createQueryClient>
  ssrAuthHint?: Parameters<typeof useProfileSync>[4]
}

const renderProfileSync = (opts: HarnessOpts = {}) => {
  const queryClient = opts.queryClient ?? createQueryClient()
  const initialKey = opts.signingKey !== undefined ? opts.signingKey : mockSigningKey
  const signingKeyRef = { current: initialKey } as MutableRefObject<string | null>
  const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>

  const updateSessionSigningKey =
    opts.updateSessionSigningKey ??
    vi.fn((key: string | null) => {
      signingKeyRef.current = key
    })
  const ensureSessionSigningKey =
    opts.ensureSessionSigningKey ??
    vi.fn(async () => {
      signingKeyRef.current = initialKey
      return initialKey
    })

  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  const view = renderHook(
    () => {
      return useProfileSync(
        updateSessionSigningKey,
        signingKeyRef,
        promiseRef,
        ensureSessionSigningKey,
        opts.ssrAuthHint
      )
    },
    { wrapper }
  )

  return {
    ...view,
    queryClient,
    updateSessionSigningKey,
    ensureSessionSigningKey,
  }
}

const renderProfileSyncWithPendingQuery = () => {
  let resolveFetch!: (value: unknown) => void
  const pendingFetch = new Promise<unknown>((resolve) => {
    resolveFetch = resolve
  })
  const queryClient = createQueryClient()
  vi.spyOn(queryClient, "fetchQuery").mockReturnValue(pendingFetch as never)
  const signingKeyRef = { current: mockSigningKey } as MutableRefObject<string | null>
  const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = renderHook(
    () =>
      useProfileSync(
        vi.fn(),
        signingKeyRef,
        promiseRef,
        vi.fn(async () => mockSigningKey)
      ),
    { wrapper }
  )
  return { ...view, queryClient, resolveFetch }
}

let savedAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(() => {
  savedAuthState = useAuthStore.getState()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  const failures: unknown[] = []
  const attempt = (action: () => void) => {
    try {
      action()
    } catch (error) {
      failures.push(error)
    }
  }
  try {
    attempt(cleanup)
  } finally {
    attempt(() => vi.restoreAllMocks())
    attempt(() => vi.unstubAllGlobals())
    attempt(() => vi.unstubAllEnvs())
    attempt(() => useAuthStore.setState(savedAuthState, true))
  }
  if (failures.length) throw new AggregateError(failures, "Profile branches cleanup failed")
})

// ---------------------------------------------------------------------------
// Early, focused mutation contracts.  These deliberately sit before the
// broad hook matrix so a focused mutation cannot spend the whole related-test
// budget before reaching the exact behavioral assertion that distinguishes it.
// ---------------------------------------------------------------------------

describe("useProfileSync focused mutation survivor contracts", () => {
  it("treats a user object with an absent id as a non-LHCI snapshot", () => {
    expect(
      resolveInitialInitializingStateWithoutLhci({
        isServer: false,
        userState: { id: undefined } as never,
      })
    ).toBe(false)
  })

  it("recognizes an LHCI-prefixed user id as an initializing snapshot", () => {
    expect(
      resolveInitialInitializingStateWithoutLhci({
        isServer: false,
        userState: { id: "lhci-synthetic-user" } as never,
      })
    ).toBe(true)
  })

  it("rejects ordinary ids when evaluating the LHCI prefix", () => {
    expect(
      resolveInitialInitializingStateWithoutLhci({
        isServer: false,
        userState: { id: "ordinary-user" } as never,
      })
    ).toBe(false)
  })

  it("publishes a null profile over an unowned encrypted placeholder on cold mount", async () => {
    let resolveResponse!: (value: { data: typeof testUser }) => void
    const response = new Promise<{ data: typeof testUser }>((resolve) => {
      resolveResponse = resolve
    })
    vi.spyOn(api, "get").mockReturnValue(response as never)
    const queryClient = createQueryClient()
    queryClient.setQueryData(currentUserQueryKey, {
      ...testUser,
      id: ENCRYPTED_CACHE_PLACEHOLDER_USER_ID,
    })
    const setQueryData = vi.spyOn(queryClient, "setQueryData")
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })

    try {
      await waitFor(() => expect(api.get).toHaveBeenCalledWith("/users/me", expect.any(Object)))
      expect(view.result.current.user).toBeNull()
      expect(setQueryData).toHaveBeenCalledWith(currentUserQueryKey, null)
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull()
    } finally {
      await act(async () => {
        view.unmount()
        resolveResponse({ data: testUser })
        await Promise.allSettled(fetchQuery.mock.results.map(({ value }) => value))
      })
      queryClient.clear()
    }
  })

  it("rejects a late current-user result after the confirmed cache owner changes", async () => {
    let resolveResponse!: (value: { data: typeof testUser }) => void
    const response = new Promise<{ data: typeof testUser }>((resolve) => {
      resolveResponse = resolve
    })
    vi.spyOn(api, "get").mockReturnValue(response as never)
    // This real QueryClient is deliberately outside the browser registry. The
    // owner switch therefore cannot make this assertion pass by clearing it.
    const queryClient = new QueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const publishedProfileIds: string[] = []
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      const cached = queryClient.getQueryData<{ id?: unknown }>(currentUserQueryKey)
      if (typeof cached?.id === "string") publishedProfileIds.push(cached.id)
    })
    const view = renderProfileSync({ queryClient })
    const foreignOwner = "different-current-owner"

    try {
      await waitFor(() => expect(api.get).toHaveBeenCalledWith("/users/me", expect.any(Object)))
      expect(fetchQuery).toHaveBeenCalledOnce()
      act(() => setQueryCacheIdentity(foreignOwner))
      expect(getQueryCacheIdentity()).toBe(foreignOwner)

      await act(async () => {
        resolveResponse({ data: testUser })
        const results = await Promise.allSettled(fetchQuery.mock.results.map(({ value }) => value))
        expect(results).toHaveLength(1)
        expect(results[0]?.status).toBe("rejected")
      })

      expect(publishedProfileIds).not.toContain(String(testUser.id))
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
      expect(view.result.current.user).toBeNull()
      expect(useAuthStore.getState().user).toBeNull()
      expect(view.ensureSessionSigningKey).not.toHaveBeenCalled()
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    } finally {
      await act(async () => {
        resolveResponse({ data: testUser })
        await Promise.allSettled(fetchQuery.mock.results.map(({ value }) => value))
        view.unmount()
      })
      unsubscribe()
      queryClient.clear()
      setQueryCacheIdentity(null)
    }
  })

  it("clears the shared profile cache before a sibling non-persisting logout commits", async () => {
    let resolveResponse!: (value: { data: typeof testUser }) => void
    const response = new Promise<{ data: typeof testUser }>((resolve) => {
      resolveResponse = resolve
    })
    vi.spyOn(api, "get").mockReturnValue(response as never)
    const queryClient = createQueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })

    try {
      await waitFor(() => expect(api.get).toHaveBeenCalledWith("/users/me", expect.any(Object)))
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "encrypted-profile-envelope")
      localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
      const removeItem = vi.spyOn(Storage.prototype, "removeItem")
      const warning = vi.spyOn(logger, "logWarning")
      const privateQueryKey = ["events", "retired-bootstrap"] as const
      queryClient.setQueryData(privateQueryKey, ["retired request event"])

      await withExpectedConsole("warn", "profile_cache.cleared", async () => {
        await act(async () => {
          view.result.current.handleUnauthorized({ broadcast: false, persist: true })
          // The authoritative local 401 clears shared storage synchronously,
          // before a sibling's remote persist:false transition can commit.
          expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
          view.result.current.handleUnauthorized({ broadcast: false, persist: false })
          await Promise.resolve()
        })
      })

      const profileKeyRemovals = removeItem.mock.calls.filter(
        ([key]) => key === PROFILE_CACHE_STORAGE_KEY
      )
      expect(profileKeyRemovals).toHaveLength(1)
      expect(warning.mock.calls.filter(([event]) => event === "profile_cache.cleared")).toEqual([
        ["profile_cache.cleared", { reason: "unauthorized" }],
      ])
      expect(view.result.current.user).toBeNull()
      expect(queryClient.getQueryData(privateQueryKey)).toBeUndefined()
      // The committed unauthorized transition publishes null, not private data.
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull()
    } finally {
      await act(async () => {
        view.unmount()
        resolveResponse({ data: testUser })
        await Promise.allSettled(fetchQuery.mock.results.map(({ value }) => value))
      })
      queryClient.clear()
    }
  })

  it.each([
    [true, true],
    [false, false],
  ] as const)("preserves the unauthorized broadcast policy for broadcast=%s", (value, expected) => {
    expect(shouldBroadcastProfileUnauthorized(value)).toBe(expected)
  })

  it("honors an explicitly disabled profile broadcast before opening a channel", () => {
    const channels: unknown[] = []
    class FakeBroadcastChannel {
      constructor() {
        channels.push(this)
      }
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)

    broadcastProfileEvent({ type: "unauthorized" }, { enabled: false })

    expect(channels).toEqual([])
  })

  it("does not run cache migration when the browser runtime is incomplete", async () => {
    const originalWindow = globalThis.window
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    localStorage.setItem("ecosystem.profile.cache.v1", "legacy-cache")
    vi.stubGlobal("window", {
      document: globalThis.document,
      location: undefined,
    })

    try {
      const view = renderProfileSync({ signingKey: null, queryClient })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(localStorage.getItem("ecosystem.profile.cache.v1")).toBe("legacy-cache")
      view.unmount()
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("passes the current-user query key when clearing a profile", async () => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    const fetchQuery = vi
      .spyOn(queryClient, "fetchQuery")
      .mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(view.result.current.loading).toBe(true))
    await waitFor(() => expect(fetchQuery).toHaveBeenCalled())
    expect(channels).toHaveLength(1)

    const cancelQueries = vi.spyOn(queryClient, "cancelQueries")
    cancelQueries.mockClear()
    await act(async () => {
      view.result.current.handleUnauthorized({
        broadcast: false,
        persist: false,
      })
      await Promise.resolve()
    })

    const bootstrapRequestKey = fetchQuery.mock.calls
      .map(([options]) => options.queryKey)
      .find((key) => key[0] === "auth" && key[1] === "bootstrap")
    expect(bootstrapRequestKey).toBeDefined()

    const canceledQueryKeys = cancelQueries.mock.calls.map(([filters]) => filters?.queryKey)
    expect(cancelQueries).toHaveBeenCalledTimes(2)
    expect(canceledQueryKeys).toContainEqual(currentUserQueryKey)
    expect(canceledQueryKeys).toContainEqual(bootstrapRequestKey?.slice(0, 4))
    expect(channels).toHaveLength(1)
    expect(channels[0]?.posts).toEqual([])
    view.unmount()
  })

  it("does not broadcast a pending-MFA update when broadcasting is disabled", async () => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))

    await act(async () => {
      view.result.current.updatePendingMfa({ ticket: "no-broadcast", methods: [] } as never, {
        broadcast: false,
      })
      await Promise.resolve()
    })

    expect(channels).toHaveLength(1)
    expect(channels[0]?.posts).toEqual([])
    view.unmount()
  })

  it("does not broadcast an explicit local unauthorized transition", async () => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))

    await act(async () => {
      view.result.current.handleUnauthorized({
        broadcast: false,
        persist: false,
      })
      await Promise.resolve()
    })

    expect(channels).toHaveLength(1)
    expect(channels[0]?.posts).toEqual([])
    view.unmount()
  })

  it("broadcasts the unauthorized event for the default local transition", async () => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))

    await act(async () => {
      view.result.current.handleUnauthorized({ persist: false })
      await Promise.resolve()
    })

    expect(channels.flatMap((channel) => channel.posts)).toEqual([{ type: "unauthorized" }])
    view.unmount()
  })

  it("flags an unconfirmed sign-out in its broadcast and purges the worker caches", async () => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))

    await act(async () => {
      view.result.current.handleUnauthorized({ unconfirmed: true })
      await Promise.resolve()
    })

    expect(channels.flatMap((channel) => channel.posts)).toEqual([
      { type: "unauthorized", unconfirmed: true },
    ])
    expect(view.updateSessionSigningKey).toHaveBeenCalledExactlyOnceWith(null)
    view.unmount()
  })

  it.each([
    [{ signedOut: true }, { type: "unauthorized", signedOut: true }],
    [
      { signedOut: true, unconfirmed: true },
      { type: "unauthorized", unconfirmed: true, signedOut: true },
    ],
  ] as const)("tells sibling tabs that the sign-out was chosen: %o", async (options, broadcast) => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))

    await act(async () => {
      view.result.current.handleUnauthorized(options)
      await Promise.resolve()
    })

    expect(channels.flatMap((channel) => channel.posts)).toEqual([broadcast])
    view.unmount()
  })

  it("keeps the shared worker caches when this tab signs only itself out", async () => {
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })

    await act(async () => {
      view.result.current.handleUnauthorized({
        broadcast: false,
        persist: false,
        purgeWorkerCache: false,
      })
      await Promise.resolve()
    })

    expect(view.updateSessionSigningKey).toHaveBeenCalledExactlyOnceWith(null, {
      purgeWorkerCache: false,
    })
    expect(view.result.current.user).toBeNull()
    view.unmount()
  })

  it("subscribes and unsubscribes the profile channel with the message event", async () => {
    const addEventListener = vi.fn()
    const removeEventListener = vi.fn()
    class FakeBroadcastChannel {
      constructor() {}
      addEventListener = addEventListener
      removeEventListener = removeEventListener
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(addEventListener).toHaveBeenCalled())
    const listener = addEventListener.mock.calls[0]?.[1]
    expect(addEventListener).toHaveBeenCalledWith("message", expect.any(Function))

    view.unmount()
    expect(removeEventListener).toHaveBeenCalledWith("message", listener)
  })

  it("reacts to a cache-version storage event as well as a cache payload event", async () => {
    const firstPayload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: {
        id: "version-event-first",
        full_name: "First version snapshot",
        group_id: null,
        avatar_url: null,
        is_active: true,
      } as unknown as CachedUserSnapshot,
    }
    const secondPayload: CacheSignaturePayload = {
      ...firstPayload,
      data: {
        ...(firstPayload.data as CachedUserSnapshot),
        id: "version-event-second",
        full_name: "Second version snapshot",
      },
    }
    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({
        ...firstPayload,
        signature: signSync(firstPayload, mockSigningKey),
      })
    )
    markCurrentCacheVersion()
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    await waitFor(() => expect(view.result.current.user?.id).toBe("version-event-first"))

    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({
        ...secondPayload,
        signature: signSync(secondPayload, mockSigningKey),
      })
    )
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_VERSION_KEY,
          newValue: String(PROFILE_CACHE_SCHEMA_VERSION),
          storageArea: localStorage,
        })
      )
      await Promise.resolve()
    })

    await waitFor(() => expect(view.result.current.user?.id).toBe("version-event-second"))
    view.unmount()
  })
})

// ===========================================================================
// fetchCurrentUser — exported async fn (lines 486-516)
// ===========================================================================

describe("fetchCurrentUser branches", () => {
  it("happy path — returns response.data with no cached envelope", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const result = await fetchCurrentUser()

    expect(result).toEqual(testUser)
    // No envelope present => no X-Profile-Cache-Envelope header sent.
    expect(getSpy.mock.calls[0]?.[1]?.headers).toBeUndefined()
  })

  it("ASCII envelope — sends X-Profile-Cache-Envelope header", async () => {
    const envelope = JSON.stringify({ id: testUser.id })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    await fetchCurrentUser()

    expect(getSpy).toHaveBeenCalledWith(
      "/users/me",
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Profile-Cache-Envelope": envelope,
        }),
      })
    )
  })

  it("non-ASCII envelope — clears the cache and sends no header", async () => {
    // The non-ASCII branch (charCode > 0x7f) clears the cache before the
    // request and never attaches the header.
    const nonAscii = '{"name":"Ð�Ð»Ð¸Ñ�Ð°"}Ā'
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, nonAscii)
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    await fetchCurrentUser()

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(getSpy.mock.calls[0]?.[1]?.headers).toBeUndefined()
  })

  it("500 with cached envelope — drops envelope and retries without header", async () => {
    const envelope = JSON.stringify({ id: testUser.id })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    const getSpy = vi
      .spyOn(api, "get")
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 500 },
      })
      .mockResolvedValueOnce({ data: testUser } as any)

    const result = await fetchCurrentUser()

    expect(result).toEqual(testUser)
    expect(getSpy).toHaveBeenCalledTimes(2)
    // Retry omits the cache header.
    expect(getSpy.mock.calls[1]?.[1]?.headers).toBeUndefined()
    // Envelope was cleared before retry.
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
  })

  it("401 — retries once without the cache header and rethrows a failed retry", async () => {
    const envelope = JSON.stringify({ id: testUser.id })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    const axiosErr = { isAxiosError: true, response: { status: 401 } }
    const getSpy = vi.spyOn(api, "get").mockRejectedValue(axiosErr)

    await expect(fetchCurrentUser()).rejects.toBe(axiosErr)
    // The retry branch is gated on `error.response`; a 401 has a response so
    // it WOULD retry — verify it retries once then re-throws the 2nd failure.
    expect(getSpy).toHaveBeenCalledTimes(2)
  })

  it("aborted signal — does NOT retry even with a cached envelope", async () => {
    const envelope = JSON.stringify({ id: testUser.id })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    const controller = new AbortController()
    controller.abort()
    const axiosErr = { isAxiosError: true, response: { status: 500 } }
    const getSpy = vi.spyOn(api, "get").mockRejectedValue(axiosErr)

    await expect(fetchCurrentUser({ signal: controller.signal })).rejects.toBe(axiosErr)
    // signal.aborted short-circuits the retry branch → single call.
    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it("non-axios error — re-throws without retry", async () => {
    const envelope = JSON.stringify({ id: testUser.id })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    const plainErr = new Error("network down")
    const getSpy = vi.spyOn(api, "get").mockRejectedValue(plainErr)

    await expect(fetchCurrentUser()).rejects.toBe(plainErr)
    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it("continues without a cache header when localStorage access throws", async () => {
    const storageSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key) => {
      if (key === PROFILE_CACHE_STORAGE_KEY) throw new Error("private mode")
      return null
    })
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    await expect(fetchCurrentUser()).resolves.toEqual(testUser)
    expect(getSpy.mock.calls[0]?.[1]?.headers).toBeUndefined()
    storageSpy.mockRestore()
  })
})

// ===========================================================================
// Hook synchronous bootstrap (useState initFn, lines 647-701)
// ===========================================================================

describe("useProfileSync — synchronous bootstrap (useState initFn)", () => {
  // The synchronous bootstrap now parses the versioned envelope. Encrypted
  // payloads intentionally start with a minimal placeholder until async
  // AES-GCM decryption completes; legacy object payloads render optimistically.

  it("starts with a placeholder for an encrypted-string envelope + signing key", async () => {
    const encrypted = await encryptData(
      {
        id: testUser.id,
        full_name: "Cached Alice",
        group_id: null,
        avatar_url: null,
        is_active: true,
      } as unknown as CachedUserSnapshot,
      mockSigningKey
    )
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: encrypted!,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    // Encrypted v4 data cannot be decrypted synchronously.
    expect(result.current.user?.id).toBe("-1")
    // Eventually the async auto-fetch resolves the real user.
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("settles loading after an async encrypted-cache restore while the request is pending", async () => {
    const encrypted = await encryptData(
      {
        id: "async-cache-user",
        full_name: "Async Cache User",
        group_id: null,
        avatar_url: null,
        is_active: true,
      } as unknown as CachedUserSnapshot,
      mockSigningKey
    )
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: encrypted!,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    const pendingQuery = new Promise<never>(() => undefined)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(pendingQuery as never)
    const view = renderProfileSync({ signingKey: mockSigningKey, queryClient })

    await waitFor(() => expect(view.result.current.user?.id).toBe("async-cache-user"))
    expect(view.result.current.loading).toBe(false)
    view.unmount()
  })

  it("starts with an optimistic user for a legacy v3 object envelope", async () => {
    const snapshot = {
      id: testUser.id,
      full_name: "Legacy Bob",
      group_id: null,
      avatar_url: null,
      is_active: true,
    } as unknown as CachedUserSnapshot
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot, // object, not encrypted string
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(result.current.user).toMatchObject({
      id: testUser.id,
      full_name: "Legacy Bob",
    })
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("normalizes missing optional legacy snapshot fields", async () => {
    const snapshot = {
      id: "cached-defaults",
      full_name: null,
      group_id: undefined,
      avatar_url: undefined,
      preferences: undefined,
      is_active: true,
    } as unknown as CachedUserSnapshot
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(result.current.user).toMatchObject({
      id: "cached-defaults",
      full_name: null,
      group_id: null,
      avatar_url: null,
      preferences: null,
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("starts with null user when no signing key is present (initFn early return)", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { id: testUser.id } as unknown as CachedUserSnapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    // No signing key → initFn returns null at the `if (!signingKey) return null`
    // guard before even reading the envelope.
    const { result } = renderProfileSync({ signingKey: null })

    expect(result.current.user).toBeNull()
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("does not clear a valid cache when async initialization has no signing key", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { id: "no-key-cache-user" } as unknown as CachedUserSnapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    const pendingQuery = new Promise<never>(() => undefined)
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(pendingQuery as never)
    const view = renderProfileSync({ signingKey: null, queryClient })

    await act(async () => {
      await Promise.resolve()
    })
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull()
    view.unmount()
  })

  it("reruns cache bootstrap when the session signing-key ref changes", async () => {
    const firstKey = mockSigningKey
    const secondKey = `${mockSigningKey.slice(0, -1)}e`
    const makeEnvelope = (id: string, key: string) => {
      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data: {
          id,
          full_name: id,
          group_id: null,
          avatar_url: null,
          is_active: true,
        } as unknown as CachedUserSnapshot,
      }
      return JSON.stringify({ ...payload, signature: signSync(payload, key) })
    }

    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, makeEnvelope("first-key-user", firstKey))
    markCurrentCacheVersion()

    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as never
    )
    const firstSigningKeyRef = { current: firstKey } as MutableRefObject<string | null>
    const secondSigningKeyRef = { current: secondKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const view = renderHook(
      ({ signingKeyRef }: { signingKeyRef: MutableRefObject<string | null> }) =>
        useProfileSync(
          vi.fn(),
          signingKeyRef,
          promiseRef,
          vi.fn(async () => signingKeyRef.current)
        ),
      { initialProps: { signingKeyRef: firstSigningKeyRef }, wrapper }
    )

    await waitFor(() => expect(view.result.current.user?.id).toBe("first-key-user"))
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, makeEnvelope("second-key-user", secondKey))
    markCurrentCacheVersion()
    view.rerender({ signingKeyRef: secondSigningKeyRef })
    await waitFor(() => expect(view.result.current.user?.id).toBe("second-key-user"))
    view.unmount()
  })

  it("starts with null user for a version-mismatched envelope", async () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION - 1, // stale version
      expiresAt: Date.now() + 60_000,
      data: { id: testUser.id } as unknown as CachedUserSnapshot,
    }
    const signature = signSync(payload as CacheSignaturePayload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(result.current.user).toBeNull()
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("starts with null user for an expired envelope", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() - 1, // expired
      data: { id: testUser.id } as unknown as CachedUserSnapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()

    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(result.current.user).toBeNull()
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("clears a versioned envelope with invalid payload fields", async () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: {},
    } as CacheSignaturePayload
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))
    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
  })

  it("keeps the synchronous snapshot when async cache verification has no Web Crypto", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: {
        id: "cached-without-crypto",
        full_name: "Cached Without Crypto",
      } as unknown as CachedUserSnapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const subtleSpy = vi
      .spyOn(window.crypto, "subtle", "get")
      .mockReturnValue(undefined as unknown as SubtleCrypto)

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.user?.id).toBe("cached-without-crypto"))
    } finally {
      subtleSpy.mockRestore()
    }
  })

  it("clears a versioned envelope when encrypted data is malformed", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "malformed-encrypted-payload",
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("clears an encrypted cache when its salt or IV is empty", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: `::${btoa("ciphertext")}`,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("clears an encrypted cache when Web Crypto disappears before decryption", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:YmFk",
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")
    const originalSubtle = window.crypto.subtle
    let reads = 0
    const subtleSpy = vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      reads += 1
      return (reads === 1 ? originalSubtle : undefined) as SubtleCrypto
    })

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.loading).toBe(false))
      await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
      expect(reads).toBeGreaterThanOrEqual(2)
    } finally {
      subtleSpy.mockRestore()
    }
  })

  it("clears an encrypted cache when key import becomes unavailable during decryption", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:YmFk",
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")
    const originalSubtle = window.crypto.subtle
    let reads = 0
    const subtleSpy = vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      reads += 1
      return (reads <= 2 ? originalSubtle : undefined) as SubtleCrypto
    })

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.loading).toBe(false))
      await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
      expect(reads).toBeGreaterThanOrEqual(3)
    } finally {
      subtleSpy.mockRestore()
    }
  })

  it("clears an encrypted cache when key derivation becomes unavailable during decryption", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:YmFk",
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")
    const originalSubtle = window.crypto.subtle
    let cryptoAvailable = true
    const subtleSpy = vi
      .spyOn(window.crypto, "subtle", "get")
      .mockImplementation(() => (cryptoAvailable ? originalSubtle : undefined) as SubtleCrypto)
    const nativeImportKey = originalSubtle.importKey.bind(originalSubtle)
    const importKeySpy = vi
      .spyOn(originalSubtle, "importKey")
      .mockImplementation(async (format, keyData, algorithm, extractable, keyUsages) => {
        const result = await nativeImportKey(format, keyData, algorithm, extractable, keyUsages)
        if (typeof algorithm !== "string" && algorithm.name === "PBKDF2") {
          // Keep HMAC verification available, then hide Web Crypto immediately
          // after the PBKDF2 material is imported so deriveKey sees `null`.
          cryptoAvailable = false
        }
        return result
      })

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.loading).toBe(false))
      await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
    } finally {
      importKeySpy.mockRestore()
      subtleSpy.mockRestore()
    }
  })

  it("clears a cache when async HMAC decoding throws", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { id: testUser.id } as unknown as CachedUserSnapshot,
    }
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature: "%" }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
  })

  it("handles a non-string signature in synchronous bootstrap", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { id: testUser.id } as unknown as CachedUserSnapshot,
    }
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature: null }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    await withExpectedConsole("warn", "profile_cache.signature_verification_failed", async () => {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })

      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
    })
  })

  it("handles a decryption exception as invalid cache data", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:%%%",
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    await withExpectedConsole("warn", "profile_cache.decryption_failed", async () => {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })

      await waitFor(() => expect(result.current.loading).toBe(false))
      await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY))
    })
  })

  it("migrates an older cache version and evicts legacy keys", async () => {
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, "7")
    localStorage.setItem("ecosystem.profile.cache.v1", "legacy")
    localStorage.setItem("ecosystem.profile.cache.v7", "legacy-pii")
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))
    await waitFor(() =>
      expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
        String(PROFILE_CACHE_SCHEMA_VERSION)
      )
    )
    expect(localStorage.getItem("ecosystem.profile.cache.v1")).toBeNull()
    expect(localStorage.getItem("ecosystem.profile.cache.v7")).toBeNull()
  })

  it("survives a localStorage failure while migrating cache versions", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key) => {
      if (key === PROFILE_CACHE_VERSION_KEY) throw new Error("storage blocked")
      return null
    })
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(getItemSpy).toHaveBeenCalledWith(PROFILE_CACHE_VERSION_KEY)
  })

  it("starts with null user for a tampered-signature envelope", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { id: testUser.id } as unknown as CachedUserSnapshot,
    }
    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({ ...payload, signature: "tampered" })
    )
    markCurrentCacheVersion()

    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(result.current.user).toBeNull()
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("clears a malformed JSON envelope before falling back to the API", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "not-json")
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
  })

  it("clears a JSON primitive envelope as a parse error", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "null")
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
  })

  it("continues when cache cleanup itself cannot remove localStorage", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "not-json")
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("remove blocked")
    })
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    try {
      await withExpectedConsole("warn", "Failed to remove etag cache", async () => {
        const { result } = renderProfileSync({ signingKey: mockSigningKey })

        await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
      })
      expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
    } finally {
      removeSpy.mockRestore()
    }
  })

  it("rejects envelopes with invalid metadata before signature verification", async () => {
    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: "not-a-timestamp",
        data: { id: testUser.id },
        signature: 123,
      })
    )
    markCurrentCacheVersion()
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem")

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(removeSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
  })
})

// ===========================================================================
// Auto-fetch effect (lines 957-1093)
// ===========================================================================

describe("useProfileSync — auto-fetch effect", () => {
  it("fetches /users/me and pushes the result into user state (happy path)", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it("invokes handleUnauthorized on a 401 (clears user state)", async () => {
    const updateKey = vi.fn((..._a: unknown[]) => {})
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") {
        return Promise.reject({
          isAxiosError: true,
          response: { status: 401 },
        })
      }
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({
      signingKey: mockSigningKey,
      updateSessionSigningKey: updateKey,
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    // 401 → handleUnauthorized → updateSessionSigningKey(null) + clear user.
    expect(updateKey).toHaveBeenCalledWith(null)
    expect(result.current.user).toBeNull()
  })

  const refuseProfile = (data: unknown) =>
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") {
        return Promise.reject({ isAxiosError: true, response: { status: 403, data } })
      }
      throw new Error(`Unexpected url: ${url}`)
    })
  const serverRendered = { isAuth: true, user: { role: "teacher" } } as const

  it("signs a server-rendered visit out when a 403 says the session is revoked", async () => {
    refuseProfile({ type: "https://api.university.edu/probs/session-revoked" })

    const { result, updateSessionSigningKey } = renderProfileSync({
      ssrAuthHint: serverRendered,
    })

    await waitFor(() => expect(result.current.user).toBeNull())
    expect(updateSessionSigningKey).toHaveBeenCalledWith(null)
  })

  it("keeps a server-rendered visit signed in after an ordinary 403", async () => {
    refuseProfile({ detail: "forbidden" })

    await withExpectedConsole("error", "Failed to fetch current user", async () => {
      const { result, updateSessionSigningKey } = renderProfileSync({
        ssrAuthHint: serverRendered,
      })

      await waitFor(() => expect(useAuthStore.getState().sessionUnknown).toBe(true))
      expect(result.current.user?.id).toBe("ssr-stub")
      expect(updateSessionSigningKey).not.toHaveBeenCalledWith(null)
    })
  })

  it("logs but does not clear on a non-401 server error (e.g. 500)", async () => {
    resetStrictConsoleDiagnostics()
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") {
        // Pre-seed envelope present so the 500 path inside fetchCurrentUser
        // retries once; both reject so the outer catch runs the logError path.
        return Promise.reject({
          isAxiosError: true,
          response: { status: 503 },
        })
      }
      throw new Error(`Unexpected url: ${url}`)
    })

    await withExpectedConsole("error", "Failed to fetch current user", async () => {
      const { result, updateSessionSigningKey } = renderProfileSync({
        signingKey: mockSigningKey,
      })

      await waitFor(() => expect(result.current.loading).toBe(false))
      // Non-401 → no unauthorized handling; key untouched, user stays null.
      expect(updateSessionSigningKey).not.toHaveBeenCalledWith(null)
    })
    const diagnostic = getStrictConsoleDiagnostics()
      .filter((entry) => entry.method === "error")
      .find((entry) => entry.args[0] === "Failed to fetch current user")
    expect(diagnostic?.args[1]).toEqual(
      expect.objectContaining({
        message: expect.any(String),
        status: 503,
      })
    )
  })

  it("handles an Axios failure without a response in the auto-fetch status guard", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") {
        return Promise.reject({ isAxiosError: true })
      }
      throw new Error(`Unexpected url: ${url}`)
    })

    await withExpectedConsole("error", "Failed to fetch current user", async () => {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.loading).toBe(false))
    })
  })

  it("silently ignores a canceled profile query", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.reject({ __CANCEL__: true })
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBeNull()
  })

  it("keeps the profile when the fetched object is deeply equal", async () => {
    let resolveProfile: ((value: unknown) => void) | undefined
    const pendingProfile = new Promise((resolve) => {
      resolveProfile = resolve
    })
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return pendingProfile as Promise<any>
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })
    await act(async () => {
      result.current.setUser(testUser)
    })
    // Equal content must not replace the authoritative object. A distinct
    // reference makes the no-op branch observable and protects against an
    // unconditional setUser mutation.
    resolveProfile?.({ data: { ...testUser } })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBe(testUser)
  })

  it("walks nested equal snapshots before leaving the current user intact", async () => {
    const { result, resolveFetch } = renderProfileSyncWithPendingQuery()
    const cached = { ...testUser, preferences: { dnd_enabled: false } } as any

    await act(async () => {
      result.current.setUser(cached)
    })
    resolveFetch({ ...cached, preferences: { dnd_enabled: false } })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBe(cached)
  })

  it("keeps a committed nested profile value when an older bootstrap result completes", async () => {
    const { result, queryClient, resolveFetch } = renderProfileSyncWithPendingQuery()
    const committed = {
      ...testUser,
      preferences: { feed: { density: "compact" } },
    } as any

    await act(async () => {
      result.current.setUser(committed)
    })
    resolveFetch({
      ...committed,
      preferences: { feed: { density: "comfortable" } },
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toEqual(committed)
    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(committed)
  })

  it("keeps committed keys when an older bootstrap result exchanges object keys", async () => {
    const { result, queryClient, resolveFetch } = renderProfileSyncWithPendingQuery()
    const staleResult = { ...testUser, cache_marker: "server" } as Record<string, unknown>
    delete staleResult.email

    await act(async () => {
      result.current.setUser(testUser)
    })
    resolveFetch(staleResult)

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toEqual(testUser)
    expect((result.current.user as Record<string, unknown>)?.email).toBe(testUser.email)
    expect((result.current.user as Record<string, unknown>)?.cache_marker).toBeUndefined()
    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(testUser)
  })

  it("fetches the profile when the auto-fetch cache probe throws", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key) => {
      if (key === PROFILE_CACHE_STORAGE_KEY) throw new Error("private browsing")
      return null
    })
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    expect(getItemSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
  })

  it("ensureSessionSigningKey rejection does not break the fetch (warning path)", async () => {
    const ensure = vi.fn(async () => {
      throw new Error("key fetch failed")
    })
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    await withExpectedConsole("warn", "Failed to obtain session signing key", async () => {
      const { result } = renderProfileSync({
        signingKey: mockSigningKey,
        ensureSessionSigningKey: ensure,
      })

      // Even though ensureSessionSigningKey throws, the user is still set.
      await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
      expect(ensure).toHaveBeenCalled()
    })
    expect(
      getStrictConsoleDiagnostics().some(
        (entry) =>
          entry.method === "warn" &&
          entry.args[0] === "Failed to obtain session signing key" &&
          entry.args[1] &&
          typeof entry.args[1] === "object" &&
          "error" in entry.args[1]
      )
    ).toBe(true)
  })

  it("suppresses signing-key diagnostics outside development", async () => {
    vi.stubEnv("DEV", false)
    const ensure = vi.fn(async () => {
      throw new Error("key fetch failed")
    })
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({
      signingKey: mockSigningKey,
      ensureSessionSigningKey: ensure,
    })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    expect(ensure).toHaveBeenCalled()
  })

  it("absorbs rejected query cancellations during bootstrap and profile clearing", async () => {
    const queryClient = createQueryClient()
    const cancelQueries = vi
      .spyOn(queryClient, "cancelQueries")
      .mockRejectedValue(new Error("cancellation unavailable"))
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result } = renderProfileSync({
      signingKey: mockSigningKey,
      queryClient,
    })
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(cancelQueries).toHaveBeenCalled())
    expect(cancelQueries).toHaveBeenCalledWith({
      queryKey: currentUserQueryKey,
      exact: true,
    })

    await act(async () => {
      result.current.handleUnauthorized()
      await Promise.resolve()
    })

    expect(cancelQueries.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(cancelQueries).toHaveBeenCalledWith({
      queryKey: currentUserQueryKey,
    })
  })

  it("refetches a pre-populated current-user cache while no owner is confirmed", async () => {
    const queryClient = createQueryClient()
    const unownedProfile = {
      ...testUser,
      id: "unowned-cache-profile",
      full_name: "Stale",
    }
    setQueryCacheIdentity(null)
    queryClient.setQueryData(currentUserQueryKey, unownedProfile)

    const getSpy = vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(
      () => {
        const signingKeyRef = useRef<string | null>(mockSigningKey) as MutableRefObject<
          string | null
        >
        const promiseRef = useRef<Promise<string | null> | null>(null) as MutableRefObject<Promise<
          string | null
        > | null>
        return useProfileSync(
          vi.fn((..._a: unknown[]) => {}),
          signingKeyRef,
          promiseRef,
          vi.fn(async () => mockSigningKey)
        )
      },
      { wrapper }
    )

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    const userMeCalls = getSpy.mock.calls.filter(([url]) => url === "/users/me")
    expect(userMeCalls).toHaveLength(1)
    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(testUser)

    queryClient.clear()
  })
})

// ===========================================================================
// handleUnauthorized + clearProfile + setUser (lines 785-860)
// ===========================================================================

describe("useProfileSync — handleUnauthorized / clearProfile / setUser", () => {
  it("setUser populates the query cache and user state", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result, queryClient } = renderProfileSync({
      signingKey: mockSigningKey,
    })

    // Let the auto-fetch effect settle first so it cannot overwrite our
    // setUser call afterwards.
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      result.current.setUser({
        ...testUser,
        full_name: "Renamed",
        totp_enrollments: undefined,
      } as any)
    })

    expect(result.current.user?.full_name).toBe("Renamed")
    expect((queryClient.getQueryData(currentUserQueryKey) as any)?.full_name).toBe("Renamed")
  })

  it("persists an explicit setUser update when persistence is enabled", async () => {
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as never
    )
    const { result, unmount } = renderProfileSync({
      queryClient,
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.loading).toBe(true))

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    await act(async () => {
      result.current.setUser({
        ...testUser,
        full_name: "Persisted update",
      } as any)
    })

    await waitFor(() =>
      expect(setItemSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY, expect.any(String))
    )
    expect(result.current.user?.full_name).toBe("Persisted update")
    unmount()
  })

  it("swallows localStorage failures while persisting a user snapshot", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const { result } = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage quota exceeded")
    })
    await act(async () => {
      result.current.setUser({
        ...testUser,
        full_name: "Persist failure",
      } as any)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitFor(() =>
      expect(setItemSpy).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY, expect.any(String))
    )
    expect(result.current.user?.full_name).toBe("Persist failure")
  })

  it("restores Storage methods after a simulated persistence failure", () => {
    localStorage.setItem("profile-sync-storage-isolation", "available")

    expect(localStorage.getItem("profile-sync-storage-isolation")).toBe("available")
  })

  it("continues without localStorage in restricted browser mode", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const originalStorage = globalThis.localStorage
    // The stored entity tags cannot be cleared either, which only warns.
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.stubGlobal("localStorage", undefined)

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
      expect(result.current.loading).toBe(false)
    } finally {
      vi.stubGlobal("localStorage", originalStorage)
    }
  })

  it("skips cache persistence when Web Crypto encryption is unavailable", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const subtleSpy = vi
      .spyOn(window.crypto, "subtle", "get")
      .mockReturnValue(undefined as unknown as SubtleCrypto)

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    } finally {
      subtleSpy.mockRestore()
    }
  })

  it("handleUnauthorized clears the key, the user, and pending MFA", async () => {
    const updateKey = vi.fn((..._a: unknown[]) => {})
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({
      signingKey: mockSigningKey,
      updateSessionSigningKey: updateKey,
    })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    await act(async () => {
      result.current.handleUnauthorized()
    })

    expect(updateKey).toHaveBeenCalledWith(null)
    expect(result.current.user).toBeNull()
    expect(result.current.pendingMfa).toBeNull()
  })

  it("updatePendingMfa sets and then clears the pending challenge", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    const challenge = {
      ticket: "t-1",
      methods: ["totp"],
      expiresAt: Date.now() + 60_000,
    } as any

    await act(async () => {
      result.current.updatePendingMfa(challenge)
    })
    expect(result.current.pendingMfa).toEqual(challenge)

    await act(async () => {
      result.current.updatePendingMfa(null)
    })
    expect(result.current.pendingMfa).toBeNull()
  })

  it("setAuthOperation toggles the combined loading flag", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      result.current.setAuthOperation(true)
    })
    expect(result.current.loading).toBe(true)
    expect(result.current.authOperation).toBe(true)
  })
})

// ===========================================================================
// Cross-tab sync — storage event + BroadcastChannel (lines 869-951)
// ===========================================================================

describe("useProfileSync — cross-tab sync effect", () => {
  it("does not subscribe to cross-tab sync for the synthetic LHCI identity", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    const construct = vi.fn()
    class FakeBroadcastChannel {
      constructor() {
        construct()
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)

    const view = renderProfileSync({
      ensureSessionSigningKey: vi.fn(async () => mockSigningKey),
    })
    await waitFor(() => expect(view.result.current.user?.id).toBe("lhci-mock-user"))
    expect(construct).not.toHaveBeenCalled()
    view.unmount()
  })

  it("does not construct a channel when the browser lacks BroadcastChannel", async () => {
    const originalWindow = globalThis.window
    const construct = vi.fn()
    class MissingBroadcastChannel {
      constructor() {
        construct()
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", MissingBroadcastChannel)
    const windowWithoutBroadcastChannel = new Proxy(originalWindow, {
      has: (target, property) =>
        property === "BroadcastChannel" ? false : Reflect.has(target, property),
      get: (target, property) => {
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    vi.stubGlobal("window", windowWithoutBroadcastChannel)

    try {
      const queryClient = createQueryClient()
      vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
        new Promise<never>(() => undefined) as never
      )
      const view = renderProfileSync({
        queryClient,
        signingKey: mockSigningKey,
      })
      await waitFor(() => expect(view.result.current.loading).toBe(true))
      expect(construct).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("a storage event for a deleted cache clears the user state", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    // Removing the cache + firing a storage event triggers syncFromCache,
    // which finds no envelope and clears the user.
    act(() => {
      localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: null,
          storageArea: localStorage,
        })
      )
    })

    await waitFor(() => expect(result.current.user).toBeNull())
  })

  it("does not persist while processing a deleted-cache storage event", async () => {
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as never
    )
    const { result, unmount } = renderProfileSync({
      queryClient,
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.loading).toBe(true))

    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem")
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: null,
          storageArea: localStorage,
        })
      )
      await Promise.resolve()
    })

    expect(result.current.user).toBeNull()
    expect(removeItemSpy).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
    unmount()
  })

  it("ignores storage events for unrelated keys", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "some.unrelated.key",
          newValue: "x",
          storageArea: localStorage,
        })
      )
      // Keep any mutated listener path inside React's act boundary so a
      // deliberately over-broad subscription is observed as a state failure,
      // not as an asynchronous test-harness warning.
      await Promise.resolve()
      await Promise.resolve()
    })

    // Unrelated key → no syncFromCache → user unchanged.
    expect(result.current.user?.id).toBe(testUser.id)
  })

  it("a BroadcastChannel 'unauthorized' message clears the user state", async () => {
    const updateKey = vi.fn((..._a: unknown[]) => {})
    let inbound: { emit: (data: unknown) => void } | undefined
    class DeterministicBroadcastChannel {
      private listener?: (event: MessageEvent) => void
      constructor() {
        inbound = { emit: (data) => this.listener?.({ data } as MessageEvent) }
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({
      signingKey: mockSigningKey,
      updateSessionSigningKey: updateKey,
    })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    // Deliver an 'unauthorized' message from a sibling tab without looping it
    // through the same channel. The handler must stay non-broadcasting.
    await act(async () => {
      inbound?.emit({ type: "unauthorized" })
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.user).toBeNull())
    // A confirmed sibling sign-out (or an older sender) raises no doubt here.
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    // A session that expired or was refused keeps the page to return to.
    expect(useLogoutNoticeStore.getState().signedOut).toBe(false)
    expect(updateKey).toHaveBeenCalledExactlyOnceWith(null)
  })

  it.each([
    [{ type: "unauthorized", signedOut: true }, null],
    [{ type: "unauthorized", unconfirmed: true, signedOut: true }, "server-unconfirmed"],
  ] as const)(
    "sends this tab to the plain login page after a sibling's chosen sign-out: %o",
    async (message, notice) => {
      let inbound: { emit: (data: unknown) => void } | undefined
      class DeterministicBroadcastChannel {
        private listener?: (event: MessageEvent) => void
        constructor() {
          inbound = { emit: (data) => this.listener?.({ data } as MessageEvent) }
        }
        addEventListener(_type: string, listener: EventListener) {
          this.listener = listener as (event: MessageEvent) => void
        }
        removeEventListener() {}
        postMessage() {}
        close() {}
      }
      vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)
      vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as never)
      useLogoutNoticeStore.getState().clear()
      // The route layout reads the flag in the same render that drops the user.
      const flagWhenUserCleared: boolean[] = []
      const unsubscribe = useAuthStore.subscribe((state, previous) => {
        if (previous.user !== null && state.user === null) {
          flagWhenUserCleared.push(useLogoutNoticeStore.getState().signedOut)
        }
      })

      try {
        const { result } = renderProfileSync({ signingKey: mockSigningKey })
        await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

        await act(async () => {
          inbound?.emit(message)
          await Promise.resolve()
        })

        await waitFor(() => expect(result.current.user).toBeNull())
        expect(useLogoutNoticeStore.getState()).toMatchObject({ notice, signedOut: true })
        expect(flagWhenUserCleared).toEqual([true])
      } finally {
        unsubscribe()
        useLogoutNoticeStore.getState().clear()
      }
    }
  )

  it("shows the unconfirmed notice for a sibling's unconfirmed sign-out", async () => {
    let inbound: { emit: (data: unknown) => void } | undefined
    class DeterministicBroadcastChannel {
      private listener?: (event: MessageEvent) => void
      constructor() {
        inbound = { emit: (data) => this.listener?.({ data } as MessageEvent) }
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as never)
    useLogoutNoticeStore.getState().clear()

    try {
      const { result } = renderProfileSync({ signingKey: mockSigningKey })
      await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

      await act(async () => {
        inbound?.emit({ type: "unauthorized", unconfirmed: true })
        await Promise.resolve()
      })

      await waitFor(() => expect(result.current.user).toBeNull())
      expect(useLogoutNoticeStore.getState()).toMatchObject({
        notice: "server-unconfirmed",
        signedOut: false,
      })
    } finally {
      useLogoutNoticeStore.getState().clear()
    }
  })

  it("keeps its own challenge when another tab announces a sign-in challenge", async () => {
    let inbound: { emit: (data: unknown) => void } | undefined
    class DeterministicBroadcastChannel {
      private listener?: (event: MessageEvent) => void
      constructor() {
        inbound = { emit: (data) => this.listener?.({ data } as MessageEvent) }
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    // The challenge of this tab's open step-up dialog.
    const own = { ticket: "own-ticket", methods: ["totp"], reason: "step-up" } as never
    await act(async () => {
      result.current.updatePendingMfa(own, { broadcast: false })
    })
    // Someone else's sign-in in another tab, as an older version still sends it.
    await act(async () => {
      inbound?.emit({
        type: "mfa-pending",
        payload: { ticket: "broadcast-ticket", methods: ["totp"], reason: "login" },
      })
      await Promise.resolve()
    })

    expect(result.current.pendingMfa).toEqual(own)
  })

  it("a BroadcastChannel 'mfa-cleared' message clears the pending challenge", async () => {
    let inbound: { emit: (data: unknown) => void } | undefined
    class DeterministicBroadcastChannel {
      private listener?: (event: MessageEvent) => void
      constructor() {
        inbound = { emit: (data) => this.listener?.({ data } as MessageEvent) }
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    // First set a pending challenge locally.
    const payload = { ticket: "t-1", methods: ["totp"] } as any
    await act(async () => {
      result.current.updatePendingMfa(payload, { broadcast: false })
    })
    expect(result.current.pendingMfa).toEqual(payload)

    // Then a sibling tab clears it.
    await act(async () => {
      inbound?.emit({ type: "mfa-cleared" })
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.pendingMfa).toBeNull())
  })

  it("does not echo remote profile messages back to the sibling channel", async () => {
    const channels: Array<{
      posts: unknown[]
      listener?: (event: MessageEvent) => void
      emit: (data: unknown) => void
    }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      private listener?: (event: MessageEvent) => void
      constructor() {
        channels.push({
          posts: this.posts,
          get listener() {
            return undefined
          },
          emit: (data) => this.listener?.({ data } as MessageEvent),
        })
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)

    const view = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))
    await act(async () => {
      view.result.current.updatePendingMfa({ ticket: "own", methods: [] } as never, {
        broadcast: false,
      })
    })
    await act(async () => {
      channels[0]!.emit({ type: "mfa-cleared" })
      await Promise.resolve()
    })
    expect(view.result.current.pendingMfa).toBeNull()
    expect(channels[0]!.posts).toEqual([])
    view.unmount()
  })

  it("does not broadcast local pending-MFA updates when broadcast is disabled", async () => {
    const channels: Array<{ posts: unknown[] }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      constructor() {
        channels.push(this)
      }
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
    const view = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))

    const local = { ticket: "local", methods: [] } as never
    await act(async () => {
      view.result.current.updatePendingMfa(local, { broadcast: false })
      view.result.current.updatePendingMfa(null, { broadcast: false })
      await Promise.resolve()
    })
    expect(channels.flatMap((channel) => channel.posts)).toEqual([])

    await act(async () => {
      view.result.current.updatePendingMfa(local)
      view.result.current.updatePendingMfa(null)
      await Promise.resolve()
    })
    expect(channels.flatMap((channel) => channel.posts)).toEqual([{ type: "mfa-cleared" }])
    view.unmount()
  })

  it("handles a remote unauthorized event without rebroadcasting or persisting", async () => {
    const channels: Array<{
      posts: unknown[]
      listener?: (event: MessageEvent) => void
      emit: (data: unknown) => void
    }> = []
    class FakeBroadcastChannel {
      readonly posts: unknown[] = []
      private listener?: (event: MessageEvent) => void
      constructor() {
        channels.push({
          posts: this.posts,
          emit: (data) => this.listener?.({ data } as MessageEvent),
        })
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage(data: unknown) {
        this.posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
    const view = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(channels).toHaveLength(1))
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "other-tab-envelope")
    const removeItem = vi.spyOn(Storage.prototype, "removeItem")
    const setItem = vi.spyOn(Storage.prototype, "setItem")
    removeItem.mockClear()
    setItem.mockClear()

    await act(async () => {
      channels[0]!.emit({ type: "unauthorized" })
      await Promise.resolve()
    })
    expect(channels[0]!.posts).toEqual([])
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe("other-tab-envelope")
    expect(removeItem).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
    expect(setItem).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY, expect.anything())
    expect(setItem).not.toHaveBeenCalledWith(PROFILE_CACHE_VERSION_KEY, expect.anything())
    expect(view.result.current.user).toBeNull()
    view.unmount()
  })

  it("removes the storage listener and closes the channel on unmount", async () => {
    const removeListener = vi.spyOn(window, "removeEventListener")
    const close = vi.spyOn(BroadcastChannel.prototype, "close")
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
    const view = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(view.result.current.loading).toBe(true))
    view.unmount()
    expect(removeListener).toHaveBeenCalledWith("storage", expect.any(Function))
    expect(close).toHaveBeenCalled()
  })

  it("ignores storage decryption finishing after local session expiry", async () => {
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
    const view = renderProfileSync({ signingKey: mockSigningKey })
    await act(async () => {
      view.result.current.setUser(testUser)
    })
    const snapshot = { id: testUser.id, full_name: "Late A", is_active: true }
    const data = await encryptData(snapshot, mockSigningKey)
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 300000,
      data: data!,
    }
    const signature = await signPayload(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    let release!: (value: ArrayBuffer) => void
    const originalDecrypt = window.crypto.subtle.decrypt.bind(window.crypto.subtle)
    const decrypt = vi
      .spyOn(window.crypto.subtle, "decrypt")
      .mockImplementationOnce(async (...args) => {
        const plaintext = await originalDecrypt(...args)
        return new Promise<ArrayBuffer>((resolve) => {
          release = () => resolve(plaintext)
        })
      })
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: PROFILE_CACHE_STORAGE_KEY })))
    await waitFor(() => expect(decrypt).toHaveBeenCalledOnce())
    await waitFor(() => expect(release).toBeTypeOf("function"))
    act(() => view.result.current.handleUnauthorized({ broadcast: false }))
    await act(async () => {
      release(new ArrayBuffer(0))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.result.current.user).toBeNull()
  })

  it("applies a valid versioned cache snapshot from a storage event", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    const { result, unmount } = renderProfileSync({
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull())

    const snapshot = {
      id: "storage-user",
      full_name: "Storage User",
      group_id: null,
      avatar_url: null,
      is_active: true,
    } as unknown as CachedUserSnapshot
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
    markCurrentCacheVersion()
    setItemSpy.mockClear()

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: JSON.stringify({ ...payload, signature }),
          storageArea: localStorage,
        })
      )
    })

    await waitFor(() => expect(result.current.user?.id).toBe("storage-user"))
    expect(result.current.user?.full_name).toBe("Storage User")
    await act(async () => {
      await Promise.resolve()
    })
    expect(setItemSpy).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY, expect.any(String))
    unmount()
  })

  it("applies a valid cache snapshot when no authoritative user exists", async () => {
    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)

    const { result } = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(api.get).toHaveBeenCalled())

    const snapshot = {
      id: "cache-only-user",
      full_name: "Cache Only User",
      group_id: null,
      avatar_url: null,
      is_active: true,
    } as unknown as CachedUserSnapshot
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    const envelope = JSON.stringify({ ...payload, signature })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    markCurrentCacheVersion()

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: envelope,
          storageArea: localStorage,
        })
      )
    })

    await waitFor(() => expect(result.current.user?.id).toBe("cache-only-user"))
    expect(result.current.user).toMatchObject({
      id: "cache-only-user",
      full_name: "Cache Only User",
      email: "",
      role: "student",
      group_id: null,
      avatar_url: null,
      is_active: false,
      mfa_required: false,
      totp_enrollments: [],
    })
  })

  it("merges a cross-tab cache snapshot into an existing authoritative user", async () => {
    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)
    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await act(async () => {
      result.current.setUser(testUser)
    })
    await waitFor(() => expect(result.current.user?.email).toBe(testUser.email))

    const snapshot = {
      id: "cross-tab-user",
      full_name: "Updated From Another Tab",
      group_id: null,
      avatar_url: "https://cdn.example/avatar.png",
      is_active: true,
      mfa_required: true,
      mfa_default_method: "totp",
      mfa_last_verified_at: "2026-08-01T00:00:00Z",
      totp_enrollments: [{ id: "cross-tab-enrollment" }],
    } as unknown as CachedUserSnapshot
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot,
    }
    const signature = signSync(payload, mockSigningKey)
    const envelope = JSON.stringify({ ...payload, signature })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    markCurrentCacheVersion()

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: envelope,
          storageArea: localStorage,
        })
      )
    })

    await waitFor(() => expect(result.current.user?.id).toBe("cross-tab-user"))
    expect(result.current.user).toMatchObject({
      email: testUser.email,
      role: testUser.role,
      full_name: "Updated From Another Tab",
      avatar_url: "https://cdn.example/avatar.png",
      mfa_required: true,
      mfa_default_method: "totp",
      mfa_last_verified_at: "2026-08-01T00:00:00Z",
      totp_enrollments: [{ id: "cross-tab-enrollment" }],
    })
  })

  it("clears a storage snapshot when no session signing key is available", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ stale: true }))

    await expect(readCachedUserAsync(null)).resolves.toBeUndefined()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
  })

  it("keeps shared profile cache and session state when a storage event fires without a signing key while signed in", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") {
        return Promise.resolve({ status: 200, data: testUser }) as never
      }
      throw new Error(`Unexpected url: ${url}`)
    })
    const queryClient = createQueryClient()
    const view = renderProfileSync({
      queryClient,
      signingKey: null,
      ensureSessionSigningKey: vi.fn(async () => null),
    })
    const drainContinuations = () =>
      new Promise<void>((resolve) => {
        const channel = new MessageChannel()
        channel.port1.onmessage = () => {
          channel.port1.close()
          channel.port2.close()
          resolve()
        }
        channel.port2.postMessage("profile-cache-storage-event-settled")
      })

    try {
      await waitFor(() => expect(view.result.current.user?.id).toBe(testUser.id))
      await waitFor(() => expect(view.result.current.loading).toBe(false))

      const encrypted = await encryptData(
        {
          id: testUser.id,
          full_name: "Cross-tab signed profile",
          group_id: null,
          avatar_url: null,
          is_active: true,
        },
        mockSigningKey
      )
      if (encrypted === null) throw new Error("Could not create the cache event fixture")
      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data: encrypted,
      }
      const signature = await signPayload(payload, mockSigningKey)
      const validEnvelope = JSON.stringify({ ...payload, signature })
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, validEnvelope)
      markCurrentCacheVersion()
      expect(useAuthStore.getState().sessionUnknown).toBe(false)

      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
            newValue: validEnvelope,
            storageArea: localStorage,
          })
        )
        await drainContinuations()
      })

      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(validEnvelope)
      expect(useAuthStore.getState().sessionUnknown).toBe(false)
      expect(view.result.current.user?.id).toBe(testUser.id)
    } finally {
      view.unmount()
      queryClient.clear()
    }
  })

  it.each([
    "profile action sequence",
    "session key",
    "session epoch",
    "stored generation",
  ] as const)(
    "does not clear a current profile when a storage read loses its %s while storage is unavailable",
    async (transition) => {
      acceptBrowserSessionGeneration()
      if (transition === "stored generation") {
        localStorage.setItem(
          SESSION_GENERATION_STORAGE_KEY,
          JSON.stringify({ nonce: "generation-before-cache-event", hash: null })
        )
        acceptBrowserSessionGeneration()
      }
      vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
      const view = renderProfileSync()
      const currentUser = { ...testUser, id: "current-profile-before-cache-event" }
      await act(async () => {
        view.result.current.setUser(currentUser)
      })
      await waitFor(() => expect(view.result.current.user).toEqual(currentUser))
      await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull())

      const encrypted = await encryptData(
        {
          id: "stale-peer-cache-profile",
          full_name: "Stale peer cache",
          group_id: null,
          avatar_url: null,
          is_active: true,
        },
        mockSigningKey
      )
      if (encrypted === null) throw new Error("Could not create the cache event fixture")
      const payload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 300_000,
        data: encrypted,
      }
      const signature = await signPayload(payload, mockSigningKey)
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
      markCurrentCacheVersion()

      const subtle = window.crypto.subtle
      const verify = subtle.verify.bind(subtle)
      let finishVerification: (() => void) | undefined
      let signalVerificationStarted!: () => void
      const verificationStarted = new Promise<void>((resolve) => {
        signalVerificationStarted = resolve
      })
      vi.spyOn(subtle, "verify").mockImplementationOnce(async (...args) => {
        const valid = await verify(...args)
        signalVerificationStarted()
        await new Promise<void>((resolve) => {
          finishVerification = resolve
        })
        return valid
      })

      const originalStorage = globalThis.localStorage
      try {
        act(() => {
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: PROFILE_CACHE_STORAGE_KEY,
              newValue: null,
              storageArea: localStorage,
            })
          )
        })
        await verificationStarted

        let expectedUser = currentUser
        if (transition === "profile action sequence") {
          expectedUser = {
            ...currentUser,
            id: "replacement-profile-after-cache-event",
            full_name: "Replacement profile",
          }
          await act(async () => {
            view.result.current.setUser(expectedUser)
          })
          await waitFor(() => expect(view.result.current.user).toEqual(expectedUser))
        } else if (transition === "session key") {
          act(() => view.updateSessionSigningKey("replacement-session-key"))
        } else if (transition === "session epoch") {
          invalidateSessionEpoch()
        } else if (transition === "stored generation") {
          localStorage.setItem(
            SESSION_GENERATION_STORAGE_KEY,
            JSON.stringify({ nonce: "generation-after-cache-event", hash: null })
          )
        }

        vi.stubGlobal("localStorage", undefined)
        await act(async () => {
          finishVerification?.()
          await Promise.resolve()
          await Promise.resolve()
        })
        await waitFor(() => expect(view.result.current.user).toEqual(expectedUser))
      } finally {
        await act(async () => {
          finishVerification?.()
          await Promise.resolve()
          await Promise.resolve()
        })
        vi.stubGlobal("localStorage", originalStorage)
        view.unmount()
        if (transition === "stored generation") {
          localStorage.removeItem(SESSION_GENERATION_STORAGE_KEY)
        }
        acceptBrowserSessionGeneration()
      }
    }
  )
  it.each([
    "queued action sequence",
    "committed revision",
    "read failure during queued action",
  ] as const)("preserves the live profile when a cache sync races a %s", async (race) => {
    acceptBrowserSessionGeneration()
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
    const queryClient = createQueryClient()
    const signingKeyRef = { current: mockSigningKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const currentUser = { ...testUser, id: "suspended-current-profile" }
    const nextProfile = { ...currentUser, full_name: "Pending same-owner update" }
    let blockPendingProfile = false
    let suspendedRenderAttempts = 0
    let resumeTransition!: () => void
    const suspendedTransition = new Promise<void>((resolve) => {
      resumeTransition = resolve
    })
    const updateSessionSigningKey = (key: string | null) => {
      signingKeyRef.current = key
    }
    const ensureSessionSigningKey = async () => signingKeyRef.current
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Waiting for same-owner profile update</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const view = renderHook(
      () => {
        const profile = useProfileSync(
          updateSessionSigningKey,
          signingKeyRef,
          promiseRef,
          ensureSessionSigningKey
        )
        if (blockPendingProfile && profile.user?.full_name === nextProfile.full_name) {
          suspendedRenderAttempts += 1
          throw suspendedTransition
        }
        return profile
      },
      { wrapper }
    )
    const originalStorage = globalThis.localStorage
    let finishVerification: (() => void) | undefined

    try {
      await act(async () => view.result.current.setUser(currentUser))
      await waitFor(() => expect(view.result.current.user).toEqual(currentUser))
      await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull())

      if (race === "read failure during queued action") {
        const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
        const originalGetItem = Storage.prototype.getItem.bind(localStorage)
        const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key) => {
          if (key === PROFILE_CACHE_STORAGE_KEY) {
            throw new DOMException("Storage is unavailable", "SecurityError")
          }
          return originalGetItem(key)
        })
        act(() => {
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: PROFILE_CACHE_STORAGE_KEY,
              newValue: null,
              storageArea: localStorage,
            })
          )
          blockPendingProfile = true
          startTransition(() => view.result.current.setUser(nextProfile))
        })
        expect(suspendedRenderAttempts).toBeGreaterThan(0)
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(storageRead).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
        expect(warningSpy).toHaveBeenCalledWith("profile_cache.storage_unavailable")
        expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.cleared", expect.anything())
        expect(view.result.current.user).toEqual(currentUser)
        return
      }

      const encrypted = await encryptData(
        {
          id: "stale-peer-cache-profile",
          full_name: "Stale peer cache",
          group_id: null,
          avatar_url: null,
          is_active: true,
        },
        mockSigningKey
      )
      if (encrypted === null) throw new Error("Could not create the cache event fixture")
      const payload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 300_000,
        data: encrypted,
      }
      const signature = await signPayload(payload, mockSigningKey)
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
      markCurrentCacheVersion()

      const subtle = window.crypto.subtle
      const verify = subtle.verify.bind(subtle)
      let signalVerificationStarted!: () => void
      const verificationStarted = new Promise<void>((resolve) => {
        signalVerificationStarted = resolve
      })
      vi.spyOn(subtle, "verify").mockImplementationOnce(async (...args) => {
        const valid = await verify(...args)
        signalVerificationStarted()
        await new Promise<void>((resolve) => {
          finishVerification = resolve
        })
        return valid
      })
      let signalDecryptionCompleted!: () => void
      const decryptionCompleted = new Promise<void>((resolve) => {
        signalDecryptionCompleted = resolve
      })
      const decrypt = subtle.decrypt.bind(subtle)
      vi.spyOn(subtle, "decrypt").mockImplementationOnce(async (...args) => {
        const plaintext = await decrypt(...args)
        signalDecryptionCompleted()
        return plaintext
      })

      const dispatchCacheDeletion = () => {
        act(() => {
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: PROFILE_CACHE_STORAGE_KEY,
              newValue: null,
              storageArea: localStorage,
            })
          )
        })
      }
      if (race === "committed revision") {
        blockPendingProfile = true
        act(() => startTransition(() => view.result.current.setUser(nextProfile)))
        expect(suspendedRenderAttempts).toBeGreaterThan(0)
        expect(view.result.current.user).toEqual(currentUser)
        dispatchCacheDeletion()
        await verificationStarted
        await act(async () => {
          blockPendingProfile = false
          resumeTransition()
          await suspendedTransition
        })
        await waitFor(() => expect(view.result.current.user).toEqual(nextProfile))
      } else {
        dispatchCacheDeletion()
        await verificationStarted
        blockPendingProfile = true
        act(() => startTransition(() => view.result.current.setUser(nextProfile)))
        expect(suspendedRenderAttempts).toBeGreaterThan(0)
        expect(view.result.current.user).toEqual(currentUser)
      }

      if (race !== "queued action sequence") {
        vi.stubGlobal("localStorage", undefined)
      }
      await act(async () => {
        finishVerification?.()
        if (race === "queued action sequence") {
          await decryptionCompleted
          await new Promise<void>((resolve) => {
            const channel = new MessageChannel()
            channel.port1.onmessage = () => {
              channel.port1.close()
              channel.port2.close()
              resolve()
            }
            channel.port2.postMessage("cache-read-continuations-settled")
          })
        } else {
          await Promise.resolve()
          await Promise.resolve()
        }
      })
      const expectedUser = race === "committed revision" ? nextProfile : currentUser
      await waitFor(() => expect(view.result.current.user).toEqual(expectedUser))
    } finally {
      await act(async () => {
        finishVerification?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      vi.stubGlobal("localStorage", originalStorage)
      await act(async () => {
        blockPendingProfile = false
        view.unmount()
        resumeTransition()
        await suspendedTransition
      })
      queryClient.clear()
      acceptBrowserSessionGeneration()
    }
  })

  it("short-circuits cache deletion when localStorage is unavailable", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const { result } = renderProfileSync({
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    const originalStorage = globalThis.localStorage
    vi.stubGlobal("localStorage", undefined)
    try {
      await expect(readCachedUserAsync(null)).resolves.toBeUndefined()
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
            newValue: null,
          })
        )
      })
      await waitFor(() => expect(result.current.user).toBeNull())
    } finally {
      vi.stubGlobal("localStorage", originalStorage)
    }
  })

  it("skips outbound broadcast when BroadcastChannel is absent", async () => {
    const originalWindow = globalThis.window
    const channellessWindow = new Proxy(originalWindow, {
      has(target, property) {
        if (property === "BroadcastChannel") return false
        return Reflect.has(target, property)
      },
    })
    vi.stubGlobal("window", channellessWindow)
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)
    const { result, unmount } = renderProfileSync({
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      result.current.updatePendingMfa({
        ticket: "no-channel",
        methods: [],
      } as any)
    })
    expect(result.current.pendingMfa).toMatchObject({ ticket: "no-channel" })
    unmount()
    vi.stubGlobal("window", originalWindow)
  })

  it("swallows BroadcastChannel construction failures", async () => {
    resetStrictConsoleDiagnostics()
    class ThrowingBroadcastChannel {
      constructor() {
        throw new Error("BroadcastChannel unavailable")
      }
    }
    vi.stubGlobal("BroadcastChannel", ThrowingBroadcastChannel)
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    await withExpectedConsole(
      "warn",
      "Failed to subscribe to profile broadcast channel",
      async () => {
        await withExpectedConsole("warn", "Failed to broadcast profile event", async () => {
          const { result, unmount } = renderProfileSync({
            signingKey: mockSigningKey,
          })
          await waitFor(() => expect(result.current.loading).toBe(false))
          await act(async () => {
            result.current.updatePendingMfa({
              ticket: "channel-error",
              methods: [],
            } as any)
          })
          expect(result.current.pendingMfa).toMatchObject({
            ticket: "channel-error",
          })
          // Only the end of a challenge is announced to other tabs.
          await act(async () => {
            result.current.updatePendingMfa(null)
          })
          expect(result.current.pendingMfa).toBeNull()
          unmount()
        })
      }
    )
    const diagnostics = getStrictConsoleDiagnostics().filter((entry) => entry.method === "warn")
    expect(
      diagnostics.find(
        (entry) => entry.args[0] === "Failed to subscribe to profile broadcast channel"
      )?.args[1]
    ).toEqual(expect.objectContaining({ error: expect.any(Error) }))
    expect(
      diagnostics.find((entry) => entry.args[0] === "Failed to broadcast profile event")?.args[1]
    ).toEqual(expect.objectContaining({ error: expect.any(Error) }))
    vi.unstubAllGlobals()
  })

  it("swallows BroadcastChannel failures without development logging in production", async () => {
    vi.stubEnv("DEV", false)
    class ThrowingBroadcastChannel {
      constructor() {
        throw new Error("BroadcastChannel unavailable")
      }
    }
    vi.stubGlobal("BroadcastChannel", ThrowingBroadcastChannel)
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as any)

    const { result, unmount } = renderProfileSync({
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      result.current.updatePendingMfa({
        ticket: "channel-error",
        methods: [],
      } as any)
    })

    expect(result.current.pendingMfa).toMatchObject({
      ticket: "channel-error",
    })
    // Only the end of a challenge is announced to other tabs.
    await act(async () => {
      result.current.updatePendingMfa(null)
    })
    expect(result.current.pendingMfa).toBeNull()
    unmount()
  })

  it("ignores malformed BroadcastChannel messages", async () => {
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as any)
      throw new Error(`Unexpected url: ${url}`)
    })

    const { result } = renderProfileSync({ signingKey: mockSigningKey })

    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    await act(async () => {
      const channel = new BroadcastChannel("ecosystem.profile.sync")
      channel.postMessage(null)
      channel.postMessage({ noType: true })
      channel.postMessage({ type: "ignored" })
      channel.close()
      await new Promise((r) => setTimeout(r, 0))
    })

    // Malformed messages are ignored → user untouched.
    expect(result.current.user?.id).toBe(testUser.id)
  })

  it("does not clear a pending challenge for an unknown broadcast type", async () => {
    vi.spyOn(api, "get").mockReturnValue(new Promise<never>(() => undefined) as never)
    const { result, unmount } = renderProfileSync({
      signingKey: mockSigningKey,
    })
    await waitFor(() => expect(result.current.loading).toBe(true))
    const pending = { ticket: "keep-me", methods: ["totp"] } as any
    await act(async () => {
      result.current.updatePendingMfa(pending, { broadcast: false })
      await Promise.resolve()
    })

    await act(async () => {
      const channel = new BroadcastChannel("ecosystem.profile.sync")
      channel.postMessage({ type: "unknown" })
      channel.close()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(result.current.pendingMfa).toEqual(pending)
    unmount()
  })
})

// ===========================================================================
// signPayload — round-trips against an externally-built signature
// (locks the encrypt+sign+persist invariant the hook relies on)
// ===========================================================================

describe("useProfileSync — invalid cross-tab cache data", () => {
  it("clears truthy primitive cache data received from another tab", async () => {
    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)
    const view = renderProfileSync()
    await waitFor(() => expect(api.get).toHaveBeenCalled())

    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: 42 as unknown as CachedUserSnapshot,
    }
    const serialized = JSON.stringify({
      ...payload,
      signature: signSync(payload, mockSigningKey),
    })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, serialized)
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: serialized,
        })
      )
    })

    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    view.unmount()
  })
})

describe("useProfileSync — dependency freshness contracts", () => {
  it("uses the latest query client and session-key callback after rerender", async () => {
    let activeQueryClient = createQueryClient()
    const firstQueryClient = activeQueryClient
    const secondQueryClient = createQueryClient()
    const pendingFirst = new Promise<never>(() => undefined)
    const pendingSecond = new Promise<never>(() => undefined)
    vi.spyOn(firstQueryClient, "fetchQuery").mockReturnValue(pendingFirst as never)
    vi.spyOn(secondQueryClient, "fetchQuery").mockReturnValue(pendingSecond as never)
    const firstCancelQueries = vi.spyOn(firstQueryClient, "cancelQueries")
    const secondCancelQueries = vi.spyOn(secondQueryClient, "cancelQueries")

    const firstUpdate = vi.fn()
    const secondUpdate = vi.fn()
    const signingKeyRef = { current: mockSigningKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const ensure = vi.fn(async () => mockSigningKey)
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={activeQueryClient}>{children}</QueryClientProvider>
    )
    const view = renderHook(
      ({ update }: { update: (key: string | null) => void }) =>
        useProfileSync(update, signingKeyRef, promiseRef, ensure),
      { initialProps: { update: firstUpdate }, wrapper }
    )

    await waitFor(() => expect(firstQueryClient.fetchQuery).toHaveBeenCalled())
    firstCancelQueries.mockClear()
    secondCancelQueries.mockClear()
    activeQueryClient = secondQueryClient
    view.rerender({ update: secondUpdate })
    await act(async () => {
      view.result.current.setUser({
        ...testUser,
        full_name: "Latest client",
      } as any)
      await Promise.resolve()
    })
    expect(secondQueryClient.getQueryData(currentUserQueryKey)).toMatchObject({
      full_name: "Latest client",
    })
    expect(firstQueryClient.getQueryData(currentUserQueryKey)).toBeUndefined()

    await act(async () => {
      view.result.current.handleUnauthorized({
        broadcast: false,
        persist: false,
      })
    })
    expect(secondCancelQueries).toHaveBeenCalledWith({
      queryKey: currentUserQueryKey,
    })
    expect(firstCancelQueries).not.toHaveBeenCalled()
    expect(secondUpdate).toHaveBeenCalledWith(null)
    expect(firstUpdate).not.toHaveBeenCalledWith(null)
    view.unmount()
  })

  it("resubscribes cross-tab handlers when the session callback changes", async () => {
    const channels: Array<{
      listener?: (event: MessageEvent) => void
      emit: (data: unknown) => void
    }> = []
    class FakeBroadcastChannel {
      private listener?: (event: MessageEvent) => void
      constructor() {
        channels.push({
          emit: (data) => this.listener?.({ data } as MessageEvent),
        })
      }
      addEventListener(_type: string, listener: EventListener) {
        this.listener = listener as (event: MessageEvent) => void
      }
      removeEventListener() {}
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    const firstUpdate = vi.fn()
    const secondUpdate = vi.fn()
    const signingKeyRef = { current: mockSigningKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as never
    )
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const view = renderHook(
      ({ update }: { update: (key: string | null) => void }) =>
        useProfileSync(update, signingKeyRef, promiseRef, async () => mockSigningKey),
      { initialProps: { update: firstUpdate }, wrapper }
    )
    await waitFor(() => expect(channels.length).toBeGreaterThanOrEqual(1))
    view.rerender({ update: secondUpdate })
    await waitFor(() => expect(channels.length).toBeGreaterThanOrEqual(2))

    await act(async () => {
      channels.at(-1)?.emit({ type: "unauthorized" })
      await Promise.resolve()
    })
    expect(secondUpdate).toHaveBeenCalledWith(null)
    expect(firstUpdate).not.toHaveBeenCalledWith(null)
    view.unmount()
  })
})

describe("signPayload parity with the cached-bootstrap signature", () => {
  it("async signPayload matches the noble HMAC used to seed the cache", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: 1_700_000_000_000,
      data: { id: "u-1" } as unknown as CachedUserSnapshot,
    }
    const fromHook = await signPayload(payload, mockSigningKey)
    const external = signSync(payload, mockSigningKey)
    expect(fromHook).toBe(external)
  })
})

describe("useProfileSync crypto failure paths", () => {
  const snapshot = {
    id: "crypto-user",
    full_name: "Crypto User",
    group_id: null,
    avatar_url: null,
    is_active: true,
  } as unknown as CachedUserSnapshot

  it("returns null when key import is unavailable", async () => {
    const importSpy = vi
      .spyOn(window.crypto.subtle, "importKey")
      .mockResolvedValue(null as unknown as CryptoKey)

    await expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
    importSpy.mockRestore()
  })

  it("returns null when key derivation returns no key", async () => {
    const deriveSpy = vi
      .spyOn(window.crypto.subtle, "deriveKey")
      .mockResolvedValue(null as unknown as CryptoKey)

    await expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
    deriveSpy.mockRestore()
  })

  it("returns null when subtle crypto disappears before key import", async () => {
    const originalSubtle = window.crypto.subtle
    let reads = 0
    const subtleSpy = vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      reads += 1
      return (reads === 1 ? originalSubtle : undefined) as SubtleCrypto
    })

    await expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
    expect(reads).toBeGreaterThanOrEqual(2)
    subtleSpy.mockRestore()
  })

  it("returns null when subtle crypto disappears before key derivation", async () => {
    const originalSubtle = window.crypto.subtle
    let reads = 0
    const subtleSpy = vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      reads += 1
      return (reads <= 2 ? originalSubtle : undefined) as SubtleCrypto
    })

    await expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
    expect(reads).toBeGreaterThanOrEqual(3)
    subtleSpy.mockRestore()
  })

  it("returns null when deriveKey loses crypto in an isolated browser stub", async () => {
    const originalWindow = globalThis.window
    let subtleReads = 0
    const fakeSubtle = {
      importKey: vi.fn(async () => ({}) as CryptoKey),
      deriveKey: vi.fn(async () => ({}) as CryptoKey),
    } as unknown as SubtleCrypto
    const fakeWindow = {
      crypto: {
        get subtle() {
          subtleReads += 1
          return (subtleReads <= 2 ? fakeSubtle : undefined) as SubtleCrypto
        },
        getRandomValues: (bytes: Uint8Array) => bytes,
      },
    } as unknown as Window
    vi.stubGlobal("window", fakeWindow)

    try {
      await expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
      expect(subtleReads).toBeGreaterThanOrEqual(3)
      expect(fakeSubtle.deriveKey).not.toHaveBeenCalled()
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("returns null when browser crypto is unavailable", async () => {
    const browserWindow = window
    vi.stubGlobal("window", undefined)
    try {
      await expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
    } finally {
      vi.stubGlobal("window", browserWindow)
    }
  })

  it("clears an encrypted cache when decrypt key import is unavailable", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:AA==",
    }
    const envelope = JSON.stringify({
      ...payload,
      signature: signSync(payload, mockSigningKey),
    })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    markCurrentCacheVersion()

    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)

    const originalImportKey = window.crypto.subtle.importKey.bind(window.crypto.subtle)
    let importCalls = 0
    const importSpy = vi
      .spyOn(window.crypto.subtle, "importKey")
      .mockImplementation(async (...args: any[]) => {
        importCalls += 1
        if (importCalls === 2) return null as unknown as CryptoKey
        return Reflect.apply(originalImportKey, window.crypto.subtle, args) as Promise<CryptoKey>
      })

    const { unmount } = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    expect(importCalls).toBeGreaterThanOrEqual(2)
    importSpy.mockRestore()
    unmount()
  })

  it("clears an encrypted cache when decrypt key derivation is unavailable", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:AA==",
    }
    const envelope = JSON.stringify({
      ...payload,
      signature: signSync(payload, mockSigningKey),
    })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    markCurrentCacheVersion()

    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)
    const deriveSpy = vi
      .spyOn(window.crypto.subtle, "deriveKey")
      .mockResolvedValue(null as unknown as CryptoKey)

    const { unmount } = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    deriveSpy.mockRestore()
    unmount()
  })

  it("returns null when crypto disappears before decrypt key derivation", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:AA==",
    }
    const envelope = JSON.stringify({
      ...payload,
      signature: signSync(payload, mockSigningKey),
    })
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    markCurrentCacheVersion()

    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)
    const originalSubtle = window.crypto.subtle
    let reads = 0
    const subtleSpy = vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      reads += 1
      return (reads <= 3 ? originalSubtle : undefined) as SubtleCrypto
    })

    const { unmount } = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    expect(reads).toBeGreaterThanOrEqual(4)
    subtleSpy.mockRestore()
    unmount()
  })

  it("does not persist after unmount during cache signature generation", async () => {
    const pendingProfile = new Promise<never>(() => undefined)
    vi.spyOn(api, "get").mockReturnValue(pendingProfile as never)
    const view = renderProfileSync({ signingKey: mockSigningKey })
    await waitFor(() => expect(api.get).toHaveBeenCalled())

    const originalTextEncoder = globalThis.TextEncoder
    let encoderCalls = 0
    const setUser = view.result.current.setUser
    class UnmountingTextEncoder extends originalTextEncoder {
      constructor() {
        super()
        encoderCalls += 1
        if (encoderCalls === 3) view.unmount()
      }
    }
    vi.stubGlobal("TextEncoder", UnmountingTextEncoder)

    try {
      await act(async () => {
        setUser({
          ...testUser,
          full_name: "Unmounted before cache signature",
        } as any)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await waitFor(() => expect(encoderCalls).toBeGreaterThanOrEqual(3), {
        timeout: 5000,
      })
    } finally {
      vi.stubGlobal("TextEncoder", originalTextEncoder)
    }

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
  })

  it("returns null and logs when encryption rejects", async () => {
    const importSpy = vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    const deriveSpy = vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    const encryptSpy = vi
      .spyOn(window.crypto.subtle, "encrypt")
      .mockRejectedValue(new Error("crypto unavailable"))

    await withExpectedConsole("error", "Encryption failed", () =>
      expect(encryptData(snapshot, mockSigningKey)).resolves.toBeNull()
    )
    encryptSpy.mockRestore()
    deriveSpy.mockRestore()
    importSpy.mockRestore()
  })

  it("returns an empty signature when the payload cannot be serialized", async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: circular as unknown as CachedUserSnapshot,
    }

    await expect(signPayload(payload, mockSigningKey)).resolves.toBe("")
  })
})

it.each([PROFILE_CACHE_STORAGE_KEY, PROFILE_CACHE_VERSION_KEY])(
  "retains a newer %s storage snapshot when unchanged bootstrap verification finishes first",
  async (eventKey) => {
    acceptBrowserSessionGeneration()
    const firstPayload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: {
        id: "noop-bootstrap-first",
        full_name: "Unchanged bootstrap snapshot",
        group_id: null,
        avatar_url: null,
        is_active: true,
      } as CachedUserSnapshot,
    }
    const secondPayload: CacheSignaturePayload = {
      ...firstPayload,
      data: {
        ...(firstPayload.data as CachedUserSnapshot),
        id: "noop-bootstrap-second",
        full_name: "Newer cross-tab snapshot",
      },
    }
    const serialize = (payload: CacheSignaturePayload) =>
      JSON.stringify({ ...payload, signature: signSync(payload, mockSigningKey) })
    const firstEnvelope = serialize(firstPayload)
    const secondEnvelope = serialize(secondPayload)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, firstEnvelope)
    markCurrentCacheVersion()

    const subtle = window.crypto.subtle
    const verify = subtle.verify.bind(subtle)
    const createVerificationGate = () => {
      let signalStarted!: () => void
      let release!: () => void
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve
      })
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let completion: Promise<boolean> | undefined
      return {
        started,
        implementation: (...args: Parameters<typeof verify>) => {
          completion = (async () => {
            const valid = await verify(...args)
            signalStarted()
            await released
            return valid
          })()
          return completion
        },
        finish: async () => {
          release()
          await completion
        },
      }
    }
    const initial = createVerificationGate()
    const peer = createVerificationGate()
    const unchanged = createVerificationGate()
    const verification = vi
      .spyOn(subtle, "verify")
      .mockImplementationOnce(initial.implementation)
      .mockImplementationOnce(peer.implementation)
      .mockImplementationOnce(unchanged.implementation)
    const drainContinuations = () =>
      new Promise<void>((resolve) => {
        const channel = new MessageChannel()
        channel.port1.onmessage = () => {
          channel.port1.close()
          channel.port2.close()
          resolve()
        }
        channel.port2.postMessage("profile-cache-read-continuations-settled")
      })
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(new Promise(() => undefined) as never)
    const view = renderProfileSync({ queryClient, signingKey: mockSigningKey })
    try {
      await act(async () => {
        await initial.started
      })
      expect(view.result.current.user?.id).toBe("noop-bootstrap-first")
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, secondEnvelope)
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: eventKey,
            newValue:
              eventKey === PROFILE_CACHE_STORAGE_KEY
                ? secondEnvelope
                : String(PROFILE_CACHE_SCHEMA_VERSION),
            storageArea: localStorage,
          })
        )
        await peer.started
      })
      expect(verification).toHaveBeenCalledTimes(2)
      await act(async () => {
        await initial.finish()
        await drainContinuations()
      })
      expect(view.result.current.user?.id).toBe("noop-bootstrap-first")
      await act(async () => {
        await peer.finish()
        await drainContinuations()
      })
      expect(view.result.current.user).toMatchObject({
        id: "noop-bootstrap-second",
        full_name: "Newer cross-tab snapshot",
      })
      expect(useAuthStore.getState().user).toEqual(view.result.current.user)
      expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(view.result.current.user)
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(secondEnvelope)

      // An already-applied peer snapshot is a true reducer no-op: it must
      // neither replace the profile nor publish a new current-user revision.
      const committedUser = view.result.current.user
      const storedUser = useAuthStore.getState().user
      const cachedUser = queryClient.getQueryData(currentUserQueryKey)
      const publishProfile = vi.spyOn(queryClient, "setQueryData")
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: eventKey,
            newValue:
              eventKey === PROFILE_CACHE_STORAGE_KEY
                ? secondEnvelope
                : String(PROFILE_CACHE_SCHEMA_VERSION),
            storageArea: localStorage,
          })
        )
        await unchanged.started
        await unchanged.finish()
        await drainContinuations()
      })
      expect(verification).toHaveBeenCalledTimes(3)
      expect(view.result.current.user).toBe(committedUser)
      expect(useAuthStore.getState().user).toBe(storedUser)
      expect(queryClient.getQueryData(currentUserQueryKey)).toBe(cachedUser)
      expect(publishProfile).not.toHaveBeenCalled()
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(secondEnvelope)
    } finally {
      view.unmount()
      await act(async () => {
        await Promise.all([initial.finish(), peer.finish(), unchanged.finish()])
        await drainContinuations()
      })
      queryClient.clear()
    }
  }
)
