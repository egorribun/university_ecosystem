import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import {
  StrictMode,
  startTransition,
  Suspense,
  type MutableRefObject,
  type PropsWithChildren,
} from "react"
import { renderToString } from "react-dom/server"
import { isCancelledError, QueryClientProvider } from "@tanstack/react-query"
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import { AxiosError, type GenericAbortSignal } from "axios"

import { ENCRYPTED_CACHE_PLACEHOLDER_USER_ID } from "@/stores/authIdentity"
import {
  acceptBrowserSessionGeneration,
  hasStaleBrowserSessionBinding,
  invalidateSessionEpoch,
  rotateBrowserSession,
  subscribeSessionIdentity,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import api from "@/api/client"
import * as apiClient from "@/api/client"
import { createQueryClient, getQueryCacheIdentity } from "@/app/queryClient"
import * as logger from "@/app/logger"
import * as etagCache from "@/api/interceptors/etagCache"
import * as legacyTokenCleanup from "@/hooks/auth/legacyTokenCleanup"
import { testUser } from "@/tests/mocks/handlers"
import { withExpectedConsole } from "@/tests/strictConsole"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import type { UserState } from "@/types/Auth"
import {
  PROFILE_CACHE_SCHEMA_VERSION,
  PROFILE_CACHE_STORAGE_KEY,
  buildSsrStubUser,
  buildLhciMockUser,
  createOptimisticUser,
  currentUserQueryKey,
  decryptData,
  encryptData,
  getCachedEnvelopeHeader,
  areDeepEqual,
  buildPendingMfaBroadcast,
  broadcastProfileEvent,
  fetchCurrentUser,
  isAscii,
  isProfileSyncBrowserRuntime,
  isCachedSnapshotObject,
  migrateProfileCache,
  persistUserToCacheAsync,
  readProfileCachePresence,
  readCachedUserAsync,
  resolveAuthLoading,
  resolveInitialInitializingState,
  resolveInitialUserState,
  shouldBeginAutoFetch,
  shouldEvictDynamicProfileCacheKey,
  shouldSkipAutoFetch,
  resolveSsrInitialInitializing,
  resolveSsrInitialUserState,
  verifyHmacAsync,
  useProfileSync,
  type CacheSignaturePayload,
  type CachedUserSnapshot,
  type SsrAuthHint,
} from "@/hooks/auth/useProfileSync"

const PROFILE_CACHE_VERSION_KEY = "ecosystem.profile.cache.version"
const signingKey = "mutation-contract-signing-key"

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index]!)
  }
  return btoa(binary)
}

const signEnvelopeForKey = (payload: CacheSignaturePayload, key: string): string =>
  bytesToBase64(hmac(sha256, utf8ToBytes(key), utf8ToBytes(JSON.stringify(payload))))

const signEnvelope = (payload: CacheSignaturePayload): string =>
  signEnvelopeForKey(payload, signingKey)

const snapshot = (id = "cached-user"): CachedUserSnapshot =>
  ({
    id,
    full_name: "Cached User",
    group_id: null,
    avatar_url: null,
    cover_url: null,
    is_active: true,
  }) as CachedUserSnapshot

const writeSignedEnvelope = (payload: CacheSignaturePayload, signature = signEnvelope(payload)) => {
  localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
  localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
}

const writeEncryptedEnvelope = async (
  data: CachedUserSnapshot,
  overrides: Partial<CacheSignaturePayload> = {}
): Promise<CacheSignaturePayload> => {
  const encrypted = await encryptData(data, signingKey)
  expect(encrypted).toEqual(expect.any(String))
  const payload = {
    version: PROFILE_CACHE_SCHEMA_VERSION,
    expiresAt: Date.now() + 60_000,
    data: encrypted as string,
    ...overrides,
  } as CacheSignaturePayload
  writeSignedEnvelope(payload)
  return payload
}

const renderProfile = (
  key: string | null = signingKey,
  queryOutcome: {
    value?: unknown
    error?: unknown
    promise?: Promise<unknown>
  } = {},
  providedQueryClient?: ReturnType<typeof createQueryClient>
) => {
  const queryClient = providedQueryClient ?? createQueryClient()
  const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
  if ("promise" in queryOutcome) {
    fetchQuery.mockReturnValue(queryOutcome.promise as never)
  } else if ("error" in queryOutcome) {
    fetchQuery.mockRejectedValue(queryOutcome.error)
  } else if ("value" in queryOutcome) {
    fetchQuery.mockResolvedValue(queryOutcome.value as never)
  } else {
    fetchQuery.mockReturnValue(new Promise(() => undefined) as never)
  }
  const signingKeyRef = { current: key } as MutableRefObject<string | null>
  const signingKeyPromiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
  const updateSessionSigningKey = vi.fn()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = renderHook(
    () =>
      useProfileSync(
        updateSessionSigningKey,
        signingKeyRef,
        signingKeyPromiseRef,
        vi.fn(async () => key)
      ),
    { wrapper }
  )
  return { ...view, queryClient, fetchQuery, updateSessionSigningKey }
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

const createLifecycleWork = () => {
  const operations: Array<Promise<PromiseSettledResult<unknown>>> = []
  const releases: Array<() => void> = []
  const disposers: Array<() => Promise<void>> = []
  const keyImports: Array<string | null> = []
  const track = <T,>(promise: Promise<T>): Promise<T> => {
    operations.push(
      promise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason })
      )
    )
    return promise
  }
  return { operations, releases, disposers, keyImports, track }
}
let lifecycleWork: ReturnType<typeof createLifecycleWork> | undefined

const trackLifecycleCrypto = (work: ReturnType<typeof createLifecycleWork>) => {
  const subtle = window.crypto.subtle
  const importKey = subtle.importKey.bind(subtle)
  const deriveKey = subtle.deriveKey.bind(subtle)
  const encrypt = subtle.encrypt.bind(subtle)
  const decrypt = subtle.decrypt.bind(subtle)
  const verify = subtle.verify.bind(subtle)
  // Include derivation/import work: an operation started by the previous test
  // must not arrive late and consume the next test's one-shot primitive gate.
  vi.spyOn(subtle, "importKey").mockImplementation((...args) => {
    const algorithm = args[2]
    work.keyImports.push(
      typeof algorithm === "object" && algorithm !== null && "name" in algorithm
        ? String(algorithm.name).toUpperCase()
        : typeof algorithm === "string"
          ? algorithm.toUpperCase()
          : null
    )
    return work.track(Reflect.apply(importKey, subtle, args) as Promise<CryptoKey>)
  })
  vi.spyOn(subtle, "deriveKey").mockImplementation((...args) => work.track(deriveKey(...args)))
  vi.spyOn(subtle, "encrypt").mockImplementation((...args) => work.track(encrypt(...args)))
  vi.spyOn(subtle, "decrypt").mockImplementation((...args) => work.track(decrypt(...args)))
  vi.spyOn(subtle, "verify").mockImplementation((...args) => work.track(verify(...args)))
}

// Let the browser primitive finish, then hold its result at the async boundary.
// This preserves real encryption/decryption while controlling completion order.
const pauseNextCryptoResult = (method: "encrypt" | "decrypt") => {
  const subtle = window.crypto.subtle
  const operation = subtle[method].bind(subtle)
  const started = deferred<void>()
  const release = deferred<void>()
  const owner = lifecycleWork
  owner?.releases.push(release.resolve)
  let completion!: Promise<ArrayBuffer>
  let invocationCount = 0
  vi.spyOn(subtle, method).mockImplementationOnce((...args) => {
    invocationCount += 1
    completion = (async () => {
      const value = await operation(...args)
      started.resolve()
      await release.promise
      return value
    })()
    owner?.track(completion)
    return completion
  })
  onTestFinished(async () => {
    await act(async () => {
      release.resolve()
      await completion
    })
  })
  return {
    started: started.promise,
    getInvocationCount: () => invocationCount,
    finish: async () => {
      release.resolve()
      await completion
    },
  }
}

const renderProfileLifecycle = () => {
  const queryClient = createQueryClient()
  const response = deferred<{ data: typeof testUser }>()
  vi.spyOn(api, "get").mockReturnValue(response.promise as never)
  const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
  const signingKeyRef = { current: signingKey } as MutableRefObject<string | null>
  const signingKeyPromiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
  const updateSessionSigningKey = (key: string | null) => {
    signingKeyRef.current = key
  }
  const ensureSessionSigningKey = async () => signingKeyRef.current
  const props = { signingKeyRef, updateSessionSigningKey }
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = renderHook(
    (current: typeof props) =>
      useProfileSync(
        current.updateSessionSigningKey,
        current.signingKeyRef,
        signingKeyPromiseRef,
        ensureSessionSigningKey
      ),
    { initialProps: props, wrapper }
  )
  let disposal: Promise<void> | undefined
  const dispose = () => {
    disposal ??= (async () => {
      const failures: unknown[] = []
      try {
        view.unmount()
      } catch (error) {
        failures.push(error)
      } finally {
        try {
          await act(async () => {
            response.resolve({ data: testUser })
            const outcomes = await Promise.allSettled(
              fetchQuery.mock.results.map((result) => result.value)
            )
            for (const outcome of outcomes) {
              // Identity changes intentionally cancel this fixture's held
              // bootstrap query. Other request failures remain test failures.
              if (outcome.status === "rejected" && !isCancelledError(outcome.reason)) {
                failures.push(outcome.reason)
              }
            }
          })
        } catch (error) {
          failures.push(error)
        } finally {
          try {
            queryClient.clear()
          } catch (error) {
            failures.push(error)
          }
        }
      }
      if (failures.length) throw new AggregateError(failures, "Profile lifecycle disposal failed")
    })()
    return disposal
  }
  lifecycleWork?.disposers.push(dispose)
  onTestFinished(dispose)
  return {
    ...view,
    props,
    queryClient,
    dispose,
  }
}

// Also covered by sessionEpoch.closure.test.ts, and repeated first in this long-running file so
// that a broken notification guard fails here at once instead of counting as a Stryker Timeout.
describe("session identity announcements", () => {
  it("announces a turn's changes once, and nothing for a change made while nobody listened", async () => {
    await Promise.resolve()
    const listener = vi.fn()
    invalidateSessionEpoch()
    onTestFinished(subscribeSessionIdentity(listener))
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    invalidateSessionEpoch()
    invalidateSessionEpoch()
    await Promise.resolve()
    expect(listener).toHaveBeenCalledOnce()
  })
})

