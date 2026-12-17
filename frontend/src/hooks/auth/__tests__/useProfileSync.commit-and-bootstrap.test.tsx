import { MessageChannel } from "node:worker_threads"
import {
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type PropsWithChildren,
  type ReactNode,
} from "react"
import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueryClient, getQueryCacheIdentity, setQueryCacheIdentity } from "@/app/queryClient"
import { hasActiveProfileBootstrap } from "@/hooks/auth/profileBootstrapActivity"
import {
  PROFILE_CACHE_SCHEMA_VERSION,
  PROFILE_CACHE_STORAGE_KEY,
  buildLhciMockUser,
  buildSsrStubUser,
  createOptimisticUser,
  currentUserQueryKey,
  signPayload,
  useProfileSync,
  type CacheSignaturePayload,
  type CachedUserSnapshot,
  type SsrAuthHint,
} from "@/hooks/auth/useProfileSync"
import { acceptBrowserSessionGeneration, rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"
import type { UserState } from "@/types/Auth"
import type { User } from "@/types/User"

const signingKey = "c".repeat(32)
const PROFILE_CACHE_VERSION_KEY = "ecosystem.profile.cache.version"
const SESSION_GENERATION_STORAGE_KEY = "ecosystem.session.generation.v1"

const userA: User = {
  ...testUser,
  id: "550e8400-e29b-41d4-a716-446655440001",
  email: "alice@example.com",
  full_name: "Alice Student",
}

const userB: User = {
  ...testUser,
  id: "550e8400-e29b-41d4-a716-446655440002",
  email: "bob@example.com",
  full_name: "Bob Student",
}

const makeSnapshot = (user: User): CachedUserSnapshot => ({
  id: user.id,
  full_name: user.full_name,
  group_id: user.group_id,
  avatar_url: user.avatar_url,
  cover_url: user.cover_url,
  is_active: user.is_active,
  spotify_connected: user.spotify_connected,
})

const seedPlaintextCache = async (
  snapshot: CachedUserSnapshot,
  key = signingKey
): Promise<void> => {
  const payload: CacheSignaturePayload = {
    version: PROFILE_CACHE_SCHEMA_VERSION,
    expiresAt: Date.now() + 60_000,
    data: snapshot,
  }
  const signature = await signPayload(payload, key)
  localStorage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify({ ...payload, signature }))
  localStorage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

const createDeferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

const installHeldUsersMe = (fallbackUser: User = userA) => {
  const started = createDeferred<void>()
  const gate = createDeferred<Response>()
  let resolved = false

  const release = (response: Response = HttpResponse.json(fallbackUser)) => {
    if (resolved) return
    resolved = true
    gate.resolve(response)
  }

  server.use(
    http.get("*/users/me", async ({ request }) => {
      started.resolve()
      return await new Promise<Response>((resolve) => {
        const onAbort = () => resolve(HttpResponse.json(fallbackUser))
        if (request.signal.aborted) {
          onAbort()
          return
        }
        request.signal.addEventListener("abort", onAbort, { once: true })
        void gate.promise.then((response) => {
          request.signal.removeEventListener("abort", onAbort)
          resolve(response)
        })
      })
    })
  )

  return { started, release }
}

type ProfileSyncHarnessOptions = {
  queryClient?: QueryClient
  key?: string | null
  ssrAuthHint?: SsrAuthHint
  ensureSessionSigningKey?: () => Promise<string | null>
  isCurrentSigningSession?: () => boolean
  extraSibling?: ReactNode
}

const renderProfileSync = ({
  queryClient = createQueryClient(),
  key = null,
  ssrAuthHint,
  ensureSessionSigningKey,
  isCurrentSigningSession,
  extraSibling,
}: ProfileSyncHarnessOptions = {}) => {
  const signingKeyRef: MutableRefObject<string | null> = { current: key }
  const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
  const updateSessionSigningKey = vi.fn((nextKey: string | null) => {
    signingKeyRef.current = nextKey
  })
  const ensureKey = ensureSessionSigningKey ?? vi.fn(async () => signingKeyRef.current)
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>
      {extraSibling}
      {children}
    </QueryClientProvider>
  )

  const view = renderHook(
    () =>
      useProfileSync(
        updateSessionSigningKey,
        signingKeyRef,
        promiseRef,
        ensureKey,
        ssrAuthHint,
        isCurrentSigningSession
      ),
    { wrapper }
  )

  return {
    ...view,
    queryClient,
    signingKeyRef,
    updateSessionSigningKey,
    ensureSessionSigningKey: ensureKey,
  }
}

