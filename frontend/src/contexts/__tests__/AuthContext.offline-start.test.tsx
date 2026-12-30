import { PropsWithChildren } from "react"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { AxiosError, AxiosHeaders } from "axios"
import { clear, get, set } from "idb-keyval"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import api from "@/api/client"
import * as logger from "@/app/logger"
import {
  createQueryClient,
  getQueryCacheIdentity,
  idbPersister,
  setQueryCacheIdentity,
  subscribeQueryCacheIdentity,
} from "@/app/queryClient"
import {
  AuthProvider,
  PROFILE_CACHE_STORAGE_KEY,
  fetchCurrentUser,
  useAuth,
} from "@/contexts/AuthContext"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { persistUserToCacheAsync } from "@/hooks/auth/useProfileSync"
import { testUser } from "@/tests/mocks/handlers"

const OWNER = String(testUser.id)
const OTHER = "00000000-0000-4000-8000-000000000099"
const PROFILE_PATH = "/users/me"

/** What one account leaves in this browser, keyed the way the site keys it. */
const storageKeysOf = (owner: string) => [
  `news:bookmarks:${owner}`,
  `news:list:account:${owner}:ru`,
  `event:qr:event-1:${owner}`,
  `event:reg:event-1:${owner}`,
  `ue:recent-searches:${owner}`,
]
const snapshotKeyOf = (owner: string) => `reactQuery:v2:${encodeURIComponent(owner)}`

const leaveDataOf = async (owner: string) => {
  for (const key of storageKeysOf(owner)) localStorage.setItem(key, "[]")
  await set(snapshotKeyOf(owner), {
    timestamp: Date.now(),
    buster: "1.0.0",
    clientState: { queries: [], mutations: [] },
  })
}

const storedKeys = (owner: string) =>
  storageKeysOf(owner).filter((key) => localStorage.getItem(key) !== null)

const failure = (status: number, data: unknown = {}) =>
  new AxiosError("request failed", AxiosError.ERR_BAD_RESPONSE, undefined, undefined, {
    status,
    statusText: "failed",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  })

const networkFailure = () => new AxiosError("Network Error", AxiosError.ERR_NETWORK)

/** Answers `/users/me` with `profile` and lets every other request through to the mocks. */
const answerProfile = (profile: () => Promise<unknown>) => {
  const read = api.get.bind(api)
  return vi
    .spyOn(api, "get")
    .mockImplementation((async (url: string, config?: object) =>
      url === PROFILE_PATH ? ((await profile()) as never) : read(url, config)) as typeof api.get)
}

const start = () => {
  const queryClient = createQueryClient()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  )
  return renderHook(() => useAuth(), { wrapper })
}

const settled = () => waitFor(() => expect(useAuthStore.getState().loading).toBe(false))

/** Another tab of this origin reports that its session ended. */
const signOutInAnotherTab = () => {
  const channel = new BroadcastChannel("ecosystem.profile.sync")
  channel.postMessage({ type: "unauthorized", signedOut: true })
  channel.close()
}

const expectKept = async (owner: string) => {
  expect(storedKeys(owner)).toEqual(storageKeysOf(owner))
  expect(await get(snapshotKeyOf(owner))).toBeDefined()
}

const expectErased = async (owner: string) => {
  await waitFor(() => expect(storedKeys(owner)).toEqual([]))
  await waitFor(async () => expect(await get(snapshotKeyOf(owner))).toBeUndefined())
}

