import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi, beforeEach } from "vitest"

const { mockNavigate } = vi.hoisted(() => ({ mockNavigate: vi.fn() }))
const useTranslationMock = vi.hoisted(() =>
  vi.fn((namespaces: string[]) => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && "title" in opts ? `${key}:${String(opts.title)}` : key,
    namespaces,
  }))
)

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mockNavigate,
}))

import { NewsCardList } from "@/components/dashboard/NewsCardList"
import type { NewsItem } from "@/api/news"
import { checkA11y } from "@/tests/axeTest"

const NEWS = [
  {
    id: "n1",
    title: "Открытие новой лаборатории",
    content:
      "Очень длинный текст новости, который точно превышает сто десять символов, чтобы покрыть ветку усечения с многоточием в конце предложения.",
    created_at: "2026-01-15T10:00:00.000Z",
  },
  {
    id: "n2",
    title: "Короткая новость",
    content: "Коротко.",
    created_at: "2026-01-10T09:00:00.000Z",
  },
] as unknown as NewsItem[]

describe("NewsCardList", () => {
  beforeEach(() => {
    mockNavigate.mockClear()
    useTranslationMock.mockClear()
  })

  it("renders skeleton placeholders while loading", () => {
    const { container } = render(<NewsCardList news={[]} loading locale="en" />)
    expect(useTranslationMock).toHaveBeenCalledWith(["dashboard"])
    expect(container.querySelector('[role="presentation"]')).toBeInTheDocument()
    expect(container.querySelectorAll('[role="presentation"] > div')).toHaveLength(2)
    expect(container.querySelectorAll('[role="presentation"] .skeleton')).toHaveLength(8)
    // No interactive news rows during loading.
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("renders the empty-state message when there is no news and not loading", () => {
    render(<NewsCardList news={[]} loading={false} locale="en" />)
    expect(screen.getByText("dashboard:news.empty")).toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("renders one row per news item with truncated long content", async () => {
    render(<NewsCardList news={NEWS} loading={false} locale="en" />)
    expect(screen.getByRole("list", { name: "dashboard:aria.newsList" })).toBeInTheDocument()
    const items = screen.getAllByRole("button")
    expect(items).toHaveLength(NEWS.length)
    expect(screen.getByText(NEWS[0]!.title)).toBeInTheDocument()
    expect(screen.getByText(NEWS[1]!.title)).toBeInTheDocument()
    // Long content gets an ellipsis suffix, after the cut's trailing space.
    expect(await screen.findByText(/…$/)).toBeInTheDocument()
    const longContent = items[0]?.querySelector("span.text-sm.leading-relaxed")
    expect(longContent?.textContent).toBe(`${NEWS[0]!.content!.slice(0, 110).trimEnd()}…`)
    // Short content has no ellipsis.
    expect(await screen.findByText("Коротко.")).toBeInTheDocument()
    expect(items[0]).toHaveClass(
      "group",
      "flex",
      "items-center",
      "gap-4",
      "rounded-lg",
      "border-border-subtle",
      "bg-surface",
      "hover:bg-(--bg-surface-hover)",
      "text-left",
      "sm:gap-5"
    )
    expect(items[0]!.className).not.toMatch(/list-item-blue/)
    expect(screen.getByText(NEWS[0]!.title)).toHaveClass("font-semibold")
    expect(items[0]).toHaveAttribute("title", NEWS[0]!.title)
    expect(items[0]).toHaveAccessibleName(NEWS[0]!.title)
  })

  it("passes axe with row names that contain each visible title", async () => {
    const { container } = render(<NewsCardList news={NEWS} loading={false} locale="en" />)
    // Audit the settled rows, excerpts included.
    expect(await screen.findByText("Коротко.")).toBeInTheDocument()
    await checkA11y(container)
  })

  it("navigates to the news detail route when a row is clicked", async () => {
    const user = userEvent.setup()
    render(<NewsCardList news={NEWS} loading={false} locale="en" />)
    await user.click(screen.getByText(NEWS[0]!.title))
    expect(mockNavigate).toHaveBeenCalledWith({ to: "/news/$id", params: { id: "n1" } })
  })

  it("falls back to empty string when content is missing", () => {
    const missing = [
      { id: "n3", title: "Без контента", created_at: "2026-01-01T00:00:00.000Z" },
    ] as unknown as NewsItem[]
    render(<NewsCardList news={missing} loading={false} locale="en" />)
    expect(screen.getByText("Без контента")).toBeInTheDocument()
    const button = screen.getByRole("button")
    expect(button).toBeInTheDocument()
    expect(button.querySelector("span.text-sm.leading-relaxed")?.textContent).toBe("")
  })

  it("does not append an ellipsis to content exactly at the truncation boundary", async () => {
    const exact = "x".repeat(110)
    render(
      <NewsCardList
        news={[{ id: "exact", title: "Exact boundary", content: exact } as NewsItem]}
        loading={false}
        locale="en"
      />
    )

    const content = screen.getByRole("button").querySelector("span.text-sm.leading-relaxed")
    await waitFor(() => expect(content?.textContent).toBe(exact))
  })

  it("previews a Markdown body as its words, like the news feed cards", async () => {
    // The seeded GUU ranking article, as stored: Markdown with a heading,
    // emphasis and a table.
    const markdown = [
      "## Итоги рейтинга",
      "",
      "ГУУ занял **18-е место** среди вузов.",
      "",
      "| Показатель | Значение |",
      "| --- | --- |",
    ].join("\n")
    render(
      <NewsCardList
        news={[{ id: "md", title: "Рейтинг", content: markdown } as NewsItem]}
        loading={false}
        locale="ru"
      />
    )

    const excerpt = screen.getByRole("button").querySelector("span.text-sm.leading-relaxed")
    await waitFor(() =>
      expect(excerpt?.textContent).toBe(
        "Итоги рейтинга. ГУУ занял 18-е место среди вузов. Показатель Значение"
      )
    )
    expect(excerpt?.textContent).not.toMatch(/[#*|]/)
  })

  it("strips the markup the API keeps in rich-text bodies", async () => {
    // Bodies saved through the API pass nh3: whitelisted tags stay and text
    // is HTML-escaped.
    const html = "<p>Лекция <strong>завтра</strong> в 10:00 &amp; онлайн &gt; ссылка</p>"
    render(
      <NewsCardList
        news={[{ id: "html", title: "Лекция", content: html } as NewsItem]}
        loading={false}
        locale="ru"
      />
    )

    const excerpt = screen.getByRole("button").querySelector("span.text-sm.leading-relaxed")
    await waitFor(() =>
      expect(excerpt?.textContent).toBe("Лекция завтра в 10:00 & онлайн > ссылка")
    )
  })

  it("cuts a long preview on code points so an emoji is never split", async () => {
    const emoji = "🎓".repeat(111)
    render(
      <NewsCardList
        news={[{ id: "emoji", title: "Выпускной", content: emoji } as NewsItem]}
        loading={false}
        locale="ru"
      />
    )

    const excerpt = screen.getByRole("button").querySelector("span.text-sm.leading-relaxed")
    await waitFor(() => expect(excerpt?.textContent).toBe(`${"🎓".repeat(110)}…`))
  })
})