describe("useProfileSync mutation contracts", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it("builds only meaningful pending-MFA broadcasts", () => {
    const pending = { ticket: "pending-ticket", methods: ["totp"] } as never

    expect(buildPendingMfaBroadcast(null, pending, false)).toBeNull()
    expect(buildPendingMfaBroadcast(null, null)).toBeNull()
    expect(buildPendingMfaBroadcast(null, pending)).toEqual({
      type: "mfa-pending",
      payload: pending,
    })
    expect(buildPendingMfaBroadcast(pending, null)).toEqual({
      type: "mfa-cleared",
    })
  })

  it("does not mark a cached profile as loading during its background refresh", async () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("cached-loading-user"),
    } as CacheSignaturePayload
    writeSignedEnvelope(payload)

    let resolveFetch!: (value: unknown) => void
    const pendingFetch = new Promise<unknown>((resolve) => {
      resolveFetch = resolve
    })
    const view = renderProfile(signingKey, { promise: pendingFetch })

    await waitFor(() => expect(view.fetchQuery).toHaveBeenCalledTimes(1))
    expect(view.result.current.user?.id).toBe("cached-loading-user")
    expect(view.result.current.loading).toBe(false)

    await act(async () => {
      resolveFetch(snapshot("cached-loading-user"))
      await pendingFetch
    })
    view.unmount()
  })

  it("refreshes the user ref after an asynchronous cache restore", async () => {
    await writeEncryptedEnvelope(snapshot("ref-restored-user"))
    const subtle = window.crypto.subtle
    const decrypt = subtle.decrypt.bind(subtle)
    let decryption!: Promise<ArrayBuffer>
    vi.spyOn(subtle, "decrypt").mockImplementationOnce((...args) => {
      decryption = decrypt(...args)
      return decryption
    })

    let resolveFetch!: (value: unknown) => void
    const pendingFetch = new Promise<unknown>((resolve) => {
      resolveFetch = resolve
    })
    const queryClient = createQueryClient()
    const view = renderProfile(signingKey, { promise: pendingFetch }, queryClient)
    await waitFor(() => expect(decryption).toBeDefined())
    await act(async () => {
      await decryption
    })
    expect(view.result.current.user?.id).toBe("ref-restored-user")
    const restoredUser = view.result.current.user
    expect(restoredUser).not.toBeNull()

    const setQueryData = vi.spyOn(queryClient, "setQueryData")
    setQueryData.mockClear()
    await act(async () => {
      resolveFetch(restoredUser)
      await pendingFetch
    })
    expect(view.result.current.loading).toBe(false)

    // A stale userStateRef would call setUser again for this equal result and
    // therefore write the query cache. The ref-sync effect must prevent that
    // redundant update after the asynchronous cache restore.
    expect(setQueryData).not.toHaveBeenCalled()
    view.unmount()
  })

  it.each([
    [
      "cold browser",
      {
        userState: null,
        hasCache: false,
        initializing: false,
        attempted: false,
      },
      true,
    ],
    [
      "cached browser",
      {
        userState: null,
        hasCache: true,
        initializing: false,
        attempted: false,
      },
      false,
    ],
    [
      "hydrated user",
      {
        userState: testUser,
        hasCache: false,
        initializing: false,
        attempted: false,
      },
      false,
    ],
    [
      "initializing",
      {
        userState: null,
        hasCache: false,
        initializing: true,
        attempted: false,
      },
      false,
    ],
    [
      "already attempted",
      {
        userState: null,
        hasCache: false,
        initializing: false,
        attempted: true,
      },
      false,
    ],
  ] as const)(
    "resolves whether a cold fetch should expose loading for %s",
    (_label, state, expected) => {
      expect(shouldBeginAutoFetch(state)).toBe(expected)
    }
  )

  it.each([
    ["attempted and settled", { attempted: true, initializing: false }, true],
    ["attempted and loading", { attempted: true, initializing: true }, false],
    ["not attempted", { attempted: false, initializing: false }, false],
  ] as const)(
    "resolves whether an attempted fetch should be skipped for %s",
    (_label, state, expected) => {
      expect(shouldSkipAutoFetch(state)).toBe(expected)
    }
  )

  it.each([
    [false, false, false],
    [false, true, true],
    [true, false, true],
    [true, true, true],
  ] as const)(
    "combines bootstrap and auth-operation loading (%s, %s)",
    (initializing, authOperation, expected) => {
      expect(resolveAuthLoading(initializing, authOperation)).toBe(expected)
    }
  )

  it("reads cache presence as a strict boolean and fails closed on storage errors", () => {
    expect(readProfileCachePresence()).toBe(false)
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "present")
    expect(readProfileCachePresence()).toBe(true)

    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "")
    expect(readProfileCachePresence()).toBe(false)

    localStorage.clear()
    expect(readProfileCachePresence()).toBe(false)

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("private browsing")
    })
    try {
      expect(readProfileCachePresence()).toBe(false)
    } finally {
      getItemSpy.mockRestore()
    }

    vi.stubGlobal("localStorage", undefined)
    expect(readProfileCachePresence()).toBe(false)
  })

  it("does not broadcast profile events when the browser runtime is incomplete", () => {
    const originalWindow = globalThis.window
    const posts: unknown[] = []
    class FakeBroadcastChannel {
      postMessage(value: unknown) {
        posts.push(value)
      }
      close() {}
    }

    try {
      vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
      vi.stubGlobal("window", {
        document: undefined,
        location: undefined,
        BroadcastChannel: FakeBroadcastChannel,
      })
      broadcastProfileEvent({ type: "mfa-cleared" })
      expect(posts).toEqual([])

      vi.stubGlobal("window", {
        document: {},
        location: {},
        BroadcastChannel: FakeBroadcastChannel,
      })
      broadcastProfileEvent({ type: "mfa-cleared" })
      expect(posts).toEqual([{ type: "mfa-cleared" }])

      let constructed = 0
      class MissingBroadcastChannel {
        constructor() {
          constructed += 1
        }
        postMessage() {}
        close() {}
      }
      vi.stubGlobal("BroadcastChannel", MissingBroadcastChannel)
      vi.stubGlobal(
        "window",
        new Proxy(
          { document: {}, location: {} },
          {
            has: (_target, property) => property !== "BroadcastChannel",
          }
        )
      )
      broadcastProfileEvent({ type: "mfa-cleared" })
      expect(constructed).toBe(0)
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it.each([
    ["document", { location: {} }],
    ["location", { document: {} }],
    ["document and location", {}],
  ])("rejects a browser runtime without %s", (_missing, windowValue) => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", windowValue)

    try {
      expect(isProfileSyncBrowserRuntime()).toBe(false)
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("keeps the LHCI identity deterministic on the first render and skips the API", () => {
    vi.stubEnv("VITE_LHCI", "true")
    const { result, queryClient, unmount } = renderProfile(null)

    expect(result.current.user).toEqual(buildLhciMockUser())
    expect(result.current.user).toMatchObject({
      id: "lhci-mock-user",
      role: "student",
      email: "",
      is_active: true,
      mfa_required: false,
    })
    expect(queryClient.fetchQuery).not.toHaveBeenCalled()
    unmount()
  })

  it("renders deterministic LHCI and SSR loading states before effects can run", () => {
    vi.stubEnv("VITE_LHCI", "true")
    const Probe = ({ hint }: { hint?: SsrAuthHint }) => {
      const state = useProfileSync(
        vi.fn(),
        { current: null },
        { current: null },
        vi.fn(async () => null),
        hint
      )
      return <output>{`${state.user?.id ?? "none"}:${state.loading}`}</output>
    }

    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)
    try {
      const lhciHtml = renderToString(
        <QueryClientProvider client={createQueryClient()}>
          <Probe />
        </QueryClientProvider>
      )
      expect(lhciHtml).toContain("lhci-mock-user:false")

      vi.stubEnv("VITE_LHCI", "false")
      const authenticatedSsrHtml = renderToString(
        <QueryClientProvider client={createQueryClient()}>
          <Probe hint={{ isAuth: true, user: { role: "teacher" } }} />
        </QueryClientProvider>
      )
      const anonymousSsrHtml = renderToString(
        <QueryClientProvider client={createQueryClient()}>
          <Probe hint={{ isAuth: false, user: null }} />
        </QueryClientProvider>
      )
      expect(authenticatedSsrHtml).toContain("ssr-stub:false")
      expect(anonymousSsrHtml).toContain("none:true")
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("keeps the SSR stub defaults non-sensitive and deterministic", () => {
    expect(buildSsrStubUser("teacher")).toMatchObject({
      id: "ssr-stub",
      role: "teacher",
      full_name: "",
      totp_enrollments: [],
    })
  })

  it.each([
    ["no hint", undefined, null],
    ["anonymous hint", { isAuth: false, user: null }, null],
    ["authenticated hint without user", { isAuth: true, user: null }, null],
    ["authenticated teacher hint", { isAuth: true, user: { role: "teacher" } }, "teacher"],
    ["authenticated unknown-role hint", { isAuth: true, user: { role: "unknown" } }, "student"],
  ] as const)("resolves SSR initial user for %s", (_label, hint, expectedRole) => {
    const resolved = resolveSsrInitialUserState(hint)
    if (expectedRole === null) {
      expect(resolved).toBeNull()
    } else {
      expect(resolved).toMatchObject({ id: "ssr-stub", role: expectedRole })
    }
  })

  it.each([
    ["no hint", undefined, true],
    ["anonymous hint", { isAuth: false, user: null }, true],
    ["authenticated hint", { isAuth: true, user: { role: "student" } }, false],
  ] as const)("resolves SSR initializing state for %s", (_label, hint, expected) => {
    expect(resolveSsrInitialInitializing(hint)).toBe(expected)
  })

  it.each([
    ["LHCI", { lhci: true, isServer: false, signingKey: null }, "lhci-mock-user"],
    [
      "authenticated SSR",
      {
        lhci: false,
        isServer: true,
        signingKey: null,
        ssrAuthHint: { isAuth: true, user: { role: "teacher" } },
      },
      "ssr-stub",
    ],
    [
      "anonymous SSR",
      {
        lhci: false,
        isServer: true,
        signingKey: null,
        ssrAuthHint: { isAuth: false, user: null },
      },
      null,
    ],
    [
      "authenticated hydration hint",
      {
        lhci: false,
        isServer: false,
        signingKey: null,
        ssrAuthHint: { isAuth: true, user: { role: "student" } },
      },
      "ssr-stub",
    ],
    ["missing signing key", { lhci: false, isServer: false, signingKey: null }, null],
  ] as const)("resolves initial user for %s", (_label, options, expectedId) => {
    const resolved = resolveInitialUserState(options)
    expect(resolved?.id ?? null).toBe(expectedId)
  })

  it("does not consult a signed cache during an anonymous server render", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("server-cache-user"),
    }
    writeSignedEnvelope(payload)
    const serialized = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)

    expect(
      resolveInitialUserState({
        lhci: false,
        isServer: true,
        signingKey,
        ssrAuthHint: { isAuth: false, user: null },
      })
    ).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(serialized)
  })

  it("never hydrates a signed browser cache during a server render", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("server-cache-boundary-user"),
    }
    writeSignedEnvelope(payload)

    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)
    const Probe = () => {
      const state = useProfileSync(
        vi.fn(),
        { current: signingKey },
        { current: null },
        vi.fn(async () => signingKey)
      )
      return <output>{`${state.user?.id ?? "none"}:${state.loading}`}</output>
    }

    try {
      const html = renderToString(
        <QueryClientProvider client={createQueryClient()}>
          <Probe />
        </QueryClientProvider>
      )
      expect(html).toContain("none:true")
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it.each([
    ["empty", ""],
    ["null", null],
  ] as const)("refuses to hydrate a valid signed cache with a %s signing key", (_label, key) => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("missing-signing-key-cache-user"),
    }
    // The empty-key case is signed with the empty key; the null-key case is
    // signed with the normal key and must still fail closed before verifying.
    writeSignedEnvelope(payload, signEnvelopeForKey(payload, key ?? signingKey))
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    expect(
      resolveInitialUserState({
        lhci: false,
        isServer: false,
        signingKey: key,
      })
    ).toBeNull()
    expect(warningSpy).not.toHaveBeenCalled()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull()
  })

  it("returns no user for a cold client cache", () => {
    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
  })

  it("does not retry cache reads when localStorage is unavailable", () => {
    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("private browsing")
      },
    })

    try {
      expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
      expect(warningSpy).toHaveBeenCalledTimes(1)
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.storage_unavailable")
    } finally {
      if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor)
    }
  })

  it.each([
    ["an array", Object.assign([], { id: "array-cache-user" })],
    ["a function", Object.assign(() => undefined, { id: "function-cache-user" })],
  ] as const)(
    "rejects a %s returned by the async cache parser even when it has an id",
    async (_label, data) => {
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "malformed-runtime-boundary")
      vi.spyOn(JSON, "parse").mockReturnValue({
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data,
        signature: btoa("x".repeat(32)),
      } as never)
      vi.spyOn(window.crypto.subtle, "verify").mockResolvedValue(true)

      await expect(readCachedUserAsync(signingKey)).resolves.toBeUndefined()
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    }
  )

  it.each([
    ["a schema mismatch", PROFILE_CACHE_SCHEMA_VERSION - 1, Date.now() + 60_000],
    ["an expired envelope", PROFILE_CACHE_SCHEMA_VERSION, Date.now() - 1],
  ] as const)("rejects %s before synchronous cache hydration", (_label, version, expiresAt) => {
    const payload: CacheSignaturePayload = {
      version,
      expiresAt,
      data: snapshot("rejected-bootstrap-cache-user"),
    }
    writeSignedEnvelope(payload)

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
  })

  it("hydrates a valid signed legacy snapshot synchronously", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("synchronous-legacy-cache-user"),
    }
    writeSignedEnvelope(payload)

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toMatchObject({
      id: "synchronous-legacy-cache-user",
      role: "student",
      email: "",
      is_active: false,
    })
  })

  it.each([
    ["exactly at", 0, null],
    ["one millisecond after", 1, "synchronous-expiry-boundary-user"],
  ] as const)(
    "applies the synchronous cache expiry boundary (%s)",
    (_label, offset, expectedId) => {
      const now = 1_800_000_000_000
      vi.spyOn(Date, "now").mockReturnValue(now)
      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: now + offset,
        data: snapshot("synchronous-expiry-boundary-user"),
      }
      writeSignedEnvelope(payload)

      expect(
        resolveInitialUserState({ lhci: false, isServer: false, signingKey })?.id ?? null
      ).toBe(expectedId)
    }
  )

  it("returns a minimal placeholder for a valid encrypted envelope", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "encrypted-cache-payload",
    }
    writeSignedEnvelope(payload)

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toMatchObject({
      id: "-1",
      role: "student",
      email: "",
      is_active: false,
    })
  })

  it("seeds the query cache from a legacy snapshot but never from the encrypted placeholder", async () => {
    const legacyPayload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("legacy-query-cache-user"),
    }
    writeSignedEnvelope(legacyPayload)

    const legacy = renderProfile(signingKey)
    expect(legacy.result.current.user?.id).toBe("legacy-query-cache-user")
    expect(legacy.queryClient.getQueryData<UserState>(currentUserQueryKey)?.id).toBe(
      "legacy-query-cache-user"
    )
    legacy.unmount()

    const encryptedPayload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "encrypted-cache-placeholder",
    }
    writeSignedEnvelope(encryptedPayload)

    const encrypted = renderProfile(signingKey)
    expect(encrypted.result.current.user?.id).toBe("-1")
    expect(encrypted.queryClient.getQueryData<UserState>(currentUserQueryKey)).toBeUndefined()
    await act(async () => {
      await Promise.resolve()
    })
    expect(encrypted.queryClient.getQueryData<UserState>(currentUserQueryKey)).toBeUndefined()
    encrypted.unmount()
  })

  it("clears a signed legacy snapshot with an invalid id", () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { ...snapshot("invalid-synchronous-id"), id: 42 },
    } as unknown as CacheSignaturePayload
    writeSignedEnvelope(payload)

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
  })

  it("clears invalid non-string legacy data from the synchronous cache resolver", () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: 42,
    } as unknown as CacheSignaturePayload
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
    expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
      reason: "invalid_data",
    })
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBeNull()
  })

  it("rejects a tampered synchronous cache signature", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("tampered-synchronous-cache-user"),
    }
    writeSignedEnvelope(payload, "tampered-signature")

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
  })

  it("rejects a different-length signature in the synchronous cache resolver", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("length-mismatch-synchronous-user"),
    }
    const validSignature = signEnvelope(payload)
    writeSignedEnvelope(payload, `${validSignature}A`)

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
  })

  it("rejects a truncated signature in the synchronous cache resolver", () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("truncated-signature-synchronous-user"),
    }
    const validSignature = signEnvelope(payload)
    writeSignedEnvelope(payload, validSignature.slice(0, -1))

    expect(resolveInitialUserState({ lhci: false, isServer: false, signingKey })).toBeNull()
  })

  it.each([
    ["LHCI", { lhci: true, isServer: false, userState: null }, false],
    [
      "authenticated SSR",
      {
        lhci: false,
        isServer: true,
        ssrAuthHint: { isAuth: true, user: { role: "student" } },
        userState: null,
      },
      false,
    ],
    [
      "anonymous SSR",
      {
        lhci: false,
        isServer: true,
        ssrAuthHint: { isAuth: false, user: null },
        userState: null,
      },
      true,
    ],
    ["hydrated user", { lhci: false, isServer: false, userState: testUser }, false],
    [
      "synthetic LHCI user outside LHCI mode",
      { lhci: false, isServer: false, userState: buildLhciMockUser() },
      true,
    ],
    ["cold browser", { lhci: false, isServer: false, userState: null }, true],
  ] as const)("resolves initial loading flag for %s", (_label, options, expected) => {
    expect(resolveInitialInitializingState(options)).toBe(expected)
  })

  it("keeps the LHCI synthetic profile defaults stable", () => {
    expect(buildLhciMockUser()).toMatchObject({
      id: "lhci-mock-user",
      full_name: "LHCI Test User",
      totp_enrollments: [],
    })
  })

  it("keeps optimistic-user construction restricted to object snapshots", () => {
    const optimisticUser = createOptimisticUser(snapshot("valid-optimistic-user"))
    expect(optimisticUser).toMatchObject({
      id: "valid-optimistic-user",
      email: "",
      role: "student",
      is_active: false,
    })
    expect(optimisticUser.totp_enrollments).toEqual([])
    expect(() => createOptimisticUser(42 as unknown as CachedUserSnapshot)).toThrow(
      "Profile cache snapshot must be an object"
    )
    expect(() => createOptimisticUser([] as unknown as CachedUserSnapshot)).toThrow(
      "Profile cache snapshot must be an object"
    )
    expect(() => createOptimisticUser(null as unknown as CachedUserSnapshot)).toThrow(
      "Profile cache snapshot must be an object"
    )
  })

  it.each([
    ["a plain object", snapshot("predicate-object"), true],
    ["null", null, false],
    ["a primitive", 42, false],
    ["an array", [], false],
    ["a function", Object.assign(() => undefined, { id: "function-snapshot" }), false],
  ] as const)("classifies %s as a cache snapshot object=%s", (_label, value, expected) => {
    expect(isCachedSnapshotObject(value)).toBe(expected)
  })

  it.each([
    ["empty", "", true],
    ["ASCII text", "Profile-Cache_123", true],
    ["DEL", "\u007f", true],
    ["leading non-ASCII", "\u0080cache", false],
    ["trailing non-ASCII", "cache\u0080", false],
    ["emoji", "cache🔒", false],
  ] as const)("classifies %s cache headers as ASCII=%s", (_label, value, expected) => {
    expect(isAscii(value)).toBe(expected)
  })

  it.each([
    ["the same primitive", "same", "same", true],
    ["different primitives", "left", "right", false],
    ["a primitive and object", "left", {}, false],
    ["an object and primitive", {}, "right", false],
    ["null and object", null, {}, false],
    ["object and null", {}, null, false],
    ["a string and record with matching enumerable keys", "0", { 0: "0" }, false],
    ["a record and string with matching enumerable keys", { 0: "0" }, "0", false],
    ["empty records", {}, {}, true],
    ["different key counts", { id: "u", role: "student" }, { id: "u" }, false],
    [
      "a record whose keys are a strict subset of the other record",
      { id: "u" },
      { id: "u", role: "student" },
      false,
    ],
    ["a missing key", { id: "u", name: "Alice" }, { id: "u", email: "a@example.test" }, false],
    ["an undefined-valued key missing from the other record", { optional: undefined }, {}, false],
    [
      "different keys with equal counts and undefined values",
      { left: undefined },
      { right: undefined },
      false,
    ],
    [
      "equal nested records",
      { profile: { id: "u", tags: ["one", "two"] } },
      { profile: { id: "u", tags: ["one", "two"] } },
      true,
    ],
    [
      "different nested records",
      { profile: { id: "u", tags: ["one", "two"] } },
      { profile: { id: "u", tags: ["one", "three"] } },
      false,
    ],
  ] as const)(
    "compares %s with the expected structural result",
    (_label, left, right, expected) => {
      expect(areDeepEqual(left, right)).toBe(expected)
    }
  )

  it("returns true for the same object reference", () => {
    const value = snapshot("same-reference")
    expect(areDeepEqual(value, value)).toBe(true)
  })

  it("persists only the allowlisted profile snapshot with a bounded TTL", async () => {
    const persistedUser = {
      ...testUser,
      full_name: "Persisted User",
      group_id: "group-1",
      avatar_url: "https://cdn.example.test/avatar.png",
      cover_url: "https://cdn.example.test/cover.png",
      preferences: {
        dnd_enabled: true,
        timezone: "Europe/Moscow",
        dnd_start: null,
        dnd_end: null,
      },
      is_active: true,
      mfa_required: true,
      mfa_default_method: "totp" as const,
      mfa_last_verified_at: "2026-09-10T00:00:00Z",
      totp_enrollments: [
        {
          id: "enrollment-1",
          user_id: testUser.id,
          is_active: true,
          created_at: "2026-09-01T00:00:00Z",
          label: "primary",
          confirmed_at: "2026-09-01T00:00:00Z",
          revoked_at: null,
        },
      ],
    }
    let encryptedSnapshot: unknown
    vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "encrypt").mockImplementation(async (_algorithm, _key, data) => {
      encryptedSnapshot = JSON.parse(new TextDecoder().decode(data as ArrayBuffer))
      return Uint8Array.from([1, 2, 3]).buffer
    })
    vi.spyOn(window.crypto.subtle, "sign").mockResolvedValue(Uint8Array.from([4, 5, 6]).buffer)
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)

    await persistUserToCacheAsync(persistedUser, signingKey)

    expect(encryptedSnapshot).toEqual({
      id: persistedUser.id,
      full_name: persistedUser.full_name,
      group_id: persistedUser.group_id,
      avatar_url: persistedUser.avatar_url,
      cover_url: persistedUser.cover_url,
      preferences: persistedUser.preferences,
      is_active: persistedUser.is_active,
      mfa_required: persistedUser.mfa_required,
      mfa_default_method: persistedUser.mfa_default_method,
      mfa_last_verified_at: persistedUser.mfa_last_verified_at,
      totp_enrollments: persistedUser.totp_enrollments,
    })
    expect(Object.keys(encryptedSnapshot as object)).not.toContain("email")
    expect(Object.keys(encryptedSnapshot as object)).not.toContain("role")
    expect(JSON.parse(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY) ?? "")).toMatchObject({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: 1_700_000_300_000,
      data: expect.any(String),
      signature: expect.any(String),
    })
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
  })

  it("uses an empty enrollment list when the profile has no TOTP enrollments", async () => {
    let encryptedSnapshot: unknown
    vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "encrypt").mockImplementation(async (_algorithm, _key, data) => {
      encryptedSnapshot = JSON.parse(new TextDecoder().decode(data as ArrayBuffer))
      return Uint8Array.from([1, 2, 3]).buffer
    })
    vi.spyOn(window.crypto.subtle, "sign").mockResolvedValue(Uint8Array.from([4, 5, 6]).buffer)

    const userWithoutEnrollments = {
      ...testUser,
      totp_enrollments: undefined,
    } as unknown as typeof testUser
    await persistUserToCacheAsync(userWithoutEnrollments, signingKey)

    expect(encryptedSnapshot).toMatchObject({ totp_enrollments: [] })
  })

  it.each([
    ["null value", null, signingKey, "user_cleared"],
    ["missing signing key", testUser, null, "missing_signing_key"],
  ] as const)(
    "clears the cache when persistence inputs are incomplete (%s)",
    async (_label, value, key, reason) => {
      localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "stale")
      localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
      const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

      await persistUserToCacheAsync(value, key)

      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
      expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBeNull()
      expect(warningSpy.mock.calls).toEqual([["profile_cache.cleared", { reason }]])
    }
  )

  it.each([
    ["null value", null, signingKey],
    ["missing signing key", testUser, null],
  ] as const)(
    "neither clears nor reports an empty cache when persistence inputs are incomplete (%s)",
    async (_label, value, key) => {
      localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
      const removeItem = vi.spyOn(Storage.prototype, "removeItem")
      const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

      await persistUserToCacheAsync(value, key)

      expect(removeItem).not.toHaveBeenCalled()
      expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
        String(PROFILE_CACHE_SCHEMA_VERSION)
      )
      expect(warningSpy).not.toHaveBeenCalled()
    }
  )

  it("still removes the cache when storage cannot report whether an envelope is stored", async () => {
    const removeItem = vi.spyOn(Storage.prototype, "removeItem")
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage read blocked")
    })
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    await persistUserToCacheAsync(null, signingKey)

    expect(removeItem).toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
    expect(removeItem).toHaveBeenCalledWith(PROFILE_CACHE_VERSION_KEY)
    expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", { reason: "user_cleared" })
  })

  it("does not write an encrypted snapshot after the component unmounts", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    const isMounted = vi.fn(() => false)
    vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "encrypt").mockResolvedValue(Uint8Array.from([1]).buffer)
    vi.spyOn(window.crypto.subtle, "sign").mockResolvedValue(Uint8Array.from([2]).buffer)

    await persistUserToCacheAsync(testUser, signingKey, isMounted)

    expect(isMounted).toHaveBeenCalledTimes(1)
    expect(setItemSpy).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY, expect.any(String))
    expect(setItemSpy).not.toHaveBeenCalledWith(PROFILE_CACHE_VERSION_KEY, expect.any(String))
  })

  it("does not write a signed snapshot when unmount happens during signing", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    const isMounted = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
    vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "encrypt").mockResolvedValue(Uint8Array.from([1]).buffer)
    vi.spyOn(window.crypto.subtle, "sign").mockResolvedValue(Uint8Array.from([2]).buffer)

    await persistUserToCacheAsync(testUser, signingKey, isMounted)

    expect(isMounted).toHaveBeenCalledTimes(2)
    expect(setItemSpy).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY, expect.any(String))
    expect(setItemSpy).not.toHaveBeenCalledWith(PROFILE_CACHE_VERSION_KEY, expect.any(String))
  })

  it("does not start cache encryption when localStorage is unavailable", async () => {
    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const importKeySpy = vi.spyOn(window.crypto.subtle, "importKey")
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("private browsing")
      },
    })

    try {
      await expect(persistUserToCacheAsync(testUser, signingKey)).resolves.toBeUndefined()
      expect(importKeySpy).not.toHaveBeenCalled()
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.storage_unavailable")
    } finally {
      if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor)
    }
  })

  it("swallows storage failures while persisting an encrypted snapshot", async () => {
    vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "encrypt").mockResolvedValue(Uint8Array.from([1]).buffer)
    vi.spyOn(window.crypto.subtle, "sign").mockResolvedValue(Uint8Array.from([2]).buffer)
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage quota exceeded")
    })

    await expect(persistUserToCacheAsync(testUser, signingKey)).resolves.toBeUndefined()
  })

  it("migrates every legacy cache key and writes the current schema marker", () => {
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, "7")
    localStorage.setItem("ecosystem.access.token", "legacy-token")
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "stale-current-key")
    for (const key of [
      "ecosystem.profile.cache.v1",
      "ecosystem.profile.cache.v4",
      "ecosystem.profile.cache.v5",
      "ecosystem.profile.cache.v7",
    ]) {
      localStorage.setItem(key, "legacy")
    }

    migrateProfileCache()

    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
    for (const key of [
      "ecosystem.profile.cache.v1",
      "ecosystem.profile.cache.v4",
      "ecosystem.profile.cache.v5",
      "ecosystem.profile.cache.v7",
      PROFILE_CACHE_STORAGE_KEY,
    ]) {
      expect(localStorage.getItem(key)).toBeNull()
    }
    expect(localStorage.getItem("ecosystem.access.token")).toBeNull()
  })

  it("keeps the PII-bearing v7 key in the legacy eviction contract", () => {
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, "6")
    localStorage.setItem("ecosystem.profile.cache.v7", "legacy-pii")
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem")

    migrateProfileCache()

    expect(removeItemSpy).toHaveBeenCalledWith("ecosystem.profile.cache.v7")
  })

  it("evicts an unknown dynamic cache key for an older schema version", () => {
    const dynamicLegacyKey = "ecosystem.profile.cache.v6"
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, "6")
    localStorage.setItem(dynamicLegacyKey, "legacy")

    migrateProfileCache()

    expect(localStorage.getItem(dynamicLegacyKey)).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
  })

  it("does not evict a dynamic cache key when the stored schema marker is empty", () => {
    const emptyVersionKey = "ecosystem.profile.cache.v"
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, "")
    localStorage.setItem(emptyVersionKey, "sentinel")

    migrateProfileCache()

    expect(localStorage.getItem(emptyVersionKey)).toBe("sentinel")
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
  })

  it("does not call dynamic cache eviction for an empty schema marker", () => {
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, "")
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem")

    migrateProfileCache()

    expect(removeItemSpy).not.toHaveBeenCalledWith("ecosystem.profile.cache.v")
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
  })

  it("requires a non-empty schema marker before evicting a dynamic cache key", () => {
    expect(shouldEvictDynamicProfileCacheKey(null)).toBe(false)
    expect(shouldEvictDynamicProfileCacheKey("")).toBe(false)
    expect(shouldEvictDynamicProfileCacheKey("6")).toBe(true)
  })

  it("fails closed and emits only a generic diagnostic when the storage accessor throws", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("private browsing")
      },
    })

    try {
      expect(getCachedEnvelopeHeader()).toBeNull()
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.storage_unavailable")
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor)
    }
  })

  it("leaves an already-current cache version untouched during migration", () => {
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "current-envelope")
    localStorage.setItem("ecosystem.profile.cache.v7", "legacy")

    migrateProfileCache()

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe("current-envelope")
    expect(localStorage.getItem("ecosystem.profile.cache.v7")).toBe("legacy")
  })

  it("clears the in-memory profile without a cache-cleared diagnostic when the storage accessor throws", async () => {
    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    try {
      const { result, unmount } = renderProfile(null, { value: testUser })
      await waitFor(() => expect(result.current.loading).toBe(false))
      warningSpy.mockClear()
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new DOMException("Storage is unavailable", "SecurityError")
        },
      })

      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
          })
        )
      })
      expect(result.current.user).toBeNull()
      expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.cleared", expect.anything())
      unmount()
    } finally {
      if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor)
    }
  })

  it("clears the in-memory profile without a cache-cleared diagnostic when storage reads throw", async () => {
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const { result, unmount } = renderProfile(signingKey, { value: testUser })
    await waitFor(() => expect(result.current.loading).toBe(false))
    const originalGetItem = Storage.prototype.getItem
    const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key === PROFILE_CACHE_STORAGE_KEY) {
        throw new DOMException("Storage is unavailable", "SecurityError")
      }
      return originalGetItem.call(this, key)
    })

    try {
      warningSpy.mockClear()
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
          })
        )
      })
      expect(result.current.user).toBeNull()
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.storage_unavailable")
      expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.cleared", expect.anything())
    } finally {
      storageRead.mockRestore()
      unmount()
    }
  })

  it("does not emit a cache-cleared diagnostic when localStorage is unavailable", async () => {
    const originalStorage = globalThis.localStorage
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    try {
      const { result, unmount } = renderProfile(null, { value: testUser })
      await waitFor(() => expect(result.current.loading).toBe(false))
      warningSpy.mockClear()
      vi.stubGlobal("localStorage", undefined)

      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
          })
        )
      })
      // With no key or storage, the cache read resolves immediately. Awaiting
      // act settles that result and its state update; polling cannot recover
      // from a listener that discarded the completed read.
      expect(result.current.user).toBeNull()

      expect(warningSpy).not.toHaveBeenCalledWith(
        "profile_cache.cleared",
        expect.objectContaining({ reason: "parse_error" })
      )
      unmount()
    } finally {
      vi.stubGlobal("localStorage", originalStorage)
    }
  })

  it("returns a null cache header without touching an unavailable storage object", () => {
    const originalStorage = globalThis.localStorage
    vi.stubGlobal("localStorage", undefined)

    try {
      expect(getCachedEnvelopeHeader()).toBeNull()
    } finally {
      vi.stubGlobal("localStorage", originalStorage)
    }
  })

  it("returns safely and reports unavailable storage during migration", () => {
    const originalStorage = globalThis.localStorage
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    vi.stubGlobal("localStorage", undefined)

    try {
      expect(() => migrateProfileCache()).not.toThrow()
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.storage_unavailable")
    } finally {
      vi.stubGlobal("localStorage", originalStorage)
    }
  })

  it("normalizes a storage read failure to a null cache header", () => {
    const storageSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("private mode")
    })

    expect(getCachedEnvelopeHeader()).toBeNull()
    storageSpy.mockRestore()
  })

  it("leaves an empty cache envelope untouched instead of treating it as malformed JSON", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "")
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { fetchQuery, unmount } = renderProfile(signingKey)
    await waitFor(() => expect(fetchQuery).toHaveBeenCalled())

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe("")
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
    expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.cleared", {
      reason: "parse_error",
    })
    unmount()
  })

  it.each([
    ["malformed JSON", "not-json"],
    ["JSON null", "null"],
    ["a JSON primitive", "42"],
  ])("clears %s with the parse_error reason", async (_label, rawEnvelope) => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, rawEnvelope)
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { unmount } = renderProfile(signingKey)
    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "parse_error",
      })
    )
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    // The migration effect restores the current schema marker after the
    // malformed envelope has been evicted.
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(
      String(PROFILE_CACHE_SCHEMA_VERSION)
    )
    unmount()
  })

  it.each([
    ["exactly at", 0, true],
    ["one millisecond after", 1, false],
  ])("honors the cache expiry boundary (%s expiry)", async (_label, offset, expired) => {
    const now = 1_800_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(now)
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: now + offset,
      data: snapshot("expiry-boundary-user"),
    }
    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({ ...payload, signature: signEnvelope(payload) })
    )
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))

    const { result, unmount } = renderProfile()
    if (expired) {
      expect(result.current.user).toBeNull()
      await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    } else {
      expect(result.current.user?.id).toBe("expiry-boundary-user")
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull()
    }
    unmount()
  })

  it("fails closed for a signed envelope with null data instead of constructing a user", async () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: null,
    } as unknown as CacheSignaturePayload
    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({ ...payload, signature: signEnvelope(payload) })
    )
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))

    const { result, unmount } = renderProfile()
    expect(result.current.user).toBeNull()
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    unmount()
  })

  it("fails closed for a signed legacy snapshot whose id is not a string", async () => {
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { ...snapshot("numeric-id"), id: 42 },
    } as unknown as CacheSignaturePayload
    localStorage.setItem(
      PROFILE_CACHE_STORAGE_KEY,
      JSON.stringify({ ...payload, signature: signEnvelope(payload) })
    )
    localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile()

    expect(result.current.user).toBeNull()
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
      reason: "invalid_data",
    })
    unmount()
  })

  it.each(["", "00:00:%%%", "salt:iv"])(
    "clears a signed but malformed encrypted cache payload (%s)",
    async (data) => {
      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data,
      }
      localStorage.setItem(
        PROFILE_CACHE_STORAGE_KEY,
        JSON.stringify({ ...payload, signature: signEnvelope(payload) })
      )
      localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))

      const verify = async () => {
        const { result, unmount } = renderProfile()
        await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
        expect(result.current.user?.id).toBe("-1")
        unmount()
      }
      if (data === "00:00:%%%") {
        await withExpectedConsole("warn", "profile_cache.decryption_failed", verify)
      } else {
        await verify()
      }
    }
  )

  it("clears the complete auth state without broadcasting when logout is local", async () => {
    const { result, updateSessionSigningKey, unmount } = renderProfile(null, {
      value: testUser,
    })
    await waitFor(() => expect(result.current.user?.id).toBe(testUser.id))

    const pending = { ticket: "logout-ticket", methods: ["totp"] } as never
    await act(async () => {
      result.current.updatePendingMfa(pending, { broadcast: false })
    })
    expect(result.current.pendingMfa).toEqual(pending)

    await act(async () => {
      result.current.handleUnauthorized({ broadcast: false, persist: false })
    })

    expect(result.current.user).toBeNull()
    expect(result.current.pendingMfa).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(updateSessionSigningKey).toHaveBeenCalledWith(null)
    unmount()
  })

  it("handles a cookie-backed 401 by revoking local state and settling loading", async () => {
    const unauthorized = { isAxiosError: true, response: { status: 401 } }
    const { result, updateSessionSigningKey, unmount } = renderProfile(null, {
      error: unauthorized,
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBeNull()
    expect(updateSessionSigningKey).toHaveBeenCalledWith(null)
    unmount()
  })

  it("silently settles a cancelled auto-fetch without invoking logout", async () => {
    const errorSpy = vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    const { result, updateSessionSigningKey, unmount } = renderProfile(null, {
      error: { __CANCEL__: true },
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBeNull()
    expect(updateSessionSigningKey).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalledWith("Failed to fetch current user", expect.anything())
    unmount()
  })

  it("broadcasts only real pending-MFA state transitions", async () => {
    const channels: Array<{
      postMessage: ReturnType<typeof vi.fn>
      addEventListener: ReturnType<typeof vi.fn>
      removeEventListener: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
    }> = []
    class FakeBroadcastChannel {
      postMessage = vi.fn()
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      close = vi.fn()

      constructor(_name: string) {
        channels.push(this)
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)

    const { result, unmount } = renderProfile(null)
    await act(async () => {
      await Promise.resolve()
    })
    expect(channels).toHaveLength(1) // the inbound subscription

    const localPending = {
      ticket: "local-only-ticket",
      methods: ["totp"],
    } as never
    await act(async () => {
      result.current.updatePendingMfa(localPending, { broadcast: false })
    })
    expect(result.current.pendingMfa).toEqual(localPending)
    expect(channels.flatMap((channel) => channel.postMessage.mock.calls)).toEqual([])
    await act(async () => {
      result.current.updatePendingMfa(null, { broadcast: false })
    })
    expect(channels.flatMap((channel) => channel.postMessage.mock.calls)).toEqual([])

    await act(async () => {
      result.current.updatePendingMfa(null)
    })
    expect(channels).toHaveLength(1) // null -> null is a no-op

    const pending = { ticket: "mutation-ticket", methods: ["totp"] } as never
    await act(async () => {
      result.current.updatePendingMfa(pending)
    })
    await act(async () => {
      result.current.updatePendingMfa(null)
    })

    const posted = channels.flatMap((channel) => channel.postMessage.mock.calls)
    expect(posted).toEqual([[{ type: "mfa-pending", payload: pending }], [{ type: "mfa-cleared" }]])
    // Every one-shot publisher owns its channel and must release it after the
    // message is queued. The subscription channel is intentionally retained
    // until unmount, so exclude it from this assertion.
    expect(channels.slice(1).every((channel) => channel.close.mock.calls.length === 1)).toBe(true)
    unmount()
  })

  it("honors handleUnauthorized defaults and explicit broadcast/persistence options", async () => {
    const channels: Array<{ postMessage: ReturnType<typeof vi.fn> }> = []
    class FakeBroadcastChannel {
      postMessage = vi.fn()
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      close = vi.fn()

      constructor(_name: string) {
        channels.push(this)
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)

    const { result, queryClient, unmount } = renderProfile(null)
    await act(async () => {
      await Promise.resolve()
    })
    expect(channels).toHaveLength(1)
    const cancelQueriesSpy = vi.spyOn(queryClient, "cancelQueries")
    const clearCachesOnLogoutSpy = vi.spyOn(etagCache, "clearCachesOnLogout")
    const resetEtagCacheSpy = vi.spyOn(apiClient, "resetEtagCache")
    const clearLegacyAccessTokenSpy = vi.spyOn(legacyTokenCleanup, "clearLegacyAccessToken")

    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "stale-cache")
    localStorage.setItem("ecosystem.access.token", "legacy-token")
    const pending = { ticket: "local-pending", methods: ["totp"] } as never
    await act(async () => {
      result.current.updatePendingMfa(pending, { broadcast: false })
    })

    await act(async () => {
      result.current.handleUnauthorized({ broadcast: false, persist: true })
    })

    expect(cancelQueriesSpy).toHaveBeenCalledWith({
      queryKey: currentUserQueryKey,
    })
    expect(clearCachesOnLogoutSpy).toHaveBeenCalledTimes(1)
    expect(resetEtagCacheSpy).toHaveBeenCalledTimes(1)
    expect(clearLegacyAccessTokenSpy).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem("ecosystem.access.token")).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(channels.flatMap((channel) => channel.postMessage.mock.calls)).toEqual([])

    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "stale-cache")
    await act(async () => {
      result.current.handleUnauthorized()
    })

    expect(clearCachesOnLogoutSpy).toHaveBeenCalledTimes(2)
    expect(resetEtagCacheSpy).toHaveBeenCalledTimes(2)
    expect(clearLegacyAccessTokenSpy).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(channels.flatMap((channel) => channel.postMessage.mock.calls)).toEqual([
      [{ type: "unauthorized" }],
    ])
    unmount()
  })

  it("publishes an explicit null to the current-user query after cache deletion", async () => {
    const queryClient = createQueryClient()
    const setQueryDataSpy = vi.spyOn(queryClient, "setQueryData")
    const view = renderProfile(signingKey, {}, queryClient)

    await waitFor(() => expect(view.result.current.loading).toBe(true))
    setQueryDataSpy.mockClear()

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: null,
          storageArea: localStorage,
        })
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => expect(setQueryDataSpy).toHaveBeenCalledTimes(1))
    expect(setQueryDataSpy).toHaveBeenNthCalledWith(1, currentUserQueryKey, null)
    view.unmount()
  })

  it("keeps a committed profile when a canceled transport resolves late", async () => {
    const queryClient = createQueryClient()
    const pendingResponse = deferred<{ data: UserState }>()
    let requestSignal: GenericAbortSignal | undefined
    const profileA = {
      ...testUser,
      id: "late-query-account-a",
      email: "a@example.invalid",
    }
    const profileB = {
      ...testUser,
      id: "committed-query-account-b",
      email: "b@example.invalid",
    }
    vi.spyOn(api, "get").mockImplementation((url, config) => {
      if (url === "/users/me") {
        requestSignal = config?.signal ?? undefined
        // This transport deliberately ignores AbortSignal. Its late response
        // must not survive TanStack's canceled query or replace committed B.
        return pendingResponse.promise as never
      }
      throw new Error(`Unexpected url: ${url}`)
    })
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const signingKeyRef = { current: signingKey } as MutableRefObject<string | null>
    const signingKeyPromiseRef = { current: null } as MutableRefObject<Promise<
      string | null
    > | null>
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const view = renderHook(
      () => useProfileSync(vi.fn(), signingKeyRef, signingKeyPromiseRef, async () => signingKey),
      { wrapper }
    )

    try {
      await waitFor(() => expect(requestSignal).toBeDefined())
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()

      act(() => view.result.current.setUser(profileB))

      expect(requestSignal?.aborted).toBe(true)
      expect(view.result.current.user?.id).toBe(profileB.id)
      expect(queryClient.getQueryData<UserState>(currentUserQueryKey)?.id).toBe(profileB.id)
      await waitFor(async () => {
        await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
          id: profileB.id,
        })
      })

      await act(async () => {
        pendingResponse.resolve({ data: profileA })
        await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      })
      await waitFor(async () => {
        expect(view.result.current.user?.id).toBe(profileB.id)
        expect(queryClient.getQueryData<UserState>(currentUserQueryKey)?.id).toBe(profileB.id)
        await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
          id: profileB.id,
        })
      })
      expect(queryClient.getQueryData<UserState>(currentUserQueryKey)?.id).not.toBe(profileA.id)
    } finally {
      view.unmount()
      await queryClient.cancelQueries()
      queryClient.clear()
    }
  })

  it("retires a running profile request when the same profile is set again", async () => {
    const view = renderProfile()
    const account = { ...testUser, id: "repeated-account" }
    let requestSignal: AbortSignal | undefined
    view.fetchQuery.mockRestore()
    act(() => view.result.current.setUser(account))

    const running = view.queryClient.fetchQuery({
      queryKey: currentUserQueryKey,
      staleTime: 0,
      queryFn: ({ signal }) => {
        requestSignal = signal
        return new Promise<never>(() => undefined)
      },
    })
    act(() => view.result.current.setUser({ ...account }))

    expect(requestSignal?.aborted).toBe(true)
    // Cancellation reverts to the data the replacement published.
    await expect(running).resolves.toMatchObject({ id: account.id })
    view.unmount()
  })

  it("does not publish or persist a suspended profile transition abandoned by unmount", async () => {
    const queryClient = createQueryClient()
    const pendingResponse = deferred<{ data: UserState }>()
    let requestSignal: GenericAbortSignal | undefined
    const abandonedProfile = {
      ...testUser,
      id: "abandoned-transition-account",
    }
    vi.spyOn(api, "get").mockImplementation((url, config) => {
      if (url !== "/users/me") throw new Error(`Unexpected url: ${url}`)
      requestSignal = config?.signal ?? undefined
      return pendingResponse.promise as never
    })
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const storageWrites = vi.spyOn(Storage.prototype, "setItem")
    const queryWrites = vi.spyOn(queryClient, "setQueryData")
    const queryClear = vi.spyOn(queryClient, "clear")
    const signingKeyRef = { current: signingKey } as MutableRefObject<string | null>
    const signingKeyPromiseRef = { current: null } as MutableRefObject<Promise<
      string | null
    > | null>
    const suspend = deferred<void>()
    let suspendedRenderAttempts = 0
    let blocked = true
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Waiting for abandoned transition</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const view = renderHook(
      () => {
        const profile = useProfileSync(
          vi.fn(),
          signingKeyRef,
          signingKeyPromiseRef,
          async () => signingKey
        )
        if (blocked && profile.user?.id === abandonedProfile.id) {
          suspendedRenderAttempts += 1
          throw suspend.promise
        }
        return profile
      },
      { wrapper }
    )

    try {
      await waitFor(() => expect(requestSignal).toBeDefined())
      // Ignore the initial owner synchronization; only the suspended transition is under test.
      queryClear.mockClear()
      const initialAuthUser = useAuthStore.getState().user
      const initialGeneration = localStorage.getItem("ecosystem.session.generation.v1")
      act(() => startTransition(() => view.result.current.setUser(abandonedProfile)))

      expect(suspendedRenderAttempts).toBeGreaterThan(0)
      expect(view.result.current.user?.id).not.toBe(abandonedProfile.id)
      expect(requestSignal?.aborted).toBe(false)
      expect(localStorage.getItem("ecosystem.session.generation.v1")).toBe(initialGeneration)
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
      expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(0)
      expect(queryClear).not.toHaveBeenCalled()
      expect(
        storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
      ).toHaveLength(0)

      // Removing the suspended owner abandons its uncommitted state update.
      // Resolve the suspended render and transport inside act after unmount so
      // React never commits the abandoned profile or reports an external wakeup.
      await act(async () => {
        blocked = false
        view.unmount()
        suspend.resolve()
        await suspend.promise
        pendingResponse.resolve({ data: abandonedProfile })
        await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      })

      expect(queryClear).not.toHaveBeenCalled()
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
      expect(
        storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
      ).toHaveLength(0)
      expect(useAuthStore.getState().user?.id).not.toBe(abandonedProfile.id)
      expect(useAuthStore.getState().user).toBe(initialAuthUser)
    } finally {
      await act(async () => {
        blocked = false
        view.unmount()
        suspend.resolve()
        await suspend.promise
        pendingResponse.resolve({ data: abandonedProfile })
        await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      })
      await queryClient.cancelQueries()
      queryClient.clear()
    }
  })

  it("keeps BroadcastChannel diagnostics generic while retaining the failure context", async () => {
    class ThrowingBroadcastChannel {
      constructor() {
        throw new Error("channel unavailable")
      }
    }
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    vi.stubGlobal("BroadcastChannel", ThrowingBroadcastChannel)

    const { result, unmount } = renderProfile(null)
    await act(async () => {
      await Promise.resolve()
    })
    expect(warningSpy).toHaveBeenCalledWith(
      "Failed to subscribe to profile broadcast channel",
      expect.objectContaining({ error: expect.any(Error) })
    )
    warningSpy.mockClear()

    await act(async () => {
      result.current.updatePendingMfa({
        ticket: "channel-error",
        methods: [],
      } as never)
    })

    expect(warningSpy).toHaveBeenCalledWith(
      "Failed to broadcast profile event",
      expect.objectContaining({ error: expect.any(Error) })
    )
    unmount()
  })

  it("ignores null, primitive, unknown, and payload-less broadcast messages", async () => {
    type MessageListener = (event: MessageEvent<unknown>) => void
    const listeners: MessageListener[] = []
    class DeterministicBroadcastChannel {
      addEventListener = vi.fn((_type: string, listener: EventListener) => {
        listeners.push(listener as MessageListener)
      })
      removeEventListener = vi.fn()
      postMessage = vi.fn()
      close = vi.fn()

      constructor(_name: string) {}

      emit(data: unknown) {
        for (const listener of listeners) {
          listener(new MessageEvent("message", { data }))
        }
      }
    }
    vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)

    const { result, unmount } = renderProfile(null)
    await act(async () => {
      await Promise.resolve()
    })
    const channel = new DeterministicBroadcastChannel("ecosystem.profile.sync")

    await act(async () => {
      channel.emit(null)
      channel.emit(42)
      channel.emit({ noType: true })
      channel.emit({ type: "ignored" })
      channel.emit({ type: "ignored", payload: { ticket: "not-a-challenge" } })
      channel.emit({ type: "mfa-pending" })
      await Promise.resolve()
    })

    expect(result.current.pendingMfa).toBeNull()
    unmount()
  })

  it("does not echo remote profile events back to sibling tabs", async () => {
    type MessageListener = (event: MessageEvent<unknown>) => void
    const listeners: MessageListener[] = []
    const channelNames: string[] = []
    const channels: Array<{
      postMessage: ReturnType<typeof vi.fn>
      addEventListener: ReturnType<typeof vi.fn>
      removeEventListener: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      emit: (data: unknown) => void
    }> = []
    class DeterministicBroadcastChannel {
      postMessage = vi.fn()
      addEventListener = vi.fn((_type: string, listener: EventListener) => {
        listeners.push(listener as MessageListener)
      })
      removeEventListener = vi.fn()
      close = vi.fn()

      constructor(name: string) {
        channelNames.push(name)
        channels.push(this)
      }

      emit(data: unknown) {
        for (const listener of listeners) listener(new MessageEvent("message", { data }))
      }
    }
    vi.stubGlobal("BroadcastChannel", DeterministicBroadcastChannel)

    const { result, unmount } = renderProfile(null)
    await act(async () => {
      await Promise.resolve()
    })
    expect(channels).toHaveLength(1)
    expect(channelNames).toEqual(["ecosystem.profile.sync"])
    const inbound = channels[0]!

    const pending = { ticket: "remote-ticket", methods: ["totp"] } as never
    await act(async () => {
      inbound.emit({ type: "mfa-pending", payload: pending })
      await Promise.resolve()
    })
    expect(result.current.pendingMfa).toEqual(pending)

    await act(async () => {
      inbound.emit({ type: "mfa-cleared" })
      await Promise.resolve()
    })
    expect(result.current.pendingMfa).toBeNull()

    await act(async () => {
      inbound.emit({ type: "unauthorized" })
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.user).toBeNull())

    expect(channels.flatMap((channel) => channel.postMessage.mock.calls)).toEqual([])
    unmount()
  })

  it("treats DEL (0x7f) as ASCII and preserves the cache envelope header", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "\u007f")
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as never)

    await expect(fetchCurrentUser()).resolves.toEqual(testUser)

    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        headers: { "X-Profile-Cache-Envelope": "\u007f" },
        skipRateLimitQueue: true,
      })
    )
  })

  it("rejects the first non-ASCII byte and clears the envelope before requesting", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "\u0080")
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as never)

    await expect(fetchCurrentUser()).resolves.toEqual(testUser)

    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        headers: undefined,
        skipRateLimitQueue: true,
      })
    )
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY)).toBeNull()
  })

  it("does not retry a cached request when an Axios network error has no response", async () => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "cache-envelope")
    const networkError = new AxiosError("network unavailable", "ERR_NETWORK")
    const getSpy = vi.spyOn(api, "get").mockRejectedValue(networkError)

    await expect(fetchCurrentUser()).rejects.toBe(networkError)

    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe("cache-envelope")
  })

  it("does not retry an Axios response error when no cache envelope exists", async () => {
    const responseError = { isAxiosError: true, response: { status: 503 } }
    const getSpy = vi.spyOn(api, "get").mockRejectedValue(responseError)

    await expect(fetchCurrentUser()).rejects.toBe(responseError)

    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["a non-ASCII envelope that cannot be sent", "\u0080cache", "invalid_header"],
    ["an envelope the server rejects", "cache-envelope", "header_rejected"],
  ] as const)("reports %s with its own clear reason", async (_label, envelope, reason) => {
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, envelope)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const getSpy = vi.spyOn(api, "get")
    if (reason === "header_rejected") {
      getSpy.mockRejectedValueOnce(
        new AxiosError("bad envelope", "ERR_BAD_REQUEST", undefined, null, {
          status: 400,
        } as never)
      )
    }
    getSpy.mockResolvedValue({ data: testUser } as never)

    await expect(fetchCurrentUser()).resolves.toEqual(testUser)

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(warningSpy.mock.calls).toEqual([["profile_cache.cleared", { reason }]])
  })

  it("restores a valid encrypted snapshot while the authoritative request is pending", async () => {
    await writeEncryptedEnvelope(snapshot("encrypted-cache-user"))

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() => expect(result.current.user?.id).toBe("encrypted-cache-user"))
    unmount()
  })

  it("imports HMAC verification keys as non-extractable verify-only keys", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("legacy-object-cache-user"),
    }
    writeSignedEnvelope(payload)
    const importKeySpy = vi.spyOn(window.crypto.subtle, "importKey")

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() => expect(result.current.user?.id).toBe("legacy-object-cache-user"))
    await waitFor(() =>
      expect(
        importKeySpy.mock.calls.some((call) => Array.isArray(call[4]) && call[4].includes("verify"))
      ).toBe(true)
    )

    const verifyCall = importKeySpy.mock.calls.find(
      (call) => Array.isArray(call[4]) && call[4].includes("verify")
    )
    expect(verifyCall?.[3]).toBe(false)
    expect(verifyCall?.[4]).toEqual(["verify"])
    unmount()
  })

  it("converts async HMAC crypto failures into invalid-signature cache eviction", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("async-hmac-error-cache-user"),
    }
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const importKeySpy = vi
      .spyOn(window.crypto.subtle, "importKey")
      .mockRejectedValueOnce(new Error("HMAC key import unavailable"))

    const { unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_signature",
      })
    )
    expect(importKeySpy).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    unmount()
  })

  it("returns an explicit false result when async HMAC verification throws", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("direct-hmac-error-user"),
    }
    vi.spyOn(window.crypto.subtle, "importKey").mockRejectedValueOnce(new Error("HMAC unavailable"))

    await expect(verifyHmacAsync(payload, signEnvelope(payload), signingKey)).resolves.toBe(false)
  })

  it("returns true for a valid async HMAC signature while Web Crypto is available", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("direct-hmac-valid-user"),
    }

    await expect(verifyHmacAsync(payload, signEnvelope(payload), signingKey)).resolves.toBe(true)
  })

  it("returns false immediately when async HMAC verification has no Web Crypto", async () => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)

    try {
      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data: snapshot("direct-hmac-no-crypto-user"),
      }

      await expect(verifyHmacAsync(payload, signEnvelope(payload), signingKey)).resolves.toBe(false)
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("does not invoke key derivation after Web Crypto disappears", async () => {
    const originalWindow = globalThis.window
    let subtleReads = 0
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const fakeSubtle = {
      importKey: vi.fn(async () => ({}) as CryptoKey),
      deriveKey: vi.fn(async () => ({}) as CryptoKey),
    } as unknown as SubtleCrypto
    const fakeWindow = {
      crypto: {
        get subtle() {
          subtleReads += 1
          return (subtleReads <= 4 ? fakeSubtle : undefined) as SubtleCrypto
        },
        getRandomValues: (bytes: Uint8Array) => bytes,
      },
    } as unknown as Window
    vi.stubGlobal("window", fakeWindow)

    try {
      await expect(encryptData(snapshot("derive-guard-user"), signingKey)).resolves.toBeNull()
      expect(subtleReads).toBe(5)
      expect(fakeSubtle.importKey).toHaveBeenCalledTimes(1)
      expect(fakeSubtle.deriveKey).not.toHaveBeenCalled()
      expect(consoleErrorSpy).not.toHaveBeenCalledWith("Encryption failed", expect.anything())
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("preserves encrypted key material when parsing odd-length hex segments", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "abc:def:AA==",
    }
    writeSignedEnvelope(payload)
    const deriveKeySpy = vi
      .spyOn(window.crypto.subtle, "deriveKey")
      .mockResolvedValue({} as CryptoKey)
    const decryptSpy = vi
      .spyOn(window.crypto.subtle, "decrypt")
      .mockResolvedValue(
        new TextEncoder().encode(JSON.stringify(snapshot("parsed-hex-user"))).buffer
      )

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() => expect(result.current.user?.id).toBe("parsed-hex-user"))
    const algorithm = deriveKeySpy.mock.calls[0]?.[0] as unknown as {
      salt: Uint8Array
    }
    expect(Array.from(algorithm.salt)).toEqual([0xab, 0x0c])
    expect(deriveKeySpy.mock.calls[0]?.[3]).toBe(false)
    const decryptAlgorithm = decryptSpy.mock.calls[0]?.[0] as unknown as {
      iv: Uint8Array
    }
    expect(Array.from(decryptAlgorithm.iv)).toEqual([0xde, 0x0f])
    unmount()
  })

  it("fails closed when encrypted cache key material cannot be imported", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "000102:030405:AA==",
    }
    writeSignedEnvelope(payload)
    const originalImportKey = window.crypto.subtle.importKey.bind(window.crypto.subtle)
    const importKeySpy = vi.spyOn(window.crypto.subtle, "importKey")
    importKeySpy.mockImplementationOnce((...args) => originalImportKey(...args))
    importKeySpy.mockResolvedValueOnce(null as never)
    const deriveKeySpy = vi.spyOn(window.crypto.subtle, "deriveKey")
    const decryptSpy = vi.spyOn(window.crypto.subtle, "decrypt")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(result.current.user?.id).not.toBe("parsed-hex-user")
    expect(deriveKeySpy).not.toHaveBeenCalled()
    expect(decryptSpy).not.toHaveBeenCalled()
    unmount()
  })

  it("does not decrypt when encrypted cache key derivation fails", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "000102:030405:AA==",
    }
    writeSignedEnvelope(payload)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue(null as never)
    const decryptSpy = vi
      .spyOn(window.crypto.subtle, "decrypt")
      .mockResolvedValue(
        new TextEncoder().encode(JSON.stringify(snapshot("derived-key-user"))).buffer
      )
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(result.current.user?.id).not.toBe("derived-key-user")
    expect(decryptSpy).not.toHaveBeenCalled()
    unmount()
  })

  it("keeps the encryption failure diagnostic error payload intact", async () => {
    const encryptionError = new Error("encryption primitive unavailable")
    vi.spyOn(window.crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "deriveKey").mockResolvedValue({} as CryptoKey)
    vi.spyOn(window.crypto.subtle, "encrypt").mockRejectedValue(encryptionError)
    const errorSpy = vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    await expect(encryptData(snapshot("encryption-error-user"), signingKey)).resolves.toBeNull()

    expect(errorSpy).toHaveBeenCalledWith("Encryption failed", {
      error: encryptionError,
    })
  })

  it("performs encryption when Web Crypto is available", async () => {
    const encrypted = await encryptData(snapshot("direct-encryption-user"), signingKey)

    expect(encrypted).toEqual(expect.any(String))
    expect(encrypted?.split(":")).toHaveLength(3)
  })

  it("keeps encrypted salt and IV hex segments fixed-width for low random bytes", async () => {
    vi.spyOn(window.crypto, "getRandomValues").mockImplementation((array) => {
      if (array instanceof Uint8Array) array.fill(0)
      return array
    })

    const encrypted = await encryptData(snapshot("fixed-width-encryption-user"), signingKey)
    const [saltHex, ivHex] = encrypted?.split(":") ?? []

    expect(saltHex).toBe("00".repeat(16))
    expect(ivHex).toBe("00".repeat(12))
  })

  it("performs decryption when Web Crypto is available", async () => {
    const encrypted = await encryptData(snapshot("direct-decryption-user"), signingKey)
    expect(encrypted).toEqual(expect.any(String))

    await expect(decryptData(encrypted as string, signingKey)).resolves.toMatchObject({
      id: "direct-decryption-user",
    })
  })

  it("does not emit an encryption error when Web Crypto is unavailable", async () => {
    const errorSpy = vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    let subtleReads = 0
    vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      subtleReads += 1
      return undefined as unknown as SubtleCrypto
    })

    await expect(encryptData(snapshot("no-encryption-crypto-user"), signingKey)).resolves.toBeNull()

    expect(subtleReads).toBe(1)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it("returns null without parsing when Web Crypto is unavailable for decryption", async () => {
    const splitSpy = vi.spyOn(String.prototype, "split")
    vi.spyOn(window.crypto, "subtle", "get").mockReturnValue(undefined as unknown as SubtleCrypto)

    await expect(decryptData("aa:bb:ZmFr", signingKey)).resolves.toBeNull()

    expect(splitSpy).not.toHaveBeenCalledWith(":")
  })

  it("does not emit an encryption error when Web Crypto disappears before derivation", async () => {
    const originalSubtle = window.crypto.subtle
    let subtleReads = 0
    const errorSpy = vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      subtleReads += 1
      return (subtleReads <= 2 ? originalSubtle : undefined) as SubtleCrypto
    })

    await expect(
      encryptData(snapshot("derive-crypto-unavailable-user"), signingKey)
    ).resolves.toBeNull()

    expect(subtleReads).toBeGreaterThanOrEqual(3)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it("rejects an encrypted payload with extra segments before importing its key", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "aa:bb:ZmFr:extra",
    }
    writeSignedEnvelope(payload)
    const importKeySpy = vi.spyOn(window.crypto.subtle, "importKey")

    const { unmount } = renderProfile(signingKey)

    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    // The one import belongs to HMAC envelope verification. A malformed
    // encrypted payload must not proceed to PBKDF2 key import.
    expect(importKeySpy).toHaveBeenCalledTimes(1)
    unmount()
  })

  it("short-circuits encrypted-cache parsing when Web Crypto is unavailable", async () => {
    const payload = await writeEncryptedEnvelope(snapshot("no-crypto-cache-user"))
    const splitSpy = vi.spyOn(String.prototype, "split")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const originalSubtle = window.crypto.subtle
    let subtleReads = 0
    vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      subtleReads += 1
      return (subtleReads === 1 ? originalSubtle : undefined) as SubtleCrypto
    })

    const { unmount } = renderProfile(signingKey)

    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    // One read verifies the HMAC envelope; the second is the decrypt guard.
    // No parser/import work is allowed after that guard returns null.
    expect(subtleReads).toBe(2)
    expect(splitSpy.mock.instances.some((instance) => instance === payload.data)).toBe(false)
    expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.decryption_failed")
    unmount()
  })

  it("fails closed when async HMAC verification has no Web Crypto", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("no-hmac-crypto-cache-user"),
    }
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    vi.spyOn(window.crypto, "subtle", "get").mockReturnValue(undefined as unknown as SubtleCrypto)

    const { unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_signature",
      })
    )
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    unmount()
  })

  it("keeps crypto loss at key derivation on the invalid-data path without a decryption diagnostic", async () => {
    await writeEncryptedEnvelope(snapshot("derive-crypto-loss-user"))
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const originalSubtle = window.crypto.subtle
    let subtleReads = 0
    vi.spyOn(window.crypto, "subtle", "get").mockImplementation(() => {
      subtleReads += 1
      return (subtleReads <= 3 ? originalSubtle : undefined) as SubtleCrypto
    })

    const { unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.decryption_failed")
    expect(subtleReads).toBeGreaterThanOrEqual(4)
    unmount()
  })

  it.each([":bb:ZmFr", "aa::ZmFr"])(
    "does not derive or decrypt when an encrypted cache segment is empty (%s)",
    async (data) => {
      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data,
      }
      writeSignedEnvelope(payload)
      const deriveKeySpy = vi.spyOn(window.crypto.subtle, "deriveKey")
      const decryptSpy = vi.spyOn(window.crypto.subtle, "decrypt")
      const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

      const { unmount } = renderProfile(signingKey)

      await waitFor(() =>
        expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
          reason: "invalid_data",
        })
      )
      expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.decryption_failed")
      expect(deriveKeySpy).not.toHaveBeenCalled()
      expect(decryptSpy).not.toHaveBeenCalled()
      unmount()
    }
  )

  it("clears cache through the no-key path without attempting cryptography", async () => {
    await writeEncryptedEnvelope(snapshot("no-key-cache-user"))
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const importKeySpy = vi.spyOn(window.crypto.subtle, "importKey")

    const { unmount } = renderProfile(null)
    await act(async () => {
      await Promise.resolve()
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          storageArea: localStorage,
        })
      )
    })

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "missing_signing_key",
      })
    )
    expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.cleared", {
      reason: "parse_error",
    })
    expect(importKeySpy).not.toHaveBeenCalled()
    unmount()
  })

  it("evicts a stale signed envelope before restoring its snapshot", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION - 1,
      expiresAt: Date.now() + 60_000,
      data: snapshot("stale-cache-user"),
    }
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "version_mismatch",
      })
    )
    expect(result.current.user?.id).not.toBe("stale-cache-user")
    unmount()
  })

  it("rejects a validly signed encrypted envelope with a non-numeric expiry", async () => {
    const encrypted = await encryptData(snapshot("invalid-expiry-user"), signingKey)
    expect(encrypted).toEqual(expect.any(String))
    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: String(Date.now() + 60_000),
      data: encrypted as string,
    } as unknown as CacheSignaturePayload
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(result.current.user?.id).not.toBe("invalid-expiry-user")
    unmount()
  })

  it("rejects a non-string signature before Web Crypto verification", async () => {
    const encrypted = await encryptData(snapshot("invalid-signature-type-user"), signingKey)
    expect(encrypted).toEqual(expect.any(String))
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: encrypted as string,
    }
    writeSignedEnvelope(payload, 123 as unknown as string)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const importKeySpy = vi.spyOn(window.crypto.subtle, "importKey")

    const { unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(importKeySpy).not.toHaveBeenCalled()
    unmount()
  })

  it("reports the exact expiry reason when a cache reaches its boundary", async () => {
    const now = 1_800_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(now)
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: now,
      data: snapshot("expired-cache-user"),
    }
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "expired",
      })
    )
    unmount()
  })

  it("reports the exact invalid-signature reason for a tampered envelope", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("tampered-cache-user"),
    }
    writeSignedEnvelope(payload, "tampered")
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_signature",
      })
    )
    expect(result.current.user).toBeNull()
    unmount()
  })

  it("rejects same-length signature tampering before restoring a cache placeholder", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("same-length-tampered-user"),
    }
    const validSignature = signEnvelope(payload)
    const tamperedSignature = `${validSignature[0] === "A" ? "B" : "A"}${validSignature.slice(1)}`
    writeSignedEnvelope(payload, tamperedSignature)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    expect(result.current.user).toBeNull()
    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_signature",
      })
    )
    expect(result.current.user).toBeNull()
    unmount()
  })

  it("rejects signatures whose length differs despite an otherwise valid prefix", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("length-mismatch-cache-user"),
    }
    const validSignature = signEnvelope(payload)
    writeSignedEnvelope(payload, `${validSignature}A`)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_signature",
      })
    )
    expect(result.current.user).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    unmount()
  })

  it("bounds the constant-time signature comparison to both string lengths", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("bounded-signature-cache-user"),
    }
    const validSignature = signEnvelope(payload)
    writeSignedEnvelope(payload, validSignature)
    const originalCharCodeAt = String.prototype.charCodeAt
    const observedIndexes: number[] = []
    const charCodeAtSpy = vi.spyOn(String.prototype, "charCodeAt").mockImplementation(function (
      this: string,
      index: number
    ) {
      if (String(this) === validSignature) {
        if (index < 0 || index >= validSignature.length) {
          throw new Error(`signature comparison escaped bounds at ${index}`)
        }
        observedIndexes.push(index)
      }
      return originalCharCodeAt.call(this, index)
    })

    const { result, unmount } = renderProfile(signingKey)

    expect(result.current.user?.id).toBe("bounded-signature-cache-user")
    expect(charCodeAtSpy).toHaveBeenCalled()
    expect(observedIndexes).toHaveLength(validSignature.length * 2)
    expect(observedIndexes).toEqual(
      expect.arrayContaining(Array.from({ length: validSignature.length }, (_, index) => index))
    )
    unmount()
  })

  it("rejects an encrypted snapshot whose decrypted id is not a string", async () => {
    const invalidSnapshot = {
      ...snapshot("invalid-decrypted-id"),
      id: 42,
    } as unknown as CachedUserSnapshot
    await writeEncryptedEnvelope(invalidSnapshot)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(result.current.user?.id).not.toBe(42)
    unmount()
  })

  it("rejects a truthy primitive received through cross-tab cache sync", async () => {
    const { result, unmount } = renderProfile(signingKey)
    await act(async () => {
      await Promise.resolve()
    })

    const payload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: 42,
    } as unknown as CacheSignaturePayload
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const serialized = JSON.stringify({
      ...payload,
      signature: signEnvelope(payload),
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

    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_data",
      })
    )
    expect(result.current.user).toBeNull()
    unmount()
  })

  it("fails closed when synchronous signature verification throws", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("sync-verifier-error-user"),
    }
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(() => {
      throw new Error("encoder unavailable")
    })

    const { result, unmount } = renderProfile(signingKey)

    expect(result.current.user).toBeNull()
    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith("profile_cache.cleared", {
        reason: "invalid_signature",
      })
    )
    expect(warningSpy).not.toHaveBeenCalledWith("profile_cache.cleared", {
      reason: "parse_error",
    })
    unmount()
  })

  it("keeps cache recovery alive when the decryption diagnostic logger throws", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: "00:00:%%%",
    }
    writeSignedEnvelope(payload)
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation((...args: unknown[]) => {
      if (args[0] === "profile_cache.decryption_failed") {
        throw new Error("diagnostic sink unavailable")
      }
    })

    const { result, unmount } = renderProfile(signingKey)

    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    // The synchronous bootstrap intentionally keeps the encrypted-cache
    // placeholder while async decryption invalidates and clears the payload.
    expect(result.current.user?.id).toBe("-1")
    expect(warningSpy).toHaveBeenCalledWith("profile_cache.decryption_failed")
    unmount()
  })

  it("keeps auth bootstrap alive when the signature diagnostic logger throws", async () => {
    const payload: CacheSignaturePayload = {
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("sync-verifier-logger-error-user"),
    }
    writeSignedEnvelope(payload)
    vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(() => {
      throw new Error("encoder unavailable")
    })
    const warningSpy = vi.spyOn(logger, "logWarning").mockImplementation((...args: unknown[]) => {
      if (args[0] === "profile_cache.signature_verification_failed") {
        throw new Error("diagnostic sink unavailable")
      }
    })

    const { result, unmount } = renderProfile(signingKey)

    expect(result.current.user).toBeNull()
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull())
    expect(warningSpy).toHaveBeenCalledWith("profile_cache.signature_verification_failed")
    unmount()
  })
})

