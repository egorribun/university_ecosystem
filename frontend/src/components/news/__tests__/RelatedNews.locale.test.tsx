import type { ReactNode } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider, useLanguage } from "@/contexts/LanguageContext"
import { RelatedNews } from "../RelatedNews"

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: ReactNode; params: { id: string } }) => (
    <a href={`/news/${params.id}`}>{children}</a>
  ),
}))

const article = {
  id: "news-1",
  title: "Новости кампуса",
  title_en: "Campus news",
  content: "Новости университета",
  created_at: "2026-01-15T10:00:00.000Z",
  image_url: null,
} as NewsItem

function LanguageHarness() {
  const { setLanguage } = useLanguage()
  return (
    <>
      <button type="button" onClick={() => setLanguage("ru")}>
        Русский
      </button>
      <button type="button" onClick={() => setLanguage("en")}>
        English
      </button>
      <RelatedNews items={[article]} />
    </>
  )
}

afterEach(() => {
  window.localStorage.removeItem("ue:language")
  document.cookie = "ue:language=; Path=/; Max-Age=0"
})

it("updates related-news dates in the campus zone when the interface language changes", () => {
  window.__UE_SELECTED_LANG__ = "en"
  window.localStorage.setItem("ue:language", "en")
  render(
    <CampusTimezoneProvider timeZone="Europe/Moscow">
      <LanguageProvider>
        <LanguageHarness />
      </LanguageProvider>
    </CampusTimezoneProvider>
  )

  let link = screen.getByRole("link", { name: /Campus news/ })
  // The English version reads the 24-hour clock too (owner decision 174).
  expect(within(link).getByText(/January 15, 2026/)).toHaveTextContent("January 15, 2026 at 13:00")

  fireEvent.click(screen.getByRole("button", { name: "Русский" }))
  link = screen.getByRole("link", { name: /Новости кампуса/ })
  expect(within(link).getByText(/15 января 2026/)).toHaveTextContent("13:00")

  fireEvent.click(screen.getByRole("button", { name: "English" }))
  link = screen.getByRole("link", { name: /Campus news/ })
  expect(within(link).getByText(/January 15, 2026/)).toHaveTextContent("January 15, 2026 at 13:00")
})
