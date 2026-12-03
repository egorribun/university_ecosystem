import { Profiler, useEffect, type ProfilerOnRenderCallback } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import { QueryClientProvider, useQuery } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { createQueryClient } from "@/app/queryClient"
import { AuthProvider, currentUserQueryKey, useAuth } from "@/contexts/AuthContext"
import { testUser } from "@/tests/mocks/handlers"
import type { AuthContextType } from "@/types/Auth"

// R33 (§7 «оптимизировать перерисовку… при обновлении данных»). The traceability gap asks to
// "count profile re-renders during an update with a React profiler hook in a test build".
// The real AuthProvider is rendered with an auth consumer and an unrelated query consumer,
// each inside its own <Profiler>, and the commits caused by one profile update are counted.
//
// Budget: one update is one commit of its consumers. The provider publishes the committed
// profile and the Zustand mirror that useAuth also reads in the same commit, so a second
// commit, a remount, or any commit of the unrelated subtree is an extra re-render.
const PROFILE_UPDATE_COMMIT_BUDGET = 1

const signingKey = Array.from({ length: 32 }, (_, index) =>
  ((index * 13 + 7) % 16).toString(16)
).join("")

type SetUser = AuthContextType["setUser"]

function ProfileName({ onSetUser }: { onSetUser: (setUser: SetUser) => void }) {
  const { user, setUser } = useAuth()
  useEffect(() => {
    onSetUser(setUser)
  }, [onSetUser, setUser])
  return <p data-testid="profile-name">{user?.full_name ?? ""}</p>
}

function UnrelatedPanel({
  onMount,
  queryFn,
}: {
  onMount: () => void
  queryFn: () => Promise<string>
}) {
  useEffect(() => {
    onMount()
  }, [onMount])
  const { data } = useQuery({ queryKey: ["r33-unrelated-panel"], queryFn })
  return <p data-testid="unrelated-panel">{data ?? ""}</p>
}

describe("AuthProvider profile update render budget", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.spyOn(api, "post").mockResolvedValue({ data: {} } as never)
    vi.spyOn(api, "get").mockImplementation((url) => {
      if (url === "/users/me") return Promise.resolve({ data: testUser } as never)
      if (url === "/auth/session/signing-key") {
        return Promise.resolve({ data: { signing_key: signingKey } } as never)
      }
      return Promise.reject(new Error(`Unexpected GET: ${url}`))
    })
  })

  afterEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it("re-renders only profile consumers, without a remount or a refetch", async () => {
    const commits: string[] = []
    const onRender: ProfilerOnRenderCallback = (id, phase) => {
      commits.push(id + ":" + phase)
    }
    const unrelatedMounts = vi.fn()
    const unrelatedQuery = vi.fn(async () => "unrelated data")
    const captured: { setUser: SetUser | null } = { setUser: null }
    const captureSetUser = (setUser: SetUser) => {
      captured.setUser = setUser
    }
    const queryClient = createQueryClient()
    const profileGets = () =>
      vi.mocked(api.get).mock.calls.filter(([url]) => url === "/users/me").length

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Profiler id="profile" onRender={onRender}>
            <ProfileName onSetUser={captureSetUser} />
          </Profiler>
          <Profiler id="unrelated" onRender={onRender}>
            <UnrelatedPanel onMount={unrelatedMounts} queryFn={unrelatedQuery} />
          </Profiler>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId("profile-name")).toHaveTextContent(testUser.full_name ?? "")
    )
    await waitFor(() =>
      expect(screen.getByTestId("unrelated-panel")).toHaveTextContent("unrelated data")
    )
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    expect(unrelatedMounts).toHaveBeenCalledTimes(1)
    const profileGetsBeforeUpdate = profileGets()
    expect(profileGetsBeforeUpdate).toBeGreaterThan(0)
    const unrelatedFetchesBeforeUpdate = unrelatedQuery.mock.calls.length
    const setUser = captured.setUser
    if (setUser === null) throw new Error("the auth consumer did not expose setUser")
    commits.length = 0

    const updatedName = "Обновлённое Имя"
    await act(async () => {
      setUser({ ...testUser, full_name: updatedName })
    })
    await waitFor(() => expect(screen.getByTestId("profile-name")).toHaveTextContent(updatedName))
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))

    expect(queryClient.getQueryData(currentUserQueryKey)).toMatchObject({
      id: testUser.id,
      full_name: updatedName,
    })
    expect(profileGets(), "the update reuses the response instead of a profile GET").toBe(
      profileGetsBeforeUpdate
    )
    expect(unrelatedQuery, "unrelated queries are not refetched").toHaveBeenCalledTimes(
      unrelatedFetchesBeforeUpdate
    )
    expect(unrelatedMounts, "the provider keeps its subtree mounted").toHaveBeenCalledTimes(1)
    expect(commits.filter((commit) => commit.startsWith("unrelated:"))).toEqual([])
    const profileCommits = commits.filter((commit) => commit.startsWith("profile:"))
    expect(profileCommits).not.toContain("profile:mount")
    expect(profileCommits).toHaveLength(PROFILE_UPDATE_COMMIT_BUDGET)
  })
})
