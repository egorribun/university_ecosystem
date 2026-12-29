import { QueryClientProvider } from "@tanstack/react-query"
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client"
import { render, screen, waitFor } from "@testing-library/react"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueryClient, persistOptions, setQueryCacheIdentity } from "@/app/queryClient"
import { AuthProvider } from "@/contexts/AuthContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { forgetFirstLoad, holdFirstProfile } from "@/tests/firstLoad"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

const NEWS_ID = "019961d3-bb00-7000-8000-000000000020"

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: "019961d3-bb00-7000-8000-000000000020" }),
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
}))
vi.mock("@/hooks/useRelatedNews", () => ({ useRelatedNews: () => [] }))
vi.mock("@/hooks/useArticleNavigation", () => ({
  useArticleNavigation: () => ({ prevId: null, nextId: null, prevTitle: null, nextTitle: null }),
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/news/NewsDetailHeader", () => ({ NewsDetailHeader: () => null }))
vi.mock("@/components/news/NewsDetailHero", () => ({ NewsDetailHero: () => null }))
vi.mock("@/components/news/NewsDetailBody", () => ({ NewsDetailBody: () => null }))
vi.mock("@/components/news/NewsDetailNavigation", () => ({ NewsDetailNavigation: () => null }))
vi.mock("@/components/news/NewsDetailEditDialog", () => ({ NewsDetailEditDialog: () => null }))
vi.mock("@/components/news/RelatedNews", () => ({ RelatedNews: () => null }))

import NewsDetail from "../NewsDetail"

const COMMENT_FIELD = /comment|комментари/i

/** A full load of a news page, inside the persisted query cache of the app. */
function renderFirstLoad() {
  server.use(
    http.get(`*/news/${NEWS_ID}`, () =>
      HttpResponse.json({
        id: NEWS_ID,
        title: "Article",
        content: "Body",
        created_at: "2026-10-01T12:00:00Z",
        image_url_optimized: null,
        likes_count: 0,
        is_liked: false,
        comments_count: 0,
      })
    ),
    http.get(`*/news/${NEWS_ID}/interactions`, () =>
      HttpResponse.json({ likes_count: 0, is_liked: false, comments: [], comments_count: 0 })
    )
  )
  const client = createQueryClient()
  const answerProfile = holdFirstProfile(testUser)
  render(
    <PersistQueryClientProvider client={client} persistOptions={persistOptions}>
      <QueryClientProvider client={client}>
        <LanguageProvider>
          <AuthProvider>
            <NewsDetail />
          </AuthProvider>
        </LanguageProvider>
      </QueryClientProvider>
    </PersistQueryClientProvider>
  )
  return answerProfile
}

// The comment field is shown only once the account is confirmed, so nothing typed
// into it can be lost to the confirmation.
describe("NewsDetail while the signed-in user is being confirmed", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    setQueryCacheIdentity(null)
  })

  afterEach(() => {
    forgetFirstLoad()
    localStorage.clear()
    sessionStorage.clear()
  })

  it("shows the comment field only once the account is confirmed", async () => {
    const answerProfile = renderFirstLoad()
    await waitFor(() => expect(useAuthStore.getState().user?.id).toBe(SSR_STUB_USER_ID))
    // The page waits for the persisted cache, which waits for the account.
    await expect(
      screen.findByRole("textbox", { name: COMMENT_FIELD }, { timeout: 1500 })
    ).rejects.toThrow()

    await answerProfile()

    expect(await screen.findByRole("textbox", { name: COMMENT_FIELD })).toBeInTheDocument()
  })
})
