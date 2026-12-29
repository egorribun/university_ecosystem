import { onlineManager, type QueryClient } from "@tanstack/react-query"
import { AxiosHeaders, type AxiosResponse } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { currentUserQueryKey } from "@/api/hooks/users"
import { createQueryClient } from "@/app/queryClient"
import { scheduleGroupsQueryKey, scheduleQueryKey } from "@/components/schedule/scheduleUtils"
import type { RouterContext } from "@/router"

vi.mock("@/pages/Schedule", () => ({ default: () => null }))

import { Route } from "../_auth/schedule"

const TIMEOUT_SENTINEL = "timed-out"

type MockUser = { id: string; group_id: string | null }

function mockResponse<T>(data: T, url: string): AxiosResponse<T> {
  return {
    data,
    status: 200,
    statusText: "OK",
    headers: {},
    config: { headers: new AxiosHeaders(), url },
  }
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs = 100
): Promise<T | typeof TIMEOUT_SENTINEL> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

const clients: QueryClient[] = []

function makeClient(): QueryClient {
  const client = createQueryClient()
  clients.push(client)
  return client
}

function runLoader(queryClient: QueryClient): Promise<void> {
  const loader = Route.options.loader as (args: { context: RouterContext }) => Promise<void>
  return loader({
    context: {
      queryClient,
      auth: { isAuth: true, user: { role: "student" }, loading: false },
    },
  })
}

describe("schedule route loader network handling", () => {
  beforeEach(() => {
    vi.stubEnv("SSR", false)
    window.localStorage.clear()
    onlineManager.setOnline(true)
  })

  afterEach(() => {
    // Destroy paused queries before restoring connectivity so no late requests fire.
    clients.forEach((client) => client.clear())
    clients.length = 0
    onlineManager.setOnline(true)
    window.localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it("settles promptly with zero requests when offline on a cold cache", async () => {
    const apiGet = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
      throw new Error(`Unexpected offline request: ${url}`)
    })
    onlineManager.setOnline(false)
    const queryClient = makeClient()

    const outcome = await raceWithTimeout(runLoader(queryClient))

    expect(outcome).not.toBe(TIMEOUT_SENTINEL)
    expect(apiGet).not.toHaveBeenCalled()
  })

  it("settles promptly when connectivity drops before requesting the group schedule", async () => {
    let resolveUser: (value: AxiosResponse<MockUser>) => void = () => undefined
    const userResponse = new Promise<AxiosResponse<MockUser>>((resolve) => {
      resolveUser = resolve
    })
    const apiGet = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
      if (url === "/users/me") return userResponse
      if (url === "/groups") return mockResponse([], url)
      throw new Error(`Unexpected request: ${url}`)
    })
    const queryClient = makeClient()

    const loaderPromise = runLoader(queryClient)
    await vi.waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith("/users/me", expect.any(Object))
      expect(apiGet).toHaveBeenCalledWith("/groups", expect.any(Object))
    })

    onlineManager.setOnline(false)
    resolveUser(mockResponse({ id: "user-1", group_id: "group-1" }, "/users/me"))

    const outcome = await raceWithTimeout(loaderPromise)

    expect(outcome).not.toBe(TIMEOUT_SENTINEL)
    expect(apiGet).not.toHaveBeenCalledWith("/schedule/group-1", expect.any(Object))
  })

  it("prefetches current user, groups, and group schedule when online", async () => {
    const user: MockUser = { id: "user-1", group_id: "group-1" }
    const groups = [{ id: "group-1", name: "CS-101" }]
    const lessons = [{ id: "lesson-1" }]
    const apiGet = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
      if (url === "/users/me") return mockResponse(user, url)
      if (url === "/groups") return mockResponse(groups, url)
      if (url === "/schedule/group-1") return mockResponse(lessons, url)
      throw new Error(`Unexpected request: ${url}`)
    })
    const queryClient = makeClient()

    await runLoader(queryClient)

    expect(apiGet).toHaveBeenCalledTimes(3)
    expect(apiGet).toHaveBeenCalledWith("/users/me", expect.any(Object))
    expect(apiGet).toHaveBeenCalledWith("/groups", expect.any(Object))
    expect(apiGet).toHaveBeenCalledWith("/schedule/group-1", expect.any(Object))
    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(user)
    expect(queryClient.getQueryData(scheduleGroupsQueryKey)).toEqual(groups)
    expect(queryClient.getQueryData(scheduleQueryKey("group-1"))).toEqual(lessons)
  })
})
