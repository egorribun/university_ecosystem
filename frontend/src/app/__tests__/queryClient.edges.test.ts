import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clear } from "idb-keyval"
import { useAuthStore } from "@/stores/useAuthStore"
import { chatReplayCheckpointKey, recentSearchesKey } from "@/utils/accountLocalData"

vi.mock("@/db/purge", () => ({
  purgeOfflineDatabase: vi.fn(() => Promise.resolve()),
}))

import { purgeOfflineDatabase } from "@/db/purge"
import { idbPersister, setQueryCacheIdentity } from "../queryClient"

async function flushSignedOutBaseline() {
  useAuthStore.setState({ user: null, loading: false, sessionUnknown: false })
  setQueryCacheIdentity(null)
  await idbPersister.removeClient()
  localStorage.clear()
  sessionStorage.clear()
  await clear()
  vi.mocked(purgeOfflineDatabase).mockClear()
}

describe("queryClient sign-in offline purge edges", () => {
  beforeEach(async () => {
    await flushSignedOutBaseline()
  })

  afterEach(async () => {
    await idbPersister.removeClient()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false, sessionUnknown: false })
    localStorage.clear()
    sessionStorage.clear()
    await clear()
  })

  it("purges the offline database on sign-in for stale localStorage only", async () => {
    const staleKey = recentSearchesKey("account-a")
    localStorage.setItem(staleKey, JSON.stringify(["previous query"]))

    setQueryCacheIdentity("account-b")
    await idbPersister.removeClient()

    expect(localStorage.getItem(staleKey)).toBeNull()
    expect(purgeOfflineDatabase).toHaveBeenCalledOnce()
  })

  it("purges the offline database on sign-in for stale sessionStorage only", async () => {
    const staleKey = chatReplayCheckpointKey("account-a")
    sessionStorage.setItem(staleKey, JSON.stringify({ entries: [["chat-1", 5, "tok-a"]] }))

    setQueryCacheIdentity("account-b")
    await idbPersister.removeClient()

    expect(sessionStorage.getItem(staleKey)).toBeNull()
    expect(purgeOfflineDatabase).toHaveBeenCalledOnce()
  })
})