describe("a first profile load the server does not answer", () => {
  beforeEach(async () => {
    localStorage.clear()
    sessionStorage.clear()
    await clear()
    acceptBrowserSessionGeneration()
    useAuthStore.setState({ user: null, loading: true })
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
  })

  afterEach(() => {
    // Unmount first: resetting the store under a mounted provider updates React outside a test step.
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    vi.restoreAllMocks()
  })

  it.each([
    ["a 503 answer", () => failure(503)],
    ["a 502 answer of a proxy", () => failure(502, "<html></html>")],
    ["a 403 that is not about the session", () => failure(403, { type: "about:blank" })],
    ["a network error", networkFailure],
    ["a time-out", () => new AxiosError("timeout", AxiosError.ECONNABORTED)],
  ])("keeps what the account saved after %s", async (_name, error) => {
    await leaveDataOf(OWNER)
    answerProfile(() => Promise.reject(error()))

    const view = start()
    await settled()

    expect(view.result.current.user).toBeNull()
    expect(storedKeys(OWNER)).toEqual(storageKeysOf(OWNER))
    expect(await get(snapshotKeyOf(OWNER))).toBeDefined()
    // Nobody is confirmed, so nothing that was saved is readable.
    expect(getQueryCacheIdentity()).toBeNull()
    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
  })

  it("keeps what the account saved when a page answers instead of the profile", async () => {
    await leaveDataOf(OWNER)
    answerProfile(() => Promise.resolve({ status: 200, data: "<!doctype html>Sign in" }))

    const view = start()
    await settled()

    expect(view.result.current.user).toBeNull()
    await expectKept(OWNER)
  })

  it("keeps what the account saved when the browser starts offline", async () => {
    await leaveDataOf(OWNER)
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    answerProfile(() => Promise.reject(networkFailure()))

    start()
    await settled()

    expect(storedKeys(OWNER)).toEqual(storageKeysOf(OWNER))
    expect(await get(snapshotKeyOf(OWNER))).toBeDefined()
  })

  it.each([
    ["a 401", () => failure(401)],
    [
      "a 403 that revokes the session",
      () => failure(403, { type: "https://api.university.edu/probs/session-revoked" }),
    ],
  ])("erases what the account saved after %s", async (_name, error) => {
    await leaveDataOf(OWNER)
    answerProfile(() => Promise.reject(error()))

    start()
    await settled()

    await expectErased(OWNER)
  })

  it("keeps both accounts' data when another tab signs in during the load", async () => {
    await leaveDataOf(OWNER)
    await leaveDataOf(OTHER)
    let answer = (): void => undefined
    answerProfile(
      () => new Promise((resolve) => (answer = () => resolve({ data: testUser }))) as never
    )

    const view = start()
    await waitFor(() => expect(api.get).toHaveBeenCalled())
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "another-tab", hash: "another-hash" })
    )
    answer()
    await settled()

    expect(view.result.current.user).toBeNull()
    await expectKept(OWNER)
    await expectKept(OTHER)
  })

  it("keeps the data through a sign-in the server refuses", async () => {
    await leaveDataOf(OWNER)
    answerProfile(() => Promise.reject(failure(503)))
    vi.spyOn(api, "post").mockRejectedValue(failure(401))

    const view = start()
    await settled()
    await act(async () => {
      await expect(view.result.current.login("someone@example.test", "wrong")).rejects.toThrow()
    })

    await expectKept(OWNER)
  })

  const signInAs = async (id: string) => {
    let signedIn = false
    answerProfile(() =>
      signedIn ? Promise.resolve({ data: { ...testUser, id } }) : Promise.reject(failure(503))
    )
    vi.spyOn(api, "post").mockImplementation(async () => {
      signedIn = true
      return { status: 200, data: { user: { ...testUser, id } } } as never
    })
    const view = start()
    await settled()
    await act(async () => {
      await view.result.current.login("someone@example.test", "password")
    })
    await waitFor(() => expect(getQueryCacheIdentity()).toBe(id))
  }

  it("drops the kept data of the previous account when another one signs in", async () => {
    await leaveDataOf(OWNER)
    await leaveDataOf(OTHER)
    // Saved before bookmarks belonged to an account: the first one to sign in takes them.
    localStorage.setItem("news:bookmarks", "[]")

    await signInAs(OTHER)

    await expectErased(OWNER)
    await expectKept(OTHER)
    expect(localStorage.getItem("news:bookmarks")).not.toBeNull()
    expect(useAuthStore.getState().sessionUnknown).toBe(false)
  })

  it("keeps the data when the same account signs in after the failed load", async () => {
    await leaveDataOf(OWNER)

    await signInAs(OWNER)

    await expectKept(OWNER)
  })

  it("erases the data once another tab reports the end of the session", async () => {
    await leaveDataOf(OWNER)
    answerProfile(() => Promise.reject(failure(503)))
    start()
    await settled()

    act(signOutInAnotherTab)

    await expectErased(OWNER)
  })

  it("erases nothing when another tab's failed load drops the shared profile cache", async () => {
    let broken = false
    answerProfile(() =>
      broken ? Promise.reject(failure(503)) : Promise.resolve({ data: testUser })
    )
    const view = start()
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull())
    await leaveDataOf(OWNER)

    // What the other tab does on its own first load while the server is out.
    broken = true
    await expect(fetchCurrentUser()).rejects.toThrow()
    act(() => {
      localStorage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      window.dispatchEvent(new StorageEvent("storage", { key: PROFILE_CACHE_STORAGE_KEY }))
    })

    await waitFor(() => expect(view.result.current.user).toBeNull())
    expect(useAuthStore.getState().sessionUnknown).toBe(true)
    await expectKept(OWNER)

    act(signOutInAnotherTab)
    await expectErased(OWNER)
    expect(useAuthStore.getState().sessionUnknown).toBe(false)
  })

  it("keeps the envelope of the session that replaced this tab's own", async () => {
    answerProfile(() => Promise.resolve({ data: testUser }))
    start()
    await waitFor(() => expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).not.toBeNull())

    // Another tab signs in: a new generation and an envelope under its own key.
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "next", hash: null })
    )
    await persistUserToCacheAsync({ ...testUser, id: OTHER }, "next-signing-key")
    const next = localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)
    const read = vi.spyOn(Storage.prototype, "getItem")
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: PROFILE_CACHE_STORAGE_KEY }))
    })

    // A replaced session never opens the shared envelope, so it cannot delete it.
    expect(read).not.toHaveBeenCalledWith(PROFILE_CACHE_STORAGE_KEY)
    expect(localStorage.getItem(PROFILE_CACHE_STORAGE_KEY)).toBe(next)
  })

  it("does not publish the leaving account again when its session ends", async () => {
    answerProfile(() => Promise.resolve({ data: testUser }))
    const view = start()
    await waitFor(() => expect(getQueryCacheIdentity()).toBe(OWNER))
    const published: (string | null)[] = []
    const unsubscribe = subscribeQueryCacheIdentity(() => published.push(getQueryCacheIdentity()))
    onTestFinished(() => {
      unsubscribe()
    })

    act(() => view.result.current.endExpiredSession())
    await waitFor(() => expect(view.result.current.user).toBeNull())

    expect(published).toEqual([null])
  })
})