const renderConfirmedOwnerBootstrap = async ({
  initialUser,
  queryClient,
  ensureSessionSigningKey,
}: {
  initialUser: User
  queryClient: QueryClient
  ensureSessionSigningKey?: () => Promise<string | null>
}) => {
  const snapshot = makeSnapshot(initialUser)
  await seedPlaintextCache(snapshot, signingKey)
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.action.type === "success" &&
      event.action.manual === true &&
      event.query.queryKey[0] === currentUserQueryKey[0] &&
      event.query.queryKey[1] === currentUserQueryKey[1]
    ) {
      void queryClient.invalidateQueries({ queryKey: currentUserQueryKey, refetchType: "none" })
    }
  })
  trackRelease(unsubscribe)

  const signingKeyRef: MutableRefObject<string | null> = { current: signingKey }
  const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
  const updateSessionSigningKey = vi.fn((nextKey: string | null) => {
    signingKeyRef.current = nextKey
  })
  const ensureKey = ensureSessionSigningKey ?? vi.fn(async () => signingKeyRef.current)
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  const view = renderHook(
    () => {
      const sync = useProfileSync(updateSessionSigningKey, signingKeyRef, promiseRef, ensureKey)
      useLayoutEffect(() => {
        localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      }, [])
      return sync
    },
    { wrapper }
  )

  return {
    ...view,
    expectedInitialUser: createOptimisticUser(snapshot),
    queryClient,
    ensureSessionSigningKey: ensureKey,
  }
}

function ProfileNameObserver() {
  const { data } = useQuery<UserState>({
    queryKey: currentUserQueryKey,
    queryFn: () => null,
    enabled: false,
  })
  return <output aria-label="Observed profile name">{data?.full_name ?? ""}</output>
}

let savedAuthState: ReturnType<typeof useAuthStore.getState>
const trackedClients: QueryClient[] = []
const trackedReleasers: Array<() => void> = []

const trackClient = <T extends QueryClient>(client: T): T => {
  trackedClients.push(client)
  return client
}

const trackRelease = (release: () => void): (() => void) => {
  trackedReleasers.push(release)
  return release
}

beforeEach(() => {
  savedAuthState = useAuthStore.getState()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
  acceptBrowserSessionGeneration()
})

