import { Suspense } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  language: "ru",
  viewReady: true,
  viewPending: null as Promise<void> | null,
  releaseView: () => undefined,
  editData: undefined as { version?: string | null } | undefined,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: "admin" } }),
}))
vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: mocks.language }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@/hooks/useNewsInteraction", () => ({
  useNewsInteraction: () => ({
    interactions: { likes_count: 0, comments_count: 0, is_liked: false },
    toggleLikeAsync: vi.fn(() => Promise.resolve()),
  }),
}))
vi.mock("@/hooks/useBookmarks", () => ({
  useIsBookmarked: () => false,
  toggleNewsBookmark: vi.fn(),
}))
vi.mock("@/hooks/useNewsPreviewText", () => ({
  useNewsPreviewText: (content: string) => content,
}))
vi.mock("@/api/news", () => ({
  fetchNewsItem: vi.fn(),
}))
vi.mock("@/api/client", () => ({
  default: { delete: vi.fn() },
}))
vi.mock("@/components/news/NewsCardView", () => ({
  NewsCardView: (props: { editData: { version?: string | null } }) => {
    if (!mocks.viewReady) {
      mocks.viewPending ??= new Promise<void>((resolve) => {
        mocks.releaseView = () => {
          mocks.viewReady = true
          resolve()
        }
      })
      throw mocks.viewPending
    }
    mocks.editData = props.editData
    return <div data-testid="card-view">{props.editData.version ?? "none"}</div>
  },
}))

import NewsCard from "@/components/news/NewsCard"

const baseProps = {
  id: "news-1",
  title: "Заголовок",
  content: "Текст новости.",
  title_en: "Title",
  content_en: "Body.",
  created_at: "2026-08-03T12:00:00Z",
  image_url: "/news.png",
}

describe("NewsCard contracts", () => {
  beforeEach(() => {
    mocks.language = "ru"
    mocks.viewReady = true
    mocks.viewPending = null
    mocks.releaseView = () => undefined
    mocks.editData = undefined
  })

  it("renders NewsCardSkeleton in its own Suspense boundary while NewsCardView suspends", async () => {
    mocks.viewReady = false

    const { container } = render(
      <Suspense fallback={<div data-testid="outer-fallback" />}>
        <NewsCard {...baseProps} version="v1" />
      </Suspense>
    )

    expect(container.querySelector('article[aria-busy="true"]')).toBeInTheDocument()
    expect(screen.queryByTestId("outer-fallback")).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.viewPending).not.toBeNull())
    expect(container.querySelector('article[aria-busy="true"]')).toBeInTheDocument()
    expect(screen.queryByTestId("outer-fallback")).not.toBeInTheDocument()

    await act(async () => {
      mocks.releaseView()
      await mocks.viewPending
    })

    expect(await screen.findByTestId("card-view")).toHaveTextContent("v1")
    expect(container.querySelector('article[aria-busy="true"]')).not.toBeInTheDocument()
  })

  it("threads version into editData and refreshes it when only the version prop changes", async () => {
    const { rerender } = render(<NewsCard {...baseProps} version="v1" />)

    await waitFor(() => expect(screen.getByTestId("card-view")).toHaveTextContent("v1"))
    expect(mocks.editData?.version).toBe("v1")

    rerender(<NewsCard {...baseProps} version="v2" />)

    await waitFor(() => expect(screen.getByTestId("card-view")).toHaveTextContent("v2"))
    expect(mocks.editData?.version).toBe("v2")
  })
})
