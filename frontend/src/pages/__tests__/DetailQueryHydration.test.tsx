import { act, type ReactElement } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { IsRestoringProvider, onlineManager, QueryClientProvider } from "@tanstack/react-query"
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client"
import { waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createQueryClient } from "@/app/queryClient"
import EventDetail from "../EventDetail"
import NewsDetail from "../NewsDetail"

const state = vi.hoisted(() => ({
  id: "detail-1",
  request: vi.fn(() => new Promise<never>(() => {})),
}))

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: state.id }),
  useNavigate: () => () => {},
  useRouter: () => ({ history: { canGoBack: () => false, back: () => {} } }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "en" }) }))
vi.mock("@/api/hooks/news", () => ({
  newsDetailQueryOptions: (id: string) => ({
    queryKey: ["news", id],
    queryFn: state.request,
  }),
  useAnonymousReadMode: () => ({ anonymous: false }),
}))
vi.mock("@/api/hooks/events", async () => {
  const { useQuery } = await import("@tanstack/react-query")
  return {
    useEventDetailQuery: (id: string) =>
      useQuery({ queryKey: ["events", id], queryFn: state.request, enabled: !!id }),
    useEventNavigation: () => ({}),
  }
})
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/hooks/useRelatedEvents", () => ({ useRelatedEvents: () => [] }))
vi.mock("@/hooks/useEventRegistration", () => ({ useEventRegistration: () => ({}) }))
vi.mock("@/hooks/useNewsInteraction", () => ({ useNewsInteraction: () => ({}) }))
vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({ isBookmarked: () => false, toggleBookmark: () => {} }),
}))
vi.mock("@/hooks/useRelatedNews", () => ({ useRelatedNews: () => [] }))
vi.mock("@/hooks/useArticleNavigation", () => ({ useArticleNavigation: () => ({}) }))
vi.mock("@/hooks/useShare", () => ({
  useShare: () => ({}),
  resolveSiteShareUrl: () => "https://example.test/news/detail-1",
}))
vi.mock("@/utils/newsTransition", () => ({ setNewsHeroId: () => {} }))
vi.mock("@/utils/eventsTransition", () => ({ setEventsHeroId: () => {} }))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))

beforeEach(() => {
  state.id = "detail-1"
  state.request.mockReset()
  state.request.mockImplementation(() => new Promise<never>(() => {}))
})

describe.each([
  ["news", <NewsDetail key="news" />, "news:states.loadError"],
  ["event", <EventDetail key="event" />, "events:detail.messages.loadFailed"],
] as const)("%s detail query hydration", (name, page: ReactElement, errorLabel) => {
  it("hydrates during restoration, then handles an offline failure and retry", async () => {
    const serverClient = createQueryClient()
    const client = createQueryClient()
    const wasOnline = onlineManager.isOnline()
    // Keep the production offlineFirst mode and retry count; eliminate only the
    // delay so the test can observe the paused retry and reconnect promptly.
    client.setDefaultOptions({
      ...client.getDefaultOptions(),
      queries: { ...client.getDefaultOptions().queries, retryDelay: 0 },
    })
    expect(client.getDefaultOptions().queries?.networkMode).toBe("offlineFirst")
    state.request.mockRejectedValue(new Error("Detail request failed"))
    let finishRestore!: (value: undefined) => void
    const persister = {
      persistClient: async () => {},
      restoreClient: () => new Promise<undefined>((resolve) => (finishRestore = resolve)),
      removeClient: async () => {},
    }
    const container = document.createElement("div")
    const errors: unknown[] = []
    let root: Root | undefined
    try {
      onlineManager.setOnline(false)
      container.innerHTML = renderToString(
        <QueryClientProvider client={serverClient}>{page}</QueryClientProvider>
      )
      document.body.append(container)
      expect(container.querySelector(".animate-pulse")).not.toBeNull()
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
      expect(container.textContent).not.toContain(errorLabel)

      await act(async () => {
        root = hydrateRoot(
          container,
          <PersistQueryClientProvider client={client} persistOptions={{ persister }}>
            {page}
          </PersistQueryClientProvider>,
          { onRecoverableError: (error) => errors.push(error) }
        )
      })
      expect(errors).toEqual([])
      expect(container.querySelector(".animate-pulse")).not.toBeNull()
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
      expect(container.textContent).not.toContain(errorLabel)
      expect(state.request).not.toHaveBeenCalled()

      await act(async () => finishRestore(undefined))
      const queryKey = name === "news" ? ["news", state.id] : ["events", state.id]
      await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused"))
      expect(state.request).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain(errorLabel)

      await act(async () => onlineManager.setOnline(true))
      await waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe("error"))
      expect(state.request).toHaveBeenCalledTimes(2)
      expect(container.textContent).toContain(errorLabel)
      expect(errors).toEqual([])
    } finally {
      if (root) await act(async () => root?.unmount())
      onlineManager.setOnline(wasOnline)
      container.remove()
      serverClient.clear()
      client.clear()
    }
  })

  it("keeps an invalid id in the missing-data state during restoration", () => {
    state.id = ""
    const client = createQueryClient()
    try {
      const markup = renderToString(
        <QueryClientProvider client={client}>
          <IsRestoringProvider value>{page}</IsRestoringProvider>
        </QueryClientProvider>
      )
      expect(markup).toContain(errorLabel)
      expect(markup).not.toContain("animate-pulse")
    } finally {
      state.id = "detail-1"
      client.clear()
    }
  })

  it("keeps a settled query failure visible during restoration", async () => {
    state.id = "detail-1"
    // A remount normally retries a failed query, which changes it back to
    // pending. Disable that retry here to exercise the settled-error branch.
    const client = createQueryClient()
    client.setDefaultOptions({
      ...client.getDefaultOptions(),
      queries: { ...client.getDefaultOptions().queries, retryOnMount: false },
    })
    const queryKey = name === "news" ? ["news", state.id] : ["events", state.id]
    try {
      await client
        .fetchQuery({
          queryKey,
          queryFn: async () => {
            throw new Error("Detail request failed")
          },
          retry: false,
        })
        .catch(() => undefined)
      const markup = renderToString(
        <QueryClientProvider client={client}>
          <IsRestoringProvider value>{page}</IsRestoringProvider>
        </QueryClientProvider>
      )
      expect(markup).toContain(errorLabel)
      expect(markup).not.toContain("animate-pulse")
    } finally {
      client.clear()
    }
  })
})
