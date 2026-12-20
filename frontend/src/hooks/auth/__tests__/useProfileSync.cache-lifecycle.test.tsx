import { MessageChannel } from "node:worker_threads"
import { Suspense, startTransition, type MutableRefObject, type PropsWithChildren } from "react"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueryClient, getQueryCacheIdentity, setQueryCacheIdentity } from "@/app/queryClient"
import { ENCRYPTED_CACHE_PLACEHOLDER_USER_ID } from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { withExpectedConsole } from "@/tests/strictConsole"
import {
  PROFILE_CACHE_SCHEMA_VERSION,
  PROFILE_CACHE_STORAGE_KEY,
  buildLhciMockUser,
  currentUserQueryKey,
  encryptData,
  persistUserToCacheAsync,
  useProfileSync,
  type CacheSignaturePayload,
  type CachedUserSnapshot,
  type SsrAuthHint,
} from "@/hooks/auth/useProfileSync"

const signingKey = "b".repeat(32)
const PROFILE_CACHE_VERSION_KEY = "ecosystem.profile.cache.version"
const SESSION_GENERATION_STORAGE_KEY = "ecosystem.session.generation.v1"

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index]!)
  }
  return btoa(binary)
}

const signEnvelopeSync = (payload: CacheSignaturePayload, key = signingKey): string =>
  bytesToBase64(hmac(sha256, utf8ToBytes(key), utf8ToBytes(JSON.stringify(payload))))

const makeSnapshot = (id: string, fullName = id): CachedUserSnapshot => ({
  id,
  full_name: fullName,
  group_id: null,
  avatar_url: null,
  cover_url: null,
  is_active: true,
  spotify_connected: false,
})

const writeLegacyEnvelope = (snapshot: CachedUserSnapshot, key = signingKey): string => {
  const payload: CacheSignaturePayload = {
    version: PROFILE_CACHE_SCHEMA_VERSION,
    expiresAt: Date.now() + 60_000,
    data: snapshot,
  }
  const serialized = JSON.stringify({ ...payload, signature: signEnvelopeSync(payload, key) })
  localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, serialized)
  localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
  return serialized
}

const writeEncryptedEnvelope = async (
  snapshot: CachedUserSnapshot,
  key = signingKey
): Promise<string> => {
  const encrypted = await encryptData(snapshot, key)
  if (encrypted === null) throw new Error("Failed to encrypt test profile snapshot")
  const payload: CacheSignaturePayload = {
    version: PROFILE_CACHE_SCHEMA_VERSION,
    expiresAt: Date.now() + 60_000,
    data: encrypted,
  }
  const serialized = JSON.stringify({ ...payload, signature: signEnvelopeSync(payload, key) })
  localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, serialized)
  localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
  return serialized
}

const drainContinuations = () =>
  new Promise<void>((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      channel.port2.close()
      resolve()
    }
    channel.port2.postMessage("drained")
  })

const createSubtleGate = <T,>(operation: (...args: unknown[]) => Promise<T>) => {
  let signalStarted!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let completion: Promise<T> | undefined
  return {
    started,
    implementation: (...args: unknown[]) => {
      completion = (async () => {
        const result = await operation(...args)
        signalStarted()
        await released
        return result
      })()
      return completion
    },
    finish: async () => {
      release()
      await completion
    },
  }
}

const renderWithPendingFetch = ({
  key = signingKey,
  queryClient = createQueryClient(),
  ssrAuthHint,
}: {
  key?: string | null
  queryClient?: ReturnType<typeof createQueryClient>
  ssrAuthHint?: SsrAuthHint
} = {}) => {
  vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
    new Promise<never>(() => undefined) as ReturnType<typeof queryClient.fetchQuery>
  )
  const signingKeyRef: MutableRefObject<string | null> = { current: key }
  const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
  const updateSessionSigningKey = vi.fn((nextKey: string | null) => {
    signingKeyRef.current = nextKey
  })
  const ensureSessionSigningKey = vi.fn(async () => signingKeyRef.current)
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = renderHook(
    ({ keyRef }: { keyRef: MutableRefObject<string | null> }) =>
      useProfileSync(
        updateSessionSigningKey,
        keyRef,
        promiseRef,
        ensureSessionSigningKey,
        ssrAuthHint
      ),
    { initialProps: { keyRef: signingKeyRef }, wrapper }
  )
  return {
    ...view,
    queryClient,
    signingKeyRef,
    updateSessionSigningKey,
    ensureSessionSigningKey,
  }
}

let savedAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(() => {
  savedAuthState = useAuthStore.getState()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
  acceptBrowserSessionGeneration()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  useAuthStore.setState(savedAuthState, true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
  acceptBrowserSessionGeneration()
})

describe("useProfileSync cache and unauthorized lifecycle", () => {
  it("does not broadcast when local unauthorized cleanup disables broadcast", () => {
    const posts: unknown[] = []
    class RecordingBroadcastChannel {
      addEventListener() {}
      removeEventListener() {}
      postMessage(data: unknown) {
        posts.push(data)
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", RecordingBroadcastChannel)

    const view = renderWithPendingFetch()
    act(() => {
      view.result.current.handleUnauthorized({ broadcast: false, persist: false })
    })

    expect(posts).toEqual([])
    expect(view.result.current.user).toBeNull()
    view.unmount()
  })

  it("restores an encrypted cached profile without rewriting localStorage", async () => {
    const initialEnvelope = await writeEncryptedEnvelope(
      makeSnapshot("async-restored-user", "Async Restored")
    )
    const subtle = window.crypto.subtle
    const originalEncrypt = subtle.encrypt.bind(subtle)
    const originalDeriveKey = subtle.deriveKey.bind(subtle)
    const pendingCryptoOps: Promise<unknown>[] = []
    vi.spyOn(subtle, "deriveKey").mockImplementation((...args) => {
      const result = originalDeriveKey(...args)
      pendingCryptoOps.push(result)
      return result
    })
    vi.spyOn(subtle, "encrypt").mockImplementation((...args) => {
      const result = originalEncrypt(...args)
      pendingCryptoOps.push(result)
      return result
    })

    const view = renderWithPendingFetch()
    await waitFor(() => expect(view.result.current.user?.id).toBe("async-restored-user"))

    await act(async () => {
      let drained = 0
      while (drained < pendingCryptoOps.length) {
        const batch = pendingCryptoOps.slice(drained)
        drained = pendingCryptoOps.length
        await Promise.allSettled(batch)
        await drainContinuations()
      }
    })

    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(initialEnvelope)
    expect(view.result.current.loading).toBe(false)
    view.unmount()
  })

  it("discards an in-flight cache restore after the signing-key ref is replaced", async () => {
    await writeEncryptedEnvelope(makeSnapshot("stale-ref-user", "Stale Ref"))
    const subtle = window.crypto.subtle
    const originalDecrypt = subtle.decrypt.bind(subtle)
    const decryptGate = createSubtleGate((...args) =>
      originalDecrypt(...(args as Parameters<typeof originalDecrypt>))
    )
    vi.spyOn(subtle, "decrypt").mockImplementationOnce((...args) =>
      decryptGate.implementation(...args)
    )

    const view = renderWithPendingFetch()
    try {
      expect(view.result.current.user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
      await decryptGate.started

      localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      view.rerender({ keyRef: { current: signingKey } })

      await act(async () => {
        await decryptGate.finish()
        await drainContinuations()
      })

      expect(view.result.current.user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
    } finally {
      await act(async () => {
        await decryptGate.finish()
        await drainContinuations()
      })
      view.unmount()
    }
  })

  it("does not clear loading when a stale cache restore finishes after setUser commits from null", async () => {
    const view = renderWithPendingFetch({ key: null })
    expect(view.result.current.user).toBeNull()
    expect(view.result.current.loading).toBe(true)

    await writeEncryptedEnvelope(makeSnapshot("stale-rev-user", "Stale Revision"))
    const subtle = window.crypto.subtle
    const originalDecrypt = subtle.decrypt.bind(subtle)
    const decryptGate = createSubtleGate((...args) =>
      originalDecrypt(...(args as Parameters<typeof originalDecrypt>))
    )
    vi.spyOn(subtle, "decrypt").mockImplementationOnce((...args) =>
      decryptGate.implementation(...args)
    )

    const liveUser = { ...testUser, id: "live-committed-user", full_name: "Live Committed" }
    try {
      view.rerender({ keyRef: { current: signingKey } })
      await decryptGate.started

      act(() => {
        view.result.current.setUser(liveUser)
      })
      expect(view.result.current.user).toEqual(liveUser)
      expect(view.result.current.loading).toBe(true)

      await act(async () => {
        await decryptGate.finish()
        await drainContinuations()
      })

      expect(view.result.current.user).toEqual(liveUser)
      expect(view.result.current.loading).toBe(true)
    } finally {
      await act(async () => {
        await decryptGate.finish()
        await drainContinuations()
      })
      view.unmount()
    }
  })

  it("discards an in-flight cache restore after an unauthorized transition advances the profile epoch", async () => {
    await writeEncryptedEnvelope(makeSnapshot("stale-epoch-user", "Stale Epoch"))
    const subtle = window.crypto.subtle
    const originalDecrypt = subtle.decrypt.bind(subtle)
    const decryptGate = createSubtleGate((...args) =>
      originalDecrypt(...(args as Parameters<typeof originalDecrypt>))
    )
    vi.spyOn(subtle, "decrypt").mockImplementationOnce((...args) =>
      decryptGate.implementation(...args)
    )

    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as ReturnType<typeof queryClient.fetchQuery>
    )
    const signingKeyRef: MutableRefObject<string | null> = { current: signingKey }
    const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
    let blockNullProfile = false
    let resumeTransition!: () => void
    const suspendedTransition = new Promise<void>((resolve) => {
      resumeTransition = resolve
    })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Suspending profile clear</div>}>{children}</Suspense>
      </QueryClientProvider>
    )
    const view = renderHook(
      () => {
        const profile = useProfileSync(
          (nextKey) => {
            signingKeyRef.current = nextKey
          },
          signingKeyRef,
          promiseRef,
          async () => signingKeyRef.current
        )
        if (blockNullProfile && profile.user === null) {
          throw suspendedTransition
        }
        return profile
      },
      { wrapper }
    )

    try {
      expect(view.result.current.user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
      await decryptGate.started

      blockNullProfile = true
      act(() => {
        startTransition(() => {
          view.result.current.handleUnauthorized({ broadcast: false, persist: false })
        })
      })
      // Restore the same signing key while the unauthorized transition stays suspended.
      signingKeyRef.current = signingKey

      await act(async () => {
        await decryptGate.finish()
        await drainContinuations()
      })

      expect(view.result.current.user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
    } finally {
      await act(async () => {
        await decryptGate.finish()
        await drainContinuations()
      })
      await act(async () => {
        blockNullProfile = false
        view.unmount()
        resumeTransition()
        await suspendedTransition
      })
      queryClient.clear()
    }
  })

  it("preserves an existing localStorage profile envelope on a non-persisting unauthorized cleanup", () => {
    const view = renderWithPendingFetch()
    localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, "other-tab-envelope")

    act(() => {
      view.result.current.handleUnauthorized({ broadcast: false, persist: false })
    })

    expect(view.result.current.user).toBeNull()
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe("other-tab-envelope")
    view.unmount()
  })

  it("retires the shared query cache identity and sibling client synchronously on unauthorized", () => {
    const primaryClient = createQueryClient()
    const siblingClient = createQueryClient()
    const view = renderWithPendingFetch({ queryClient: primaryClient })

    act(() => {
      view.result.current.setUser(testUser)
    })
    expect(getQueryCacheIdentity()).toBe(testUser.id)
    siblingClient.setQueryData(["private", "notes"], ["secret"])

    let identityImmediatelyAfterCall: string | null = "unset"
    let siblingDataImmediatelyAfterCall: unknown = "unset"
    act(() => {
      view.result.current.handleUnauthorized({ broadcast: false, persist: false })
      identityImmediatelyAfterCall = getQueryCacheIdentity()
      siblingDataImmediatelyAfterCall = siblingClient.getQueryData(["private", "notes"])
    })

    expect(identityImmediatelyAfterCall).toBeNull()
    expect(siblingDataImmediatelyAfterCall).toBeUndefined()
    view.unmount()
    siblingClient.clear()
    primaryClient.clear()
  })

  it("does not refetch mounted query observers after clearing the query client on unauthorized", async () => {
    const queryClient = createQueryClient()
    const view = renderWithPendingFetch({ queryClient })
    // Settle initial loading so the subsequent unauthorized call exercises
    // clearProfile's direct clearQueryClient(..., { refetchLive: false }) path.
    act(() => {
      view.result.current.handleUnauthorized({ broadcast: false, persist: false })
    })
    expect(view.result.current.loading).toBe(false)
    expect(getQueryCacheIdentity()).toBeNull()

    const queryFn = vi.fn(async () => ["item-1"])
    const observer = new QueryObserver(queryClient, {
      queryKey: ["live", "items"],
      queryFn,
      staleTime: 0,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await waitFor(() => expect(observer.getCurrentResult().data).toEqual(["item-1"]))
      expect(queryFn).toHaveBeenCalledTimes(1)

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      act(() => {
        view.result.current.handleUnauthorized({ broadcast: false, persist: false })
      })
      await act(async () => {
        vi.advanceTimersByTime(10)
      })
      vi.useRealTimers()

      expect(queryFn).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      view.unmount()
      queryClient.clear()
    }
  })

  it("seeds queryClient with the LHCI initial user after the auth store retires cold state", () => {
    vi.stubEnv("VITE_LHCI", "true")
    const queryClient = createQueryClient()
    const view = renderWithPendingFetch({ key: null, queryClient })

    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(buildLhciMockUser())
    view.unmount()
    queryClient.clear()
  })

  it("does not re-seed the SSR stub into queryClient after stale-session retirement", () => {
    localStorage.setItem(
      SESSION_GENERATION_STORAGE_KEY,
      JSON.stringify({ nonce: "other-tab-generation", hash: null })
    )
    const queryClient = createQueryClient()
    let retired = false
    const reseededAfterRetirement: unknown[] = []
    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] !== currentUserQueryKey[0]) return
      if (event.type === "removed") {
        retired = true
      } else if (retired && event.type === "updated") {
        reseededAfterRetirement.push(event.query.state.data)
      }
    })
    try {
      const view = renderWithPendingFetch({
        key: null,
        queryClient,
        ssrAuthHint: { isAuth: true, user: { role: "teacher" } },
      })

      expect(view.result.current.user?.id).toBe("ssr-stub")
      expect(retired).toBe(true)
      expect(reseededAfterRetirement).toEqual([])
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
      view.unmount()
    } finally {
      unsubscribeCache()
      queryClient.clear()
    }
  })

  it("does not re-seed the encrypted placeholder into queryClient after stale-session retirement", async () => {
    await writeEncryptedEnvelope(makeSnapshot("placeholder-seed-user", "Placeholder"))
    localStorage.setItem(
      SESSION_GENERATION_STORAGE_KEY,
      JSON.stringify({ nonce: "other-tab-generation", hash: null })
    )
    const subtle = window.crypto.subtle
    const originalVerify = subtle.verify.bind(subtle)
    const verifyGate = createSubtleGate((...args) =>
      originalVerify(...(args as Parameters<typeof originalVerify>))
    )
    vi.spyOn(subtle, "verify").mockImplementationOnce((...args) =>
      verifyGate.implementation(...args)
    )

    const queryClient = createQueryClient()
    let retired = false
    const reseededAfterRetirement: unknown[] = []
    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] !== currentUserQueryKey[0]) return
      if (event.type === "removed") {
        retired = true
      } else if (retired && event.type === "updated") {
        reseededAfterRetirement.push(event.query.state.data)
      }
    })
    const view = renderWithPendingFetch({ key: signingKey, queryClient })
    try {
      expect(view.result.current.user?.id).toBe(ENCRYPTED_CACHE_PLACEHOLDER_USER_ID)
      expect(retired).toBe(true)
      expect(reseededAfterRetirement).toEqual([])
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
    } finally {
      await act(async () => {
        await verifyGate.finish()
        await drainContinuations()
      })
      unsubscribeCache()
      view.unmount()
      queryClient.clear()
    }
  })

  it("keeps the current profile when a storage event runs with an invalid generation marker while localStorage is readable", async () => {
    const view = renderWithPendingFetch()
    const currentUser = { ...testUser, id: "invalid-gen-owner" }
    act(() => {
      view.result.current.setUser(currentUser)
    })
    expect(view.result.current.user).toEqual(currentUser)

    localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
    localStorage.setItem(SESSION_GENERATION_STORAGE_KEY, "not-json")

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: null,
          storageArea: localStorage,
        })
      )
      await drainContinuations()
    })

    expect(view.result.current.user).toEqual(currentUser)
    view.unmount()
  })

  it("clears the current profile when localStorage exists as an object whose getItem throws", async () => {
    const view = renderWithPendingFetch()
    const currentUser = { ...testUser, id: "throwing-storage-owner" }
    act(() => {
      view.result.current.setUser(currentUser)
    })
    expect(view.result.current.user).toEqual(currentUser)

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    try {
      await withExpectedConsole("warn", "profile_cache.storage_unavailable", async () => {
        await act(async () => {
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: PROFILE_CACHE_STORAGE_KEY,
              newValue: null,
              storageArea: localStorage,
            })
          )
          await drainContinuations()
        })
      })
      expect(view.result.current.user).toBeNull()
    } finally {
      getItemSpy.mockRestore()
      view.unmount()
    }
  })

  it.each(["session epoch", "stored generation", "session key"] as const)(
    "keeps the current profile when storage becomes unavailable after %s changes during cache sync",
    async (transition) => {
      if (transition === "stored generation") {
        localStorage.setItem(
          SESSION_GENERATION_STORAGE_KEY,
          JSON.stringify({ nonce: "gen-before-sync", hash: null })
        )
        acceptBrowserSessionGeneration()
      }
      const view = renderWithPendingFetch()
      const currentUser = { ...testUser, id: `owner-${transition}` }
      act(() => {
        view.result.current.setUser(currentUser)
      })
      writeLegacyEnvelope(makeSnapshot("peer-sync-user", "Peer Sync"))

      const subtle = window.crypto.subtle
      const originalVerify = subtle.verify.bind(subtle)
      const verifyGate = createSubtleGate((...args) =>
        originalVerify(...(args as Parameters<typeof originalVerify>))
      )
      vi.spyOn(subtle, "verify").mockImplementationOnce((...args) =>
        verifyGate.implementation(...args)
      )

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
        await verifyGate.started

        if (transition === "session epoch") {
          invalidateSessionEpoch()
        } else if (transition === "session key") {
          act(() => {
            view.updateSessionSigningKey("replacement-signing-key")
          })
        }

        vi.stubGlobal("localStorage", undefined)
        await act(async () => {
          await verifyGate.finish()
          await drainContinuations()
        })

        expect(view.result.current.user).toEqual(currentUser)
      } finally {
        await act(async () => {
          await verifyGate.finish()
          await drainContinuations()
        })
        vi.stubGlobal("localStorage", originalStorage)
        view.unmount()
      }
    }
  )

  it("does not retire a newer cross-tab cache sync when an older stale-revision sync hits unavailable storage", async () => {
    const queryClient = createQueryClient()
    vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
      new Promise<never>(() => undefined) as ReturnType<typeof queryClient.fetchQuery>
    )
    const signingKeyRef: MutableRefObject<string | null> = { current: signingKey }
    const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
    const updateSessionSigningKey = (nextKey: string | null) => {
      signingKeyRef.current = nextKey
    }
    const ensureSessionSigningKey = async () => signingKeyRef.current
    const currentUser = { ...testUser, id: "rev-initial-owner", full_name: "Initial Owner" }
    const nextProfile = { ...currentUser, full_name: "Committed Transition Owner" }
    let blockPendingProfile = false
    let resumeTransition!: () => void
    const suspendedTransition = new Promise<void>((resolve) => {
      resumeTransition = resolve
    })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Suspending revision update</div>}>{children}</Suspense>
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
          throw suspendedTransition
        }
        return profile
      },
      { wrapper }
    )

    const subtle = window.crypto.subtle
    const originalVerify = subtle.verify.bind(subtle)
    const firstSyncGate = createSubtleGate((...args) =>
      originalVerify(...(args as Parameters<typeof originalVerify>))
    )
    const secondSyncGate = createSubtleGate((...args) =>
      originalVerify(...(args as Parameters<typeof originalVerify>))
    )
    const originalStorage = globalThis.localStorage

    try {
      act(() => {
        view.result.current.setUser(currentUser)
      })
      writeLegacyEnvelope(makeSnapshot("first-sync-user", "First Sync"))
      vi.spyOn(subtle, "verify")
        .mockImplementationOnce((...args) => firstSyncGate.implementation(...args))
        .mockImplementationOnce((...args) => secondSyncGate.implementation(...args))

      blockPendingProfile = true
      act(() => {
        startTransition(() => {
          view.result.current.setUser(nextProfile)
        })
      })
      expect(view.result.current.user).toEqual(currentUser)

      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
            newValue: null,
            storageArea: localStorage,
          })
        )
      })
      await firstSyncGate.started

      await act(async () => {
        blockPendingProfile = false
        resumeTransition()
        await suspendedTransition
      })
      expect(view.result.current.user).toEqual(nextProfile)

      writeLegacyEnvelope(makeSnapshot("peer-after-commit", "Peer After Commit"))
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: PROFILE_CACHE_STORAGE_KEY,
            newValue: null,
            storageArea: localStorage,
          })
        )
      })
      await secondSyncGate.started

      vi.stubGlobal("localStorage", undefined)
      await act(async () => {
        await firstSyncGate.finish()
        await drainContinuations()
      })
      vi.stubGlobal("localStorage", originalStorage)

      await act(async () => {
        await secondSyncGate.finish()
        await drainContinuations()
      })

      expect(view.result.current.user).toMatchObject({
        id: "peer-after-commit",
        full_name: "Peer After Commit",
      })
    } finally {
      vi.stubGlobal("localStorage", originalStorage)
      await act(async () => {
        await Promise.all([firstSyncGate.finish(), secondSyncGate.finish()])
        await drainContinuations()
      })
      await act(async () => {
        blockPendingProfile = false
        view.unmount()
        resumeTransition()
        await suspendedTransition
      })
      queryClient.clear()
    }
  })

  it("encrypts repeated cache snapshots with distinct 16-byte salts, 12-byte IVs, and PBKDF2-600k AES-GCM-256 parameters", async () => {
    const deriveKeySpy = vi.spyOn(crypto.subtle, "deriveKey")

    await persistUserToCacheAsync(testUser, signingKey)
    const firstRaw = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    expect(firstRaw).not.toBeNull()
    const firstEnvelope = JSON.parse(firstRaw!) as { data: string }
    const firstParts = firstEnvelope.data.split(":")

    await persistUserToCacheAsync(testUser, signingKey)
    const secondRaw = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    expect(secondRaw).not.toBeNull()
    const secondEnvelope = JSON.parse(secondRaw!) as { data: string }
    const secondParts = secondEnvelope.data.split(":")

    expect(firstParts).toHaveLength(3)
    expect(secondParts).toHaveLength(3)
    const [firstSalt, firstIv] = firstParts as [string, string, string]
    const [secondSalt, secondIv] = secondParts as [string, string, string]

    expect(firstSalt).toMatch(/^[0-9a-f]{32}$/)
    expect(secondSalt).toMatch(/^[0-9a-f]{32}$/)
    expect(firstIv).toMatch(/^[0-9a-f]{24}$/)
    expect(secondIv).toMatch(/^[0-9a-f]{24}$/)
    expect(firstSalt).not.toBe(secondSalt)
    expect(firstIv).not.toBe(secondIv)

    expect(deriveKeySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "PBKDF2",
        iterations: 600000,
        hash: "SHA-256",
      }),
      expect.anything(),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    )
  })
})