describe("profile effect lifecycle ownership", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    acceptBrowserSessionGeneration()
    lifecycleWork = createLifecycleWork()
    trackLifecycleCrypto(lifecycleWork)
  })

  afterEach(async () => {
    const work = lifecycleWork!
    const failures: unknown[] = []
    const attempt = (action: () => void) => {
      try {
        action()
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      for (const dispose of work.disposers) {
        try {
          await dispose()
        } catch (error) {
          failures.push(error)
        }
      }
      for (const release of work.releases) attempt(release)
      await act(async () => {
        let drained = 0
        while (drained < work.operations.length) {
          const batch = work.operations.slice(drained)
          drained = work.operations.length
          for (const outcome of await Promise.all(batch)) {
            if (outcome.status === "rejected") failures.push(outcome.reason)
          }
        }
      })
    } finally {
      lifecycleWork = undefined
      attempt(() => vi.restoreAllMocks())
      attempt(() => vi.unstubAllGlobals())
      attempt(() => localStorage.clear())
      attempt(() => sessionStorage.clear())
      attempt(acceptBrowserSessionGeneration)
    }
    if (failures.length) throw new AggregateError(failures, "Profile lifecycle cleanup failed")
  })

  it("keeps the replacement initializer's profile when the previous effect finishes later", async () => {
    await writeEncryptedEnvelope({
      ...snapshot(),
      full_name: "Previous initializer",
    })
    const previous = pauseNextCryptoResult("decrypt")
    const view = renderProfileLifecycle()
    await act(async () => {
      await previous.started
    })

    await writeEncryptedEnvelope({
      ...snapshot(),
      full_name: "Current initializer",
    })
    const current = pauseNextCryptoResult("decrypt")
    view.rerender({ ...view.props, signingKeyRef: { current: signingKey } })
    await act(async () => {
      await current.started
    })
    await act(current.finish)
    expect(view.result.current.user?.full_name).toBe("Current initializer")

    await act(previous.finish)
    expect(view.result.current.user?.full_name).toBe("Current initializer")
    expect(useAuthStore.getState().user?.full_name).toBe("Current initializer")
    await view.dispose()
  })

  it("keeps the committed account when a suspended update resumes during cache restoration", async () => {
    const firstProfile = snapshot("account-a")
    const nextProfile = {
      ...testUser,
      id: "account-b",
      full_name: "Account B",
    }
    writeSignedEnvelope({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: firstProfile,
    })
    const queryClient = createQueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const verification = vi.spyOn(window.crypto.subtle, "verify")
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const initialKeyRef = { current: signingKey } as MutableRefObject<string | null>
    const updateKey = (key: string | null) => {
      initialKeyRef.current = key
    }
    const ensureKey = async () => initialKeyRef.current
    const suspend = deferred<void>()
    let blocked = true
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Waiting for account</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const view = renderHook(
      ({ keyRef }) => {
        const profile = useProfileSync(updateKey, keyRef, promiseRef, ensureKey)
        if (blocked && profile.user?.id === nextProfile.id) throw suspend.promise
        return profile
      },
      { initialProps: { keyRef: initialKeyRef }, wrapper }
    )
    onTestFinished(async () => {
      await act(async () => {
        blocked = false
        view.unmount()
        suspend.resolve()
        await suspend.promise
      })
      queryClient.clear()
    })
    await act(async () => {
      await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      await Promise.allSettled(verification.mock.results.map((result) => result.value))
    })
    expect(view.result.current.user?.id).toBe(firstProfile.id)

    // Model another tab rotating the origin generation without this tab yet
    // accepting it. A suspended profile update must not accept that session.
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "accepted-generation", hash: null })
    )
    acceptBrowserSessionGeneration()
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "pending-generation", hash: null })
    )
    await writeEncryptedEnvelope(firstProfile)
    const beforeTransitionStorage = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    const pbkdfImportsBefore = lifecycleWork!.keyImports.filter((name) => name === "PBKDF2").length
    const queryClear = vi.spyOn(queryClient, "clear")
    const queryWrites = vi.spyOn(queryClient, "setQueryData")
    const storageWrites = vi.spyOn(Storage.prototype, "setItem")
    const firstWrite = pauseNextCryptoResult("encrypt")
    act(() => {
      startTransition(() => view.result.current.setUser(nextProfile))
    })
    expect(view.result.current.user?.id).toBe(firstProfile.id)
    expect(firstWrite.getInvocationCount()).toBe(0)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore
    )
    expect(queryClear).not.toHaveBeenCalled()
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(0)
    expect(hasStaleBrowserSessionBinding()).toBe(true)

    // A dependency update commits while the account transition is suspended.
    // Its initializer starts reading the previous account's browser snapshot.
    const cachedRead = pauseNextCryptoResult("decrypt")
    view.rerender({ keyRef: { current: signingKey } })
    await act(async () => {
      await cachedRead.started
    })
    expect(view.result.current.user?.id).toBe(firstProfile.id)
    expect(firstWrite.getInvocationCount()).toBe(0)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore + 1
    )
    expect(queryClear).toHaveBeenCalledTimes(1)
    const ownerRetirementWrites = queryWrites.mock.calls.filter(
      ([key]) => key === currentUserQueryKey
    )
    expect(ownerRetirementWrites).toHaveLength(1)
    expect(ownerRetirementWrites[0]?.[1]).toBeNull()
    expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull()
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(0)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(beforeTransitionStorage)
    expect(hasStaleBrowserSessionBinding()).toBe(true)

    await act(async () => {
      blocked = false
      suspend.resolve()
      await suspend.promise
    })
    expect(view.result.current.user?.id).toBe(nextProfile.id)
    await act(async () => {
      await firstWrite.started
    })
    expect(firstWrite.getInvocationCount()).toBe(1)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore + 2
    )
    expect(hasStaleBrowserSessionBinding()).toBe(false)
    await act(firstWrite.finish)
    await act(cachedRead.finish)

    expect(view.result.current.user?.id).toBe(nextProfile.id)
    expect(useAuthStore.getState().user?.id).toBe(nextProfile.id)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(1)
    await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
      id: nextProfile.id,
    })
    view.unmount()
    queryClient.clear()
  })

  it("keeps a rebased account switch consistent after a changed same-owner cache restore", async () => {
    const initialProfile = snapshot("revision-race-account-a")
    const refreshedSnapshot = {
      ...initialProfile,
      full_name: "Account A refreshed from cache",
    }
    const nextProfile = {
      ...testUser,
      id: "revision-race-account-b",
      full_name: "Account B committed",
    }
    writeSignedEnvelope({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: initialProfile,
    })

    const queryClient = createQueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const verification = vi.spyOn(window.crypto.subtle, "verify")
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const keyRef = { current: signingKey } as MutableRefObject<string | null>
    const suspend = deferred<void>()
    let blocked = true
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Waiting for account switch</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const updateSessionSigningKey = vi.fn()
    const view = renderHook(
      () => {
        const profile = useProfileSync(
          updateSessionSigningKey,
          keyRef,
          promiseRef,
          async () => signingKey
        )
        if (blocked && profile.user?.id === nextProfile.id) {
          throw suspend.promise
        }
        return profile
      },
      { wrapper }
    )
    let disposed = false
    lifecycleWork!.disposers.push(async () => {
      if (disposed) return
      disposed = true
      await act(async () => {
        blocked = false
        view.unmount()
        suspend.resolve()
        await suspend.promise
      })
      await queryClient.cancelQueries()
      queryClient.clear()
    })

    await act(async () => {
      await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      await Promise.allSettled(verification.mock.results.map((result) => result.value))
    })
    const initialUser = view.result.current.user
    if (!initialUser) throw new Error("Expected the initial account to be committed")

    await act(async () => {
      view.result.current.setUser({ ...initialUser, full_name: "Account A committed" })
    })
    await waitFor(() => expect(useAuthStore.getState().user?.full_name).toBe("Account A committed"))
    expect(getQueryCacheIdentity()).toBe(initialProfile.id)

    await writeEncryptedEnvelope(refreshedSnapshot)
    const cacheRead = pauseNextCryptoResult("decrypt")
    act(() => startTransition(() => view.result.current.setUser(nextProfile)))
    expect(view.result.current.user?.id).toBe(initialProfile.id)

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: localStorage.getItem(PROFILE_CACHE_STORAGE_KEY),
          storageArea: localStorage,
        })
      )
      await cacheRead.started
    })
    expect(view.result.current.user?.full_name).toBe("Account A committed")

    await act(cacheRead.finish)
    await waitFor(() =>
      expect(view.result.current.user?.full_name).toBe(refreshedSnapshot.full_name)
    )
    expect(view.result.current.user?.id).toBe(initialProfile.id)
    expect(queryClient.getQueryData<UserState>(currentUserQueryKey)).toMatchObject({
      id: initialProfile.id,
      full_name: refreshedSnapshot.full_name,
    })

    await act(async () => {
      blocked = false
      suspend.resolve()
      await suspend.promise
    })
    await waitFor(() => expect(view.result.current.user?.id).toBe(nextProfile.id))
    await waitFor(() => expect(useAuthStore.getState().user?.id).toBe(nextProfile.id))

    expect(view.result.current.user).toMatchObject(nextProfile)
    expect(useAuthStore.getState().user).toMatchObject(nextProfile)
    expect(getQueryCacheIdentity()).toBe(nextProfile.id)
    expect(queryClient.getQueryData<UserState>(currentUserQueryKey)).toMatchObject(nextProfile)
    await waitFor(async () => {
      const restored = await readCachedUserAsync(signingKey)
      expect(restored).toMatchObject({
        id: nextProfile.id,
        full_name: nextProfile.full_name,
        group_id: nextProfile.group_id ?? null,
        avatar_url: nextProfile.avatar_url ?? null,
        cover_url: nextProfile.cover_url ?? null,
        preferences: nextProfile.preferences ?? null,
        is_active: false,
        mfa_required: Boolean(nextProfile.mfa_required),
        mfa_default_method: nextProfile.mfa_default_method ?? null,
        mfa_last_verified_at: nextProfile.mfa_last_verified_at ?? null,
        totp_enrollments: nextProfile.totp_enrollments ?? [],
      })
      expect(restored?.email).toBe("")
      expect(restored?.role).toBe("student")
      expect(restored?.profile_detail).toBeUndefined()
      expect(restored?.education_path).toBeUndefined()
    })
  })

  it("preserves an urgent update when a suspended profile transition rebases", async () => {
    const initialProfile = snapshot("account-s")
    const transitionProfile = {
      ...testUser,
      id: "account-a",
      full_name: "Account A transition",
    }
    const urgentProfile = {
      ...testUser,
      id: "account-b",
      group_id: "group-urgent",
    }
    const finalProfile = {
      id: "account-b",
      full_name: "Account A transition",
      group_id: "group-urgent",
    }
    writeSignedEnvelope({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: initialProfile,
    })
    const queryClient = createQueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const verification = vi.spyOn(window.crypto.subtle, "verify")
    const signingKeyRef = { current: signingKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const ensureKey = async () => signingKeyRef.current
    const suspend = deferred<void>()
    let blocked = true
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Waiting for transition</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const view = renderHook(
      () => {
        const profile = useProfileSync(() => undefined, signingKeyRef, promiseRef, ensureKey)
        if (blocked && profile.user?.full_name === transitionProfile.full_name)
          throw suspend.promise
        return profile
      },
      { wrapper }
    )
    onTestFinished(async () => {
      await act(async () => {
        blocked = false
        view.unmount()
        suspend.resolve()
        await suspend.promise
      })
      queryClient.clear()
    })
    await act(async () => {
      await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      await Promise.allSettled(verification.mock.results.map((result) => result.value))
    })
    const committedInitialUser = view.result.current.user
    if (committedInitialUser === null) {
      throw new Error("Expected the initial profile to be committed before the transition")
    }
    expect(committedInitialUser.id).toBe(initialProfile.id)
    await writeEncryptedEnvelope(initialProfile)
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "accepted-generation", hash: null })
    )
    acceptBrowserSessionGeneration()
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "pending-generation", hash: null })
    )
    const storageWrites = vi.spyOn(Storage.prototype, "setItem")
    const queryWrites = vi.spyOn(queryClient, "setQueryData")
    const queryClear = vi.spyOn(queryClient, "clear")
    const pbkdfImportsBefore = lifecycleWork!.keyImports.filter((name) => name === "PBKDF2").length
    const transitionWrite = pauseNextCryptoResult("encrypt")

    act(() => {
      startTransition(() =>
        view.result.current.setUser((previous) => ({
          ...previous,
          ...transitionProfile,
        }))
      )
    })
    expect(view.result.current.user).toEqual(committedInitialUser)
    expect(transitionWrite.getInvocationCount()).toBe(0)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore
    )
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    expect(queryClear).not.toHaveBeenCalled()
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(0)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(0)

    act(() =>
      view.result.current.setUser((previous) => ({
        ...(previous ?? committedInitialUser),
        id: urgentProfile.id,
        group_id: urgentProfile.group_id,
      }))
    )
    expect(view.result.current.user).toMatchObject({
      id: urgentProfile.id,
      full_name: committedInitialUser.full_name,
      group_id: "group-urgent",
    })
    await act(async () => {
      await transitionWrite.started
    })
    expect(transitionWrite.getInvocationCount()).toBe(1)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore + 1
    )
    expect(hasStaleBrowserSessionBinding()).toBe(false)
    expect(queryClear).toHaveBeenCalledTimes(1)
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(1)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(0)
    const beforeAcceptedCacheCommit = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)

    const rebasedWrite = pauseNextCryptoResult("encrypt")
    await act(async () => {
      blocked = false
      suspend.resolve()
      await suspend.promise
    })
    expect(view.result.current.user).toMatchObject(finalProfile)
    expect(queryClient.getQueryData(currentUserQueryKey)).toMatchObject(finalProfile)
    await act(async () => {
      await rebasedWrite.started
    })
    expect(rebasedWrite.getInvocationCount()).toBe(1)
    expect(transitionWrite.getInvocationCount()).toBe(1)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(beforeAcceptedCacheCommit)

    // The newer rebased commit completes first. The earlier same-revision write
    // must then be discarded rather than replacing its final merged snapshot.
    await act(rebasedWrite.finish)
    const committedStorage = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    expect(committedStorage).not.toBe(beforeAcceptedCacheCommit)
    await act(transitionWrite.finish)
    await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject(finalProfile)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(committedStorage)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(1)
    expect(queryClear).toHaveBeenCalledTimes(1)
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(2)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore + 3
    )
    view.unmount()
    queryClient.clear()
  })

  it("does not persist a stale suspended revision after an urgent profile replacement", async () => {
    const initialProfile = snapshot("account-s")
    const staleProfile = {
      ...testUser,
      id: "account-a",
      full_name: "Stale account A",
    }
    const urgentProfile = {
      ...testUser,
      id: "account-b",
      full_name: "Current account B",
    }
    writeSignedEnvelope({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: initialProfile,
    })
    const queryClient = createQueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery")
    const verification = vi.spyOn(window.crypto.subtle, "verify")
    const signingKeyRef = { current: signingKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const ensureKey = async () => signingKeyRef.current
    const suspend = deferred<void>()
    let blocked = true
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Waiting for stale revision</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const view = renderHook(
      () => {
        const profile = useProfileSync(() => undefined, signingKeyRef, promiseRef, ensureKey)
        if (blocked && profile.user?.id === staleProfile.id) throw suspend.promise
        return profile
      },
      { wrapper }
    )
    onTestFinished(async () => {
      await act(async () => {
        blocked = false
        view.unmount()
        suspend.resolve()
        await suspend.promise
      })
      queryClient.clear()
    })
    await act(async () => {
      await Promise.allSettled(fetchQuery.mock.results.map((result) => result.value))
      await Promise.allSettled(verification.mock.results.map((result) => result.value))
    })
    expect(view.result.current.user?.id).toBe(initialProfile.id)
    await writeEncryptedEnvelope(initialProfile)
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "accepted-generation", hash: null })
    )
    acceptBrowserSessionGeneration()
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "pending-generation", hash: null })
    )
    const storageWrites = vi.spyOn(Storage.prototype, "setItem")
    const queryWrites = vi.spyOn(queryClient, "setQueryData")
    const queryClear = vi.spyOn(queryClient, "clear")
    const pbkdfImportsBefore = lifecycleWork!.keyImports.filter((name) => name === "PBKDF2").length
    const urgentWrite = pauseNextCryptoResult("encrypt")

    act(() => {
      startTransition(() => view.result.current.setUser(staleProfile))
    })
    expect(view.result.current.user?.id).toBe(initialProfile.id)
    expect(queryClear).not.toHaveBeenCalled()
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(0)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(0)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore
    )
    expect(hasStaleBrowserSessionBinding()).toBe(true)

    act(() => view.result.current.setUser(urgentProfile))
    expect(view.result.current.user?.id).toBe(urgentProfile.id)
    await act(async () => {
      await urgentWrite.started
    })
    expect(urgentWrite.getInvocationCount()).toBe(1)
    expect(queryClear).toHaveBeenCalledTimes(1)
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(1)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsBefore + 1
    )
    expect(hasStaleBrowserSessionBinding()).toBe(false)
    await act(urgentWrite.finish)
    const committedStorage = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
      id: urgentProfile.id,
    })
    const pbkdfImportsAfterCommittedRead = lifecycleWork!.keyImports.filter(
      (name) => name === "PBKDF2"
    ).length
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(1)

    await act(async () => {
      blocked = false
      suspend.resolve()
      await suspend.promise
    })
    expect(view.result.current.user).toMatchObject(urgentProfile)
    expect(queryClient.getQueryData(currentUserQueryKey)).toMatchObject(urgentProfile)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(committedStorage)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(1)
    expect(queryClear).toHaveBeenCalledTimes(1)
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(1)
    expect(lifecycleWork!.keyImports.filter((name) => name === "PBKDF2")).toHaveLength(
      pbkdfImportsAfterCommittedRead
    )
    view.unmount()
    queryClient.clear()
  })

  it("runs profile side effects once when StrictMode replays the functional updater", async () => {
    const queryClient = createQueryClient()
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery").mockResolvedValue(testUser as never)
    const signingKeyRef = { current: signingKey } as MutableRefObject<string | null>
    const promiseRef = { current: null } as MutableRefObject<Promise<string | null> | null>
    const ensureKey = async () => signingKeyRef.current
    const wrapper = ({ children }: PropsWithChildren) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </StrictMode>
    )
    const view = renderHook(
      () => useProfileSync(() => undefined, signingKeyRef, promiseRef, ensureKey),
      { wrapper }
    )
    await waitFor(() => expect(view.result.current.user?.id).toBe(testUser.id))
    await waitFor(async () => {
      expect(await readCachedUserAsync(signingKey)).toMatchObject({
        id: testUser.id,
      })
    })
    expect(fetchQuery).toHaveBeenCalledOnce()
    const storageWrites = vi.spyOn(Storage.prototype, "setItem")
    const queryWrites = vi.spyOn(queryClient, "setQueryData")
    const strictProfile = { ...testUser, full_name: "Committed once" }
    const updateProfile = vi.fn((previous: UserState) => ({
      ...previous!,
      full_name: strictProfile.full_name,
    }))

    act(() => view.result.current.setUser(updateProfile))
    await waitFor(async () => {
      expect(await readCachedUserAsync(signingKey)).toMatchObject({
        full_name: strictProfile.full_name,
      })
    })

    expect(updateProfile).toHaveBeenCalledTimes(2)
    expect(view.result.current.user).toEqual(strictProfile)
    expect(queryWrites.mock.calls.filter(([key]) => key === currentUserQueryKey)).toHaveLength(1)
    expect(
      storageWrites.mock.calls.filter(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    ).toHaveLength(1)
    view.unmount()
    queryClient.clear()
  })

  it.each(["signing key", "browser generation"] as const)(
    "does not restore an initial cache after its %s changes during decryption",
    async (transition) => {
      await writeEncryptedEnvelope(snapshot("outgoing-profile"))
      const serialized = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
      const paused = pauseNextCryptoResult("decrypt")
      const view = renderProfileLifecycle()
      await act(async () => {
        await paused.started
      })
      const initialUser = view.result.current.user

      if (transition === "signing key") view.props.signingKeyRef.current = "replacement-key"
      else rotateBrowserSession()
      await act(paused.finish)

      expect(view.result.current.user).toBe(initialUser)
      expect(useAuthStore.getState().user).toBe(initialUser)
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(serialized)
      await view.dispose()
    }
  )

  it("keeps a local same-account edit when initial cache verification completes later", async () => {
    writeSignedEnvelope({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: { ...snapshot(testUser.id), full_name: "Cached name" },
    })
    const started = deferred<void>()
    const release = deferred<void>()
    const subtle = window.crypto.subtle
    const verify = subtle.verify.bind(subtle)
    let completion!: Promise<boolean>
    vi.spyOn(subtle, "verify").mockImplementationOnce((...args) => {
      completion = (async () => {
        const valid = await verify(...args)
        started.resolve()
        await release.promise
        return valid
      })()
      return completion
    })
    onTestFinished(async () => {
      await act(async () => {
        release.resolve()
        await completion
      })
    })
    const view = renderProfileLifecycle()
    await act(async () => {
      await started.promise
    })
    const persistence = pauseNextCryptoResult("encrypt")
    act(() => view.result.current.setUser({ ...testUser, full_name: "Edited name" }))
    await act(async () => {
      await persistence.started
    })
    await act(persistence.finish)
    const editedEnvelope = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)

    await act(async () => {
      release.resolve()
      await completion
    })
    expect(view.result.current.user?.full_name).toBe("Edited name")
    expect(useAuthStore.getState().user?.full_name).toBe("Edited name")
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(editedEnvelope)
    await view.dispose()
  })

  it.each(["subscription replacement", "signing key", "local edit", "unmount"] as const)(
    "does not dispatch a stale storage read after %s",
    async (transition) => {
      const view = renderProfileLifecycle()
      const initialPersistence = pauseNextCryptoResult("encrypt")
      act(() =>
        view.result.current.setUser({
          ...testUser,
          full_name: "Current profile",
        })
      )
      await act(async () => {
        await initialPersistence.started
      })
      await act(initialPersistence.finish)
      await writeEncryptedEnvelope({
        ...snapshot(testUser.id),
        full_name: "Stale tab profile",
      })
      const paused = pauseNextCryptoResult("decrypt")
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
            storageArea: localStorage,
          })
        )
      })
      await act(async () => {
        await paused.started
      })

      if (transition === "subscription replacement") {
        view.rerender({
          ...view.props,
          updateSessionSigningKey: (key) => {
            view.props.signingKeyRef.current = key
          },
        })
      } else if (transition === "signing key") {
        view.props.signingKeyRef.current = "replacement-key"
      } else if (transition === "local edit") {
        const persistence = pauseNextCryptoResult("encrypt")
        act(() =>
          view.result.current.setUser({
            ...testUser,
            full_name: "New local edit",
          })
        )
        await act(async () => {
          await persistence.started
        })
        await act(persistence.finish)
      } else {
        view.unmount()
      }
      const expectedUser = view.result.current.user
      const expectedQuery = view.queryClient.getQueryData(currentUserQueryKey)
      const expectedStorage = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
      const updates: UserState[] = []
      const unsubscribe = useAuthStore.subscribe((state) => updates.push(state.user))
      onTestFinished(unsubscribe)
      await act(paused.finish)

      expect(view.result.current.user).toBe(expectedUser)
      expect(view.queryClient.getQueryData(currentUserQueryKey)).toBe(expectedQuery)
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(expectedStorage)
      expect(updates).toEqual([])
      unsubscribe()
      await view.dispose()
    }
  )

  it("applies a completed storage read while its subscription still owns the profile", async () => {
    const view = renderProfileLifecycle()
    act(() =>
      view.result.current.setUser({
        ...testUser,
        full_name: "Current profile",
      })
    )
    // Observe this profile's complete signed publication before introducing a
    // remote envelope; finishing one encryption primitive is not that boundary.
    await waitFor(async () => {
      expect(await readCachedUserAsync(signingKey)).toMatchObject({
        id: testUser.id,
        full_name: "Current profile",
      })
    })
    await writeEncryptedEnvelope({
      ...snapshot(testUser.id),
      full_name: "Updated in another tab",
    })
    const serialized = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    act(() => {
      expect(
        collectWindowErrors(() => {
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: PROFILE_CACHE_STORAGE_KEY,
              storageArea: localStorage,
            })
          )
        })
      ).toEqual([])
    })
    await waitFor(() => {
      expect(view.result.current.user).toMatchObject({
        id: testUser.id,
        full_name: "Updated in another tab",
        email: testUser.email,
        role: testUser.role,
      })
    })
    expect(useAuthStore.getState().user).toEqual(view.result.current.user)
    expect(view.queryClient.getQueryData(currentUserQueryKey)).toEqual(view.result.current.user)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(serialized)
    await view.dispose()
  })

  it("keeps the newest persisted same-account edit when encryption finishes out of order", async () => {
    const view = renderProfileLifecycle()
    const previous = pauseNextCryptoResult("encrypt")
    act(() => view.result.current.setUser({ ...testUser, full_name: "Previous edit" }))
    await act(async () => {
      await previous.started
    })
    const current = pauseNextCryptoResult("encrypt")
    act(() => view.result.current.setUser({ ...testUser, full_name: "Latest edit" }))
    await act(async () => {
      await current.started
    })
    await act(current.finish)
    const latestEnvelope = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    expect(latestEnvelope).not.toBeNull()

    await act(previous.finish)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(latestEnvelope)
    await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
      full_name: "Latest edit",
    })
    expect(view.result.current.user?.full_name).toBe("Latest edit")
    await view.dispose()
  })

  it("does not persist a profile after its signing key changes during encryption", async () => {
    const view = renderProfileLifecycle()
    const paused = pauseNextCryptoResult("encrypt")
    act(() => view.result.current.setUser(testUser))
    await act(async () => {
      await paused.started
    })
    view.props.signingKeyRef.current = "replacement-key"
    await act(paused.finish)

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBeNull()
    expect(view.result.current.user).toEqual(testUser)
    expect(view.queryClient.getQueryData(currentUserQueryKey)).toEqual(testUser)
    await view.dispose()
  })

  it("does not repopulate the profile cache after a peer changes the shared generation during encryption", async () => {
    await writeEncryptedEnvelope(snapshot("previous-peer-session"))
    const previousEnvelopePresent = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY) !== null
    expect(previousEnvelopePresent).toBe(true)

    // A peer has retired its old encrypted cache. Keep the physical cache empty
    // while this tab's already-committed encryption is still pending.
    localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
    localStorage.removeItem(PROFILE_CACHE_VERSION_KEY)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY) === null).toBe(true)
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY) === null).toBe(true)

    const generationKey = "ecosystem.session.generation.v1"
    localStorage.setItem(generationKey, JSON.stringify({ nonce: "owner-generation", hash: null }))
    acceptBrowserSessionGeneration()

    const view = renderProfileLifecycle()
    const storageWrites = vi.spyOn(Storage.prototype, "setItem")
    const pendingWrite = pauseNextCryptoResult("encrypt")
    act(() => view.result.current.setUser(testUser))
    await act(async () => {
      await pendingWrite.started
    })

    expect(pendingWrite.getInvocationCount()).toBe(1)
    const cacheWritesBeforePeerRotation = storageWrites.mock.calls.filter(
      ([key]) => key === PROFILE_CACHE_STORAGE_KEY
    ).length
    expect(cacheWritesBeforePeerRotation).toBe(0)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY) === null).toBe(true)

    const storageWriteCallCountBeforePeerRotation = storageWrites.mock.calls.length

    // Model the other tab's logout clear and shared-generation write. Do not invalidate the
    // local epoch, change this hook's key, unmount it, or dispatch a cache event.
    localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
    localStorage.removeItem(PROFILE_CACHE_VERSION_KEY)
    localStorage.setItem(generationKey, JSON.stringify({ nonce: "peer-generation", hash: null }))
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY) === null).toBe(true)
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY) === null).toBe(true)

    await act(async () => {
      await pendingWrite.finish()
      let drained = 0
      while (drained < lifecycleWork!.operations.length) {
        const batch = lifecycleWork!.operations.slice(drained)
        drained = lifecycleWork!.operations.length
        for (const outcome of await Promise.all(batch)) {
          if (outcome.status === "rejected") throw outcome.reason
        }
      }
    })

    const staleCacheWriteOccurred = storageWrites.mock.calls
      .slice(storageWriteCallCountBeforePeerRotation)
      .some(([key]) => key === PROFILE_CACHE_STORAGE_KEY)
    expect(staleCacheWriteOccurred).toBe(false)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY) === null).toBe(true)
    expect(localStorage.getItem(PROFILE_CACHE_VERSION_KEY) === null).toBe(true)
    expect(view.result.current.user).toEqual(testUser)
    await view.dispose()
  })

  it("clears cached query data when another tab removes an encrypted profile placeholder", async () => {
    await writeEncryptedEnvelope(snapshot("cross-tab-cache-owner"))
    const restoration = pauseNextCryptoResult("decrypt")
    const view = renderProfileLifecycle()

    await act(async () => {
      await restoration.started
    })
    expect(view.result.current.user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
    await waitFor(() =>
      expect(useAuthStore.getState().user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
    )

    const privateQueryKey = ["events", "saved"] as const
    view.queryClient.setQueryData(privateQueryKey, [{ id: "saved-event" }])
    expect(view.queryClient.getQueryData(privateQueryKey)).toEqual([{ id: "saved-event" }])

    localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
    localStorage.removeItem(PROFILE_CACHE_VERSION_KEY)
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
    await waitFor(() => expect(view.result.current.user).toBeNull())
    expect(view.queryClient.getQueryData(privateQueryKey)).toBeUndefined()
    expect(view.queryClient.getQueryData(currentUserQueryKey)).toBeNull()

    await act(restoration.finish)
    expect(view.result.current.user).toBeNull()
    expect(view.queryClient.getQueryData(privateQueryKey)).toBeUndefined()
    await view.dispose()
  })
})

