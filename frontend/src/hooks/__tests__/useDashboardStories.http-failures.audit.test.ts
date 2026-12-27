import { isCancelledError, QueryClient } from "@tanstack/react-query"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import api, { resetEtagCache } from "@/api/client"
import {
  createDashboardStoriesQueryKey,
  createDashboardStoriesQueryOptions,
  prefetchDashboardStories,
  type DashboardStory,
} from "@/hooks/useDashboardStories"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"
import type { UserState } from "@/types/Auth"

const ruDashboardStoriesKey = createDashboardStoriesQueryKey("ru")

type ObservedRequest = { method: string; path: string; body: string }
const expectedGet: ObservedRequest = { method: "GET", path: "/api/v1/stories", body: "" }
const observed: ObservedRequest[] = []
const queryClients: QueryClient[] = []
let previousAuthState = useAuthStore.getState()

async function recordRequest(request: Request) {
  observed.push({
    method: request.method,
    path: new URL(request.url).pathname,
    body: await request.clone().text(),
  })
}

function createClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClients.push(client)
  return client
}

const cachedStory: DashboardStory = {
  id: "44444444-4444-4444-8444-444444444444",
  created_at: "2026-10-01T00:00:00.000Z",
  expires_at: "2026-12-31T23:59:59.000Z",
  is_active: true,
  published_at: "2026-10-01T00:00:00.000Z",
  short_text: "Story cache fixture",
  title: "Campus bulletin",
  cover_url: null,
  cover_url_optimized: null,
  cta_url: null,
}

beforeEach(() => {
  previousAuthState = useAuthStore.getState()
  observed.length = 0
  localStorage.clear()
  acceptBrowserSessionGeneration()
  useAuthStore.setState({
    user: { ...testUser } as UserState,
    loading: false,
    pendingMfa: null,
    authOperation: false,
  })
})

afterEach(() => {
  server.resetHandlers()
  resetEtagCache()
  for (const client of queryClients.splice(0)) client.clear()
  const { user, loading, pendingMfa, authOperation } = previousAuthState
  useAuthStore.setState({ user, loading, pendingMfa, authOperation })
  localStorage.clear()
  acceptBrowserSessionGeneration()
})

async function verifyQueryError() {
  server.use(
    http.get("*/api/v1/stories", async ({ request }) => {
      await recordRequest(request)
      return HttpResponse.json(
        { detail: [{ loc: ["body"], msg: "intentional test rejection", type: "value_error" }] },
        { status: 422 }
      )
    })
  )
  const client = createClient()
  let rejected = false
  let failure: unknown
  try {
    await client.fetchQuery(createDashboardStoriesQueryOptions(client))
  } catch (error) {
    rejected = true
    failure = error
  }

  expect(observed).toEqual([expectedGet])
  expect(rejected).toBe(true)
  expect(failure).toMatchObject({ response: { status: 422 } })
  expect(client.getQueryState(ruDashboardStoriesKey)?.status).toBe("error")
  expect(client.getQueryData(ruDashboardStoriesKey)).toBeUndefined()
}

async function verifyNotModified() {
  server.use(
    http.get("*/api/v1/stories", async ({ request }) => {
      await recordRequest(request)
      return new HttpResponse(null, { status: 304 })
    })
  )
  const client = createClient()
  client.setQueryData(ruDashboardStoriesKey, [cachedStory], { updatedAt: 0 })

  // The query catches request errors and returns cached data. Record the raw
  // transport status on the real dashboard fetch so fallback cannot mask a rejected 304.
  const seenStatuses: number[] = []
  const observer = api.interceptors.response.use((response) => {
    if (response.config.url === "/api/v1/stories") {
      seenStatuses.push(response.status)
    }
    return response
  })
  try {
    await prefetchDashboardStories(client)
  } finally {
    api.interceptors.response.eject(observer)
  }

  expect(observed).toEqual([expectedGet])
  expect(seenStatuses).toEqual([304])
  const state = client.getQueryState(ruDashboardStoriesKey)
  expect(state?.status).toBe("success")
  expect(state?.error).toBeNull()
  expect(state?.data).toEqual([cachedStory])
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function verifyTransportCancellation() {
  const requestStarted = deferred<boolean>()
  const releaseResponse = deferred<void>()
  let transportSignal: { readonly aborted: boolean } | undefined
  const observer = api.interceptors.request.use((config) => {
    if (config.method === "get" && config.url?.endsWith("/stories")) {
      transportSignal = config.signal
    }
    return config
  })

  server.use(
    http.get("*/api/v1/stories", async () => {
      requestStarted.resolve(true)
      await releaseResponse.promise
      return HttpResponse.json([])
    })
  )
  const client = createClient()
  const result = client
    .fetchQuery(createDashboardStoriesQueryOptions(client))
    .catch((error: unknown) => error)

  try {
    expect(await Promise.race([requestStarted.promise, result])).toBe(true)
    await client.cancelQueries({ queryKey: ruDashboardStoriesKey })
    expect(isCancelledError(await result)).toBe(true)
    expect(transportSignal?.aborted).toBe(true)
  } finally {
    releaseResponse.resolve()
    api.interceptors.request.eject(observer)
    await result
  }
}

describe("dashboard stories generated-client results", () => {
  it("aborts the Story feed HTTP request when its query is cancelled", verifyTransportCancellation)
  it("records HTTP 422 as a query error, not an empty successful feed", verifyQueryError)
  it("accepts a real-client 304 and retains the cached story", verifyNotModified)
})