afterEach(async () => {
  cleanup()
  while (trackedReleasers.length > 0) {
    trackedReleasers.pop()?.()
  }
  await drainContinuations()
  while (trackedClients.length > 0) {
    trackedClients.pop()?.clear()
  }
  server.resetHandlers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  useAuthStore.setState(savedAuthState, true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
  acceptBrowserSessionGeneration()
})

describe("useProfileSync commit and bootstrap lifecycle", () => {
  it("preserves the local profile on a cross-tab storage event when the browser generation is stale and storage is readable", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({ queryClient, key: null })

    act(() => {
      view.result.current.setUser(userA)
    })
    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))
    expect(view.result.current.user).toEqual(userA)

    localStorage.setItem(
      SESSION_GENERATION_STORAGE_KEY,
      JSON.stringify({ nonce: "other-tab-nonce", hash: null })
    )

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

    expect(view.result.current.user).toEqual(userA)
  })

  it("publishes the LHCI preview user and settles bootstrap immediately in VITE_LHCI mode", () => {
    vi.stubEnv("VITE_LHCI", "true")
    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({ queryClient, key: null })

    expect(view.result.current.user).toEqual(buildLhciMockUser())
    expect(view.result.current.loading).toBe(false)
    expect(view.result.current.bootstrapPending).toBe(false)
    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(buildLhciMockUser())

    const updatedLhciUser: User = {
      ...buildLhciMockUser(),
      full_name: "LHCI Updated User",
    }
    act(() => {
      view.result.current.setUser(updatedLhciUser)
    })

    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(updatedLhciUser)
  })

  it("replaces a pre-populated SSR stub at currentUserQueryKey with explicit null during cold mount", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    queryClient.setQueryData(currentUserQueryKey, buildSsrStubUser("student"))

    renderProfileSync({ queryClient, key: null })
    await held.started.promise

    expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull()
  })

  it("replaces a pre-populated LHCI preview user at currentUserQueryKey with explicit null during cold mount", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    queryClient.setQueryData(currentUserQueryKey, buildLhciMockUser())

    renderProfileSync({ queryClient, key: null })
    await held.started.promise

    expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull()
  })

  it("evicts a stale real cached user at the layout commit boundary without removing descendant or public queries", () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    queryClient.setQueryData(currentUserQueryKey, userA)
    queryClient.setQueryData([...currentUserQueryKey, "extra"], { note: "keep" })
    queryClient.setQueryData(["public", "item"], { title: "public" })

    const signingKeyRef: MutableRefObject<string | null> = { current: null }
    const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
    const updateSessionSigningKey = vi.fn()
    const ensureSessionSigningKey = vi.fn(async () => null)

    let profileAtCommit: unknown = "unset"
    let extraAtCommit: unknown = "unset"
    let publicAtCommit: unknown = "unset"

    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    renderHook(
      () => {
        const sync = useProfileSync(
          updateSessionSigningKey,
          signingKeyRef,
          promiseRef,
          ensureSessionSigningKey
        )
        useLayoutEffect(() => {
          profileAtCommit = queryClient.getQueryData(currentUserQueryKey)
          extraAtCommit = queryClient.getQueryData([...currentUserQueryKey, "extra"])
          publicAtCommit = queryClient.getQueryData(["public", "item"])
        }, [])
        return sync
      },
      { wrapper }
    )

    expect(profileAtCommit).toBeUndefined()
    expect(extraAtCommit).toEqual({ note: "keep" })
    expect(publicAtCommit).toEqual({ title: "public" })
  })

  it("updates currentUserQueryKey in place on a same-owner setUser and notifies mounted query observers", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({
      queryClient,
      key: null,
      extraSibling: <ProfileNameObserver />,
    })

    act(() => {
      view.result.current.setUser(userA)
    })

    const observedOutput = screen.getByRole("status", { name: "Observed profile name" })
    await waitFor(() => {
      expect(view.result.current.bootstrapPending).toBe(false)
      expect(observedOutput).toHaveTextContent("Alice Student")
    })
    const beforeQuery = queryClient
      .getQueryCache()
      .find({ queryKey: currentUserQueryKey, exact: true })
    const beforeCount = beforeQuery?.state.dataUpdateCount ?? 0
    expect(beforeCount).toBe(1)

    const updatedUserA: User = { ...userA, full_name: "Alice Updated" }
    act(() => {
      view.result.current.setUser(updatedUserA)
    })

    const afterQuery = queryClient
      .getQueryCache()
      .find({ queryKey: currentUserQueryKey, exact: true })
    expect(afterQuery?.state.dataUpdateCount).toBe(beforeCount + 1)
    await waitFor(() => expect(observedOutput).toHaveTextContent("Alice Updated"))
  })

  it("replaces a foreign cached profile entry under the same cache identity while keeping sibling queries intact", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({ queryClient, key: null })

    act(() => {
      view.result.current.setUser(userA)
    })
    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))
    expect(getQueryCacheIdentity()).toBe(userA.id)

    queryClient.setQueryData(currentUserQueryKey, userB)
    queryClient.setQueryData([...currentUserQueryKey, "extra"], { note: "keep" })
    queryClient.setQueryData(["public", "item"], { title: "public" })

    const freshA: User = { ...userA, full_name: "Fresh Alice" }
    act(() => {
      view.result.current.setUser(freshA)
    })

    const profileQuery = queryClient
      .getQueryCache()
      .find({ queryKey: currentUserQueryKey, exact: true })
    expect(profileQuery?.state.data).toEqual(freshA)
    expect(profileQuery?.state.dataUpdateCount).toBe(1)
    expect(queryClient.getQueryData([...currentUserQueryKey, "extra"])).toEqual({ note: "keep" })
    expect(queryClient.getQueryData(["public", "item"])).toEqual({ title: "public" })
  })

  it("preserves sibling cached queries across mount and bootstrap completion from signed plaintext cache for the active owner", async () => {
    await seedPlaintextCache(makeSnapshot(userA))
    const queryClient = trackClient(createQueryClient())
    setQueryCacheIdentity(userA.id)
    queryClient.setQueryData(["events", "saved"], ["evt-1"])

    server.use(http.get("*/users/me", () => HttpResponse.json(userA)))

    const view = renderProfileSync({ queryClient, key: signingKey })

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(queryClient.getQueryData(["events", "saved"])).toEqual(["evt-1"])
  })

  it("cancels only the current-user profile query on same-owner setUser while keeping descendant and sibling fetches alive", async () => {
    server.use(http.get("*/users/me", () => HttpResponse.json(userA)))
    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({ queryClient, key: null })

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))
    expect(view.result.current.user).toEqual(userA)

    const prefsGate = createDeferred<{ theme: string }>()
    const eventsGate = createDeferred<string[]>()
    trackRelease(() => {
      prefsGate.resolve({ theme: "dark" })
      eventsGate.resolve(["event-1"])
    })

    let prefsAborted = false
    let eventsAborted = false
    const prefsPromise = queryClient.fetchQuery({
      queryKey: [...currentUserQueryKey, "preferences"],
      queryFn: ({ signal }) => {
        signal.addEventListener("abort", () => {
          prefsAborted = true
        })
        return prefsGate.promise
      },
    })
    const eventsPromise = queryClient.fetchQuery({
      queryKey: ["events", "list"],
      queryFn: ({ signal }) => {
        signal.addEventListener("abort", () => {
          eventsAborted = true
        })
        return eventsGate.promise
      },
    })
    void prefsPromise.catch(() => undefined)
    void eventsPromise.catch(() => undefined)

    act(() => {
      view.result.current.setUser({ ...userA, full_name: "Alice Renamed" })
    })

    expect(prefsAborted).toBe(false)
    expect(eventsAborted).toBe(false)

    prefsGate.resolve({ theme: "dark" })
    eventsGate.resolve(["event-1"])

    await expect(prefsPromise).resolves.toEqual({ theme: "dark" })
    await expect(eventsPromise).resolves.toEqual(["event-1"])
  })

  it("keeps an in-flight descendant preferences query alive during cold-mount auto-fetch cancellation", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())

    const prefsGate = createDeferred<{ theme: string }>()
    trackRelease(() => prefsGate.resolve({ theme: "dark" }))
    let prefsAborted = false
    const prefsPromise = queryClient.fetchQuery({
      queryKey: [...currentUserQueryKey, "preferences"],
      queryFn: ({ signal }) => {
        signal.addEventListener("abort", () => {
          prefsAborted = true
        })
        return prefsGate.promise
      },
    })
    void prefsPromise.catch(() => undefined)

    renderProfileSync({ queryClient, key: null })
    await held.started.promise

    expect(prefsAborted).toBe(false)
    prefsGate.resolve({ theme: "dark" })
    await expect(prefsPromise).resolves.toEqual({ theme: "dark" })
  })

  it("clears non-profile query data when transitioning from settled anonymous state to an SSR placeholder", async () => {
    server.use(
      http.get("*/users/me", () => HttpResponse.json({ detail: "Unauthorized" }, { status: 401 }))
    )
    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({ queryClient, key: null })

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))
    expect(view.result.current.user).toBeNull()
    expect(view.result.current.loading).toBe(false)
    expect(getQueryCacheIdentity()).toBeNull()

    queryClient.setQueryData(["events", "public-temp"], ["temp-1"])

    act(() => {
      view.result.current.setUser(buildSsrStubUser("student"))
    })

    expect(getQueryCacheIdentity()).toBeNull()
    expect(queryClient.getQueryData(["events", "public-temp"])).toBeUndefined()
  })

  it("discards a pending bootstrap profile after a cross-tab storage clear retires an SSR stub", async () => {
    server.use(http.get("*/users/me", () => HttpResponse.json(userA)))
    const keyStarted = createDeferred<void>()
    const keyGate = createDeferred<string | null>()
    trackRelease(() => keyGate.resolve(null))
    const ensureSessionSigningKey = vi.fn(() => {
      keyStarted.resolve()
      return keyGate.promise
    })

    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({
      queryClient,
      key: signingKey,
      ssrAuthHint: { isAuth: true, user: { role: "student" } },
      ensureSessionSigningKey,
    })

    await keyStarted.promise

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: null,
          storageArea: localStorage,
        })
      )
    })
    await waitFor(() => expect(view.result.current.user).toBeNull())

    keyGate.resolve(null)
    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(view.result.current.user).toBeNull()
  })

  it("applies the authoritative profile when a cross-tab cache read hydrates the same user from null during bootstrap", async () => {
    const authoritativeA: User = { ...userA, full_name: "Authoritative A" }
    server.use(http.get("*/users/me", () => HttpResponse.json(authoritativeA)))

    const keyStarted = createDeferred<void>()
    const keyGate = createDeferred<string | null>()
    trackRelease(() => keyGate.resolve(null))
    const ensureSessionSigningKey = vi.fn(() => {
      keyStarted.resolve()
      return keyGate.promise
    })

    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({
      queryClient,
      key: signingKey,
      ensureSessionSigningKey,
    })

    await keyStarted.promise

    await seedPlaintextCache(makeSnapshot({ ...userA, full_name: "Cached A" }))
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: localStorage.getItem(PROFILE_CACHE_STORAGE_KEY),
          storageArea: localStorage,
        })
      )
    })
    await waitFor(() => expect(view.result.current.user?.full_name).toBe("Cached A"))

    keyGate.resolve(signingKey)
    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(view.result.current.user?.full_name).toBe("Authoritative A")
  })

  it("reuses fresh currentUserQueryKey without fetching /users/me when userStateRef confirms the owner after cache identity is cleared", async () => {
    await seedPlaintextCache(makeSnapshot(userA))
    let usersMeCount = 0
    server.use(
      http.get("*/users/me", () => {
        usersMeCount += 1
        return HttpResponse.json(userA)
      })
    )

    const queryClient = trackClient(createQueryClient())
    const signingKeyRef: MutableRefObject<string | null> = { current: signingKey }
    const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
    const updateSessionSigningKey = vi.fn()
    const ensureSessionSigningKey = vi.fn(async () => signingKey)
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const view = renderHook(
      () => {
        const sync = useProfileSync(
          updateSessionSigningKey,
          signingKeyRef,
          promiseRef,
          ensureSessionSigningKey
        )
        const { setAuthOperation } = sync
        const appliedRef = useRef(false)
        useLayoutEffect(() => {
          if (appliedRef.current) return
          appliedRef.current = true
          setAuthOperation(true)
          setQueryCacheIdentity(null)
          queryClient.setQueryData(currentUserQueryKey, userA)
        }, [setAuthOperation])
        return sync
      },
      { wrapper }
    )

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))
    expect(usersMeCount).toBe(0)
  })

  it("evicts only the exact stale SSR stub at currentUserQueryKey during auto-fetch while preserving descendant preferences", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())
    queryClient.setQueryData([...currentUserQueryKey, "preferences"], { theme: "dark" })

    renderProfileSync({
      queryClient,
      key: null,
      ssrAuthHint: { isAuth: true, user: { role: "student" } },
    })

    await held.started.promise

    expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
    expect(queryClient.getQueryData([...currentUserQueryKey, "preferences"])).toEqual({
      theme: "dark",
    })
  })

  it("reverts currentUserQueryKey to the confirmed owner without marking an error when /users/me returns a different user after cache identity clears", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(new QueryClient())

    const view = await renderConfirmedOwnerBootstrap({
      initialUser: userB,
      queryClient,
    })

    await held.started.promise
    setQueryCacheIdentity(null)
    held.release(HttpResponse.json(userA))

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    const profileState = queryClient.getQueryState<UserState>(currentUserQueryKey)
    expect(profileState?.data).toEqual(view.expectedInitialUser)
    expect(profileState?.status).toBe("success")
    expect(profileState?.error).toBeNull()
    expect(view.result.current.user).toEqual(view.expectedInitialUser)
  })

  it("does not retry a confirmed-owner /users/me 401 failure and clears the user immediately", async () => {
    let usersMeCount = 0
    server.use(
      http.get("*/users/me", () => {
        usersMeCount += 1
        if (usersMeCount === 1) {
          return HttpResponse.json({ detail: "Unauthorized" }, { status: 401 })
        }
        return HttpResponse.json(userB)
      })
    )

    const queryClient = trackClient(createQueryClient())
    const view = await renderConfirmedOwnerBootstrap({
      initialUser: userB,
      queryClient,
    })

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(usersMeCount).toBe(1)
    expect(view.result.current.user).toBeNull()
  })

  it("skips signing-key acquisition and keeps the initial profile when cache identity moves to another user before /users/me settles", async () => {
    const initialA: User = { ...userA, full_name: "Initial A" }
    const serverA: User = { ...userA, full_name: "Server A" }
    const held = installHeldUsersMe(serverA)
    trackRelease(() => held.release())
    const ensureSessionSigningKey = vi.fn(async () => signingKey)
    const queryClient = trackClient(new QueryClient())

    const view = await renderConfirmedOwnerBootstrap({
      initialUser: initialA,
      queryClient,
      ensureSessionSigningKey,
    })

    await held.started.promise
    setQueryCacheIdentity(userB.id)
    held.release(HttpResponse.json(serverA))

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(ensureSessionSigningKey).not.toHaveBeenCalled()
    expect(view.result.current.user?.full_name).toBe("Initial A")
  })

  it("does not adopt a foreign tab browser generation when ensureSessionSigningKey resolves to null", async () => {
    server.use(http.get("*/users/me", () => HttpResponse.json(userA)))
    const keyStarted = createDeferred<void>()
    const keyGate = createDeferred<string | null>()
    trackRelease(() => keyGate.resolve(null))
    const ensureSessionSigningKey = vi.fn(() => {
      keyStarted.resolve()
      return keyGate.promise
    })

    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({
      queryClient,
      key: null,
      ensureSessionSigningKey,
      isCurrentSigningSession: () => true,
    })

    await keyStarted.promise
    localStorage.setItem(
      SESSION_GENERATION_STORAGE_KEY,
      JSON.stringify({ nonce: "foreign-tab-gen", hash: null })
    )
    keyGate.resolve(null)

    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(view.result.current.user).toBeNull()
  })

  it("keeps a newer cross-tab user when a cold-mount /users/me response finishes for a different user after key acquisition", async () => {
    server.use(http.get("*/users/me", () => HttpResponse.json(userA)))
    const keyStarted = createDeferred<void>()
    const keyGate = createDeferred<string | null>()
    trackRelease(() => keyGate.resolve(null))
    const ensureSessionSigningKey = vi.fn(() => {
      keyStarted.resolve()
      return keyGate.promise
    })

    const queryClient = trackClient(createQueryClient())
    const view = renderProfileSync({
      queryClient,
      key: signingKey,
      ensureSessionSigningKey,
    })

    await keyStarted.promise
    await seedPlaintextCache(makeSnapshot(userB))
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PROFILE_CACHE_STORAGE_KEY,
          newValue: localStorage.getItem(PROFILE_CACHE_STORAGE_KEY),
          storageArea: localStorage,
        })
      )
    })
    await waitFor(() => expect(view.result.current.user?.id).toBe(userB.id))

    keyGate.resolve(null)
    await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))

    expect(view.result.current.user?.id).toBe(userB.id)
  })

  it("suspends the active profile bootstrap lease immediately when unmounted while /users/me is still pending", async () => {
    const held = installHeldUsersMe(userA)
    trackRelease(() => held.release())
    const queryClient = trackClient(createQueryClient())

    const view = renderProfileSync({ queryClient, key: null })
    await held.started.promise

    expect(hasActiveProfileBootstrap(queryClient)).toBe(true)

    view.unmount()

    expect(hasActiveProfileBootstrap(queryClient)).toBe(false)
  })

  it("skips signing-key acquisition when the browser generation is accepted between fetchOwnedProfile and the post-fetch identity guard", async () => {
    rotateBrowserSession()
    localStorage.setItem(
      SESSION_GENERATION_STORAGE_KEY,
      JSON.stringify({ nonce: "gen-2", hash: null })
    )
    await seedPlaintextCache(makeSnapshot(userA))

    const held = installHeldUsersMe(userB)
    trackRelease(() => held.release())
    const ensureSessionSigningKey = vi.fn(async () => signingKey)
    const queryClient = trackClient(createQueryClient())

    const view = renderProfileSync({
      queryClient,
      key: signingKey,
      ensureSessionSigningKey,
    })

    await held.started.promise

    let accepted = false
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        !accepted &&
        event.type === "updated" &&
        event.action.type === "success" &&
        event.query.queryKey[0] === "auth"
      ) {
        accepted = true
        acceptBrowserSessionGeneration()
      }
    })

    try {
      held.release(HttpResponse.json(userB))
      await waitFor(() => expect(view.result.current.bootstrapPending).toBe(false))
    } finally {
      unsubscribe()
    }

    expect(accepted).toBe(true)
    expect(ensureSessionSigningKey).not.toHaveBeenCalled()
  })
})
