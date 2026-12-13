import { act, cleanup, render, waitFor } from "@testing-library/react"
import { QueryClientProvider, useQuery } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearQueryClient, createQueryClient, setQueryCacheIdentity } from "../queryClient"
import { useNewsListQuery } from "@/api/hooks/news"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

const sdk = vi.hoisted(() => ({ news: vi.fn() }))
type GeneratedSdk = typeof import("@/api/generated/sdk.gen")
vi.mock("@/api/generated/sdk.gen", async (load) => ({
  ...(await load<GeneratedSdk>()),
  newsListApiV1NewsGet: sdk.news,
}))

type Request = { signal: AbortSignal; resolve: (value: string) => void }
const requests: Request[] = []
const fetchValue = ({ signal }: { signal: AbortSignal }) =>
  new Promise<string>((resolve, reject) => {
    requests.push({ signal, resolve })
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
  })

/** Nothing here re-renders on a cache clear, as with any component outside auth state. */
function Probe({ enabled = true }: { enabled?: boolean }) {
  const query = useQuery({
    queryKey: ["probe"],
    queryFn: fetchValue,
    enabled,
    retry: false,
    staleTime: 60_000,
  })
  return (
    <span data-testid="state">
      {query.status}/{query.fetchStatus}/{query.data ?? ""}
    </span>
  )
}

const settle = () =>
  act(async () => {
    // The rebuild is scheduled with setTimeout(0); a later timer always runs after it.
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

beforeEach(() => {
  requests.length = 0
  acceptBrowserSessionGeneration()
  useAuthStore.setState({ user: null, loading: false }, false)
  setQueryCacheIdentity(null)
})
afterEach(() => {
  cleanup()
  setQueryCacheIdentity(null)
  vi.restoreAllMocks()
})

describe("clearQueryClient", () => {
  it("fetches again for a mounted observer whose in-flight request the clear aborted", async () => {
    const client = createQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    await waitFor(() => expect(requests).toHaveLength(1))

    clearQueryClient(client)
    expect(requests[0]!.signal.aborted).toBe(true)
    await settle()

    expect(requests).toHaveLength(2)
    expect(view.getByTestId("state")).toHaveTextContent("pending/fetching/")
    act(() => requests[1]!.resolve("loaded"))
    await waitFor(() => expect(view.getByTestId("state")).toHaveTextContent("success/idle/loaded"))
  })

  it("leaves an observer that already re-rendered onto a fresh query alone", async () => {
    const client = createQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    await waitFor(() => expect(requests).toHaveLength(1))

    clearQueryClient(client)
    // A render rebuilds the query itself, before the deferred rebuild runs.
    view.rerender(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    await waitFor(() => expect(requests).toHaveLength(2))
    await settle()

    expect(requests).toHaveLength(2)
  })

  it("does not fetch for an observer that unmounted with the clear", async () => {
    const client = createQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    await waitFor(() => expect(requests).toHaveLength(1))

    clearQueryClient(client)
    view.unmount()
    await settle()

    expect(requests).toHaveLength(1)
  })

  it("does not fetch for a disabled observer", async () => {
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <Probe enabled={false} />
      </QueryClientProvider>
    )

    clearQueryClient(client)
    await settle()

    expect(requests).toHaveLength(0)
  })

  it("does not fetch again when the caller is signing out", async () => {
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    await waitFor(() => expect(requests).toHaveLength(1))

    clearQueryClient(client, { refetchLive: false })
    await settle()

    expect(requests).toHaveLength(1)
    expect(client.getQueryCache().getAll()).toHaveLength(0)
  })

  it("clears a client nothing observes without scheduling anything", () => {
    const client = createQueryClient()
    client.setQueryData(["unobserved"], "private")
    const timer = vi.spyOn(globalThis, "setTimeout")

    clearQueryClient(client)

    expect(client.getQueryData(["unobserved"])).toBeUndefined()
    expect(timer).not.toHaveBeenCalled()
  })
})

describe("cache identity retirement", () => {
  const mount = () => {
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    return client
  }

  it("refetches a mounted observer when another account takes over", async () => {
    setQueryCacheIdentity("account-a")
    mount()
    await waitFor(() => expect(requests).toHaveLength(1))

    setQueryCacheIdentity("account-b")
    expect(requests[0]!.signal.aborted).toBe(true)
    await settle()

    expect(requests).toHaveLength(2)
  })

  it("refetches a mounted observer when the same missing owner settles again", async () => {
    useAuthStore.setState({ user: null, loading: true })
    mount()
    await waitFor(() => expect(requests).toHaveLength(1))

    // A settled signed-out result retires private state although the owner stays null.
    useAuthStore.setState({ user: null, loading: false })
    expect(requests[0]!.signal.aborted).toBe(true)
    await settle()

    expect(requests).toHaveLength(2)
  })

  it("does not refetch for observers of the account that signed out", async () => {
    setQueryCacheIdentity("account-a")
    mount()
    await waitFor(() => expect(requests).toHaveLength(1))

    setQueryCacheIdentity(null)
    expect(requests[0]!.signal.aborted).toBe(true)
    await settle()

    expect(requests).toHaveLength(1)
  })
})

describe("news feed", () => {
  const page = {
    status: 200,
    data: {
      items: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          title: "Headline",
          content: "Body",
          created_at: "2026-12-07T09:30:00.000Z",
          image_url: null,
          image_url_optimized: null,
        },
      ],
      has_more: false,
      next_cursor: null,
    },
  }

  function Feed() {
    const { news, status, fetchStatus } = useNewsListQuery({ language: "en" })
    return (
      <span data-testid="feed">
        {status}/{fetchStatus}/{news.map((item) => item.title).join(",")}
      </span>
    )
  }

  it("loads the first page again after a cache clear cancelled its request", async () => {
    useAuthStore.setState({ user: { ...testUser, id: "reader" }, loading: false })
    setQueryCacheIdentity("reader")
    const signals: AbortSignal[] = []
    sdk.news.mockReset().mockImplementation(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal)
      return signals.length === 1
        ? new Promise((_, reject) =>
            signal.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError"))
            )
          )
        : Promise.resolve(page)
    })
    const client = createQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <Feed />
      </QueryClientProvider>
    )
    await waitFor(() => expect(sdk.news).toHaveBeenCalledTimes(1))

    clearQueryClient(client)
    await settle()

    await waitFor(() => expect(view.getByTestId("feed")).toHaveTextContent("success/idle/Headline"))
    expect(sdk.news).toHaveBeenCalledTimes(2)
    expect(signals[0]!.aborted).toBe(true)
  })
})