describe("asynchronous profile envelope ownership", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
    sessionStorage.clear()
    acceptBrowserSessionGeneration()
  })

  it("reads a valid signed snapshot through the standalone cache API", async () => {
    writeSignedEnvelope({
      version: PROFILE_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + 60_000,
      data: snapshot("verified"),
    })
    vi.spyOn(window.crypto.subtle, "verify").mockResolvedValue(true)
    await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
      id: "verified",
    })
  })

  it.each(["origin rotation", "replacement envelope", "removed envelope"] as const)(
    "does not erase current storage after %s during signature verification",
    async (transition) => {
      writeSignedEnvelope({
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data: snapshot("old"),
      })
      let finish!: (valid: boolean) => void
      vi.spyOn(window.crypto.subtle, "verify").mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const pending = readCachedUserAsync(signingKey)
      await waitFor(() => expect(finish).toBeDefined())
      if (transition === "origin rotation") rotateBrowserSession()
      if (transition === "replacement envelope") {
        writeSignedEnvelope({
          version: PROFILE_CACHE_SCHEMA_VERSION,
          expiresAt: Date.now() + 60_000,
          data: snapshot("successor"),
        })
      } else if (transition === "removed envelope") {
        localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      }
      const successor = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
      finish(false)
      await expect(pending).resolves.toBeUndefined()
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(successor)
    }
  )

  it.each(["verification", "decryption"] as const)(
    "does not return a cached user when the read is cancelled during %s",
    async (phase) => {
      await writeEncryptedEnvelope(snapshot("cancelled-cache-read"))
      const serialized = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
      const controller = new AbortController()
      let finish!: () => void
      const pauseCompletion = () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
      const subtle = window.crypto.subtle
      if (phase === "verification") {
        const verify = subtle.verify.bind(subtle)
        vi.spyOn(subtle, "verify").mockImplementationOnce(async (...args) => {
          const valid = await verify(...args)
          await pauseCompletion()
          return valid
        })
      } else {
        const decrypt = subtle.decrypt.bind(subtle)
        vi.spyOn(subtle, "decrypt").mockImplementationOnce(async (...args) => {
          const decrypted = await decrypt(...args)
          await pauseCompletion()
          return decrypted
        })
      }

      const pending = readCachedUserAsync(signingKey, () => !controller.signal.aborted)
      await waitFor(() => expect(finish).toBeDefined())
      controller.abort()
      finish()

      await expect(pending).resolves.toBeUndefined()
      expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(serialized)
      await expect(readCachedUserAsync(signingKey)).resolves.toMatchObject({
        id: "cancelled-cache-read",
      })
    }
  )

  it.each(["missing", "throwing accessor"] as const)(
    "settles an invalid cache read when storage becomes %s during verification",
    async (unavailable) => {
      const payload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + 60_000,
        data: snapshot("unavailable-storage"),
      }
      writeSignedEnvelope(payload, signEnvelopeForKey(payload, "different-session-key"))
      const storage = localStorage
      const serialized = storage.getItem(PROFILE_CACHE_STORAGE_KEY)
      const version = storage.getItem(PROFILE_CACHE_VERSION_KEY)
      const warning = vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
      const subtle = window.crypto.subtle
      const verify = subtle.verify.bind(subtle)
      let finish!: () => void
      vi.spyOn(subtle, "verify").mockImplementationOnce(async (...args) => {
        const valid = await verify(...args)
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        return valid
      })
      const pending = readCachedUserAsync(signingKey)
      await waitFor(() => expect(finish).toBeDefined())
      vi.stubGlobal("localStorage", undefined)
      if (unavailable === "throwing accessor") {
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          get() {
            throw new DOMException("Storage is unavailable", "SecurityError")
          },
        })
      }
      finish()

      await expect(pending).resolves.toBeUndefined()
      expect(storage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(serialized)
      expect(storage.getItem(PROFILE_CACHE_VERSION_KEY)).toBe(version)
      expect(warning).not.toHaveBeenCalledWith("profile_cache.cleared", expect.anything())
    }
  )
})
