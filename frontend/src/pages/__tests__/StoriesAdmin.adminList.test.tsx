type StoriesApiModule = typeof import("@/api/stories")
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError } from "axios"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ChangeEventHandler, ReactNode } from "react"
import enCommon from "@/i18n/locales/en/common.json"
import enStories from "@/i18n/locales/en/stories.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import ruStories from "@/i18n/locales/ru/stories.json"
import type { StoryItem } from "@/types/Story"
import StoriesAdmin from "../StoriesAdmin"

type SupportedLocale = "en" | "ru"
type TranslationOptions = Record<string, string | number>

const LOCALE_BUNDLES: Record<SupportedLocale, Record<string, Record<string, unknown>>> = {
  en: {
    stories: enStories,
    common: enCommon,
  },
  ru: {
    stories: ruStories,
    common: ruCommon,
  },
}

function translateFromRealBundles(
  locale: SupportedLocale,
  key: string,
  options?: TranslationOptions
): string {
  const separatorIndex = key.indexOf(":")
  const namespace = separatorIndex >= 0 ? key.slice(0, separatorIndex) : "stories"
  const path = separatorIndex >= 0 ? key.slice(separatorIndex + 1) : key
  const bundle = LOCALE_BUNDLES[locale][namespace]
  if (!bundle || !path) return key

  let current: unknown = bundle
  for (const segment of path.split(".")) {
    if (current && typeof current === "object" && segment in current) {
      current = (current as Record<string, unknown>)[segment]
    } else {
      return key
    }
  }
  if (typeof current !== "string") return key
  if (!options) return current

  return current.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    name in options ? String(options[name]) : match
  )
}

const mocks = vi.hoisted(() => ({
  user: { id: "admin-1", role: "admin" } as {
    id: string
    role: "admin" | "student"
  } | null,
  localeCode: "en-US",
  getStories: vi.fn(),
  createStory: vi.fn(),
  deleteStory: vi.fn(),
  updateStory: vi.fn(),
  uploadStoryCover: vi.fn(),
  t: ((key: string) => key) as (key: string, options?: TranslationOptions) => string,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock("@/api/client", () => ({
  default: { get: mocks.getStories },
}))

vi.mock("@/api/stories", async (importOriginal) => ({
  ...(await importOriginal<StoriesApiModule>()),
  createStory: mocks.createStory,
  deleteStory: mocks.deleteStory,
  updateStory: mocks.updateStory,
  uploadStoryCover: mocks.uploadStoryCover,
}))

vi.mock("@/i18n/formatters", () => ({
  useLocaleFormatters: () => ({ localeCode: mocks.localeCode }),
}))

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt: string; srcRaw: string }) => <img alt={alt} src={srcRaw} />,
}))

vi.mock("@/components/settings", async () => {
  const { Button } = await import("@/components/settings/ui/Form")
  const { StatusMessage } = await import("@/components/settings/ui/Feedback")
  return {
    Alert: ({ children, severity }: { children: ReactNode; severity?: string }) => (
      <div role={severity === "error" ? "alert" : "status"}>{children}</div>
    ),
    StatusMessage,
    Button,
    CircularProgress: () => <div aria-label="loading" />,
    Divider: () => <hr />,
    SectionCard: ({ children }: { children: ReactNode }) => <section>{children}</section>,
    TextField: ({
      label,
      multiline,
      fullWidth,
      rows,
      type,
      value,
      onChange,
    }: {
      label?: string
      multiline?: boolean
      fullWidth?: boolean
      rows?: number
      type?: string
      value?: string
      onChange?: ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement>
    }) => (
      <label data-full-width={fullWidth ? "true" : undefined}>
        {label}
        {multiline ? (
          <textarea rows={rows} value={value} onChange={onChange} />
        ) : (
          <input type={type} value={value} onChange={onChange} />
        )}
      </label>
    ),
  }
})

vi.mock("@/components/ui/Card", () => ({
  Card: ({ children, className }: { children: ReactNode; className?: string }) => (
    <section className={className}>{children}</section>
  ),
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmText,
    cancelText,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    title: string
    confirmText: string
    cancelText: string
    onConfirm: () => void
    onCancel: () => void
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <button onClick={onCancel}>{cancelText}</button>
        <button onClick={onConfirm}>{confirmText}</button>
      </div>
    ) : null,
}))

const FIXED_NOW = new Date("2026-08-10T12:00:00.000Z")

function setLocale(locale: SupportedLocale) {
  mocks.localeCode = locale === "ru" ? "ru-RU" : "en-US"
  mocks.t = (key: string, options?: TranslationOptions) =>
    translateFromRealBundles(locale, key, options)
}

function makeStory(overrides: Partial<StoryItem> & Pick<StoryItem, "id" | "title">): StoryItem {
  return {
    short_text: "Campus announcement details",
    published_at: "2026-08-10T06:00:00.000Z",
    expires_at: "2026-08-11T06:00:00.000Z",
    is_active: true,
    created_at: "2026-08-10T06:00:00.000Z",
    ...overrides,
  }
}

const scheduledStory = makeStory({
  id: "story-scheduled",
  title: "Open day announcement",
  short_text: "Campus tour next week",
  published_at: "2026-08-11T12:00:00.000Z",
  expires_at: "2026-08-12T12:00:00.000Z",
  is_active: true,
  created_at: "2026-08-10T11:30:00.000Z",
})

const switchedOffStory = makeStory({
  id: "story-off",
  title: "Draft schedule notice",
  short_text: "Held back before release",
  published_at: "2026-08-10T08:00:00.000Z",
  expires_at: "2026-08-11T08:00:00.000Z",
  is_active: false,
  created_at: "2026-08-10T10:30:00.000Z",
})

const activeStory = makeStory({
  id: "story-active",
  title: "Library extended hours",
  short_text: "Open until midnight",
  published_at: "2026-08-10T06:00:00.000Z",
  expires_at: "2026-08-11T06:00:00.000Z",
  is_active: true,
  created_at: "2026-08-10T09:00:00.000Z",
})

const endedStory = makeStory({
  id: "story-ended",
  title: "Winter concert recap",
  short_text: "Photos from the hall",
  published_at: "2026-08-08T09:00:00.000Z",
  expires_at: "2026-08-09T09:00:00.000Z",
  is_active: true,
  created_at: "2026-08-08T09:00:00.000Z",
})

const ALL_STORIES_NEWEST_FIRST = [scheduledStory, switchedOffStory, activeStory, endedStory]

function formatLocalInput(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function renderStoriesAdmin() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return render(<StoriesAdmin />, { wrapper })
}

async function findStoryCard(title: string): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { level: 3, name: title })
  const card = heading.closest("section")
  if (!card) throw new Error(`Missing card container for story "${title}"`)
  return card
}

function expectVisibleAccessibleStatus(card: HTMLElement, expectedText: string): HTMLElement {
  const statusText = within(card).getByText(expectedText)
  expect(statusText).toBeVisible()
  let current: HTMLElement | null = statusText
  while (current) {
    expect(current).not.toHaveAttribute("aria-hidden", "true")
    if (typeof current.className === "string") {
      expect(current.className).not.toMatch(/\bsr-only\b/)
    }
    current = current.parentElement
  }
  return statusText
}

describe("StoriesAdmin admin list", () => {
  beforeEach(() => {
    mocks.user = { id: "admin-1", role: "admin" }
    setLocale("en")
    mocks.getStories.mockReset()
    mocks.createStory.mockReset()
    mocks.deleteStory.mockReset()
    mocks.updateStory.mockReset()
    mocks.uploadStoryCover.mockReset()
    mocks.getStories.mockResolvedValue({ data: [] })
    mocks.createStory.mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockResolvedValue(undefined)
    mocks.updateStory.mockResolvedValue(undefined)
  })

  it("fetches /stories/all with no-cache, no-store headers instead of /stories", async () => {
    mocks.getStories.mockResolvedValue({ data: [activeStory] })

    renderStoriesAdmin()
    await findStoryCard(activeStory.title)

    expect(mocks.getStories).toHaveBeenCalledWith("/stories/all", {
      params: { limit: 100, offset: 0 },
      headers: { "Cache-Control": "no-cache, no-store" },
    })
    expect(mocks.getStories).not.toHaveBeenCalledWith("/stories", expect.anything())
  })

  it("loads additional pages of stories from /stories/all and hides Load more on a short page", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      makeStory({
        id: `story-${index + 1}`,
        title: `Campus story ${index + 1}`,
      })
    )
    const extraStory = makeStory({
      id: "story-101",
      title: "Campus story 101",
    })
    mocks.getStories
      .mockResolvedValueOnce({ data: firstPage })
      .mockResolvedValueOnce({ data: [extraStory] })

    renderStoriesAdmin()

    expect(
      await screen.findByRole("heading", { level: 2, name: /^All stories\s*100$/ })
    ).toBeInTheDocument()
    expect(mocks.getStories).toHaveBeenNthCalledWith(1, "/stories/all", {
      params: { limit: 100, offset: 0 },
      headers: { "Cache-Control": "no-cache, no-store" },
    })

    const loadMoreButton = screen.getByRole("button", { name: enCommon.buttons.loadMore })
    expect(loadMoreButton).toBeInTheDocument()
    fireEvent.click(loadMoreButton)

    await findStoryCard(extraStory.title)
    expect(mocks.getStories).toHaveBeenCalledTimes(2)
    expect(mocks.getStories).toHaveBeenNthCalledWith(2, "/stories/all", {
      params: { limit: 100, offset: 100 },
      headers: { "Cache-Control": "no-cache, no-store" },
    })
    expect(
      screen.getByRole("heading", { level: 2, name: /^All stories\s*101$/ })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enCommon.buttons.loadMore })
    ).not.toBeInTheDocument()
  })

  it.each([
    {
      locale: "ru" as const,
      expected: {
        scheduled: "запланирована",
        switchedOff: "снята с публикации",
        active: "идёт",
        ended: "закончилась",
      },
    },
    {
      locale: "en" as const,
      expected: {
        scheduled: "scheduled",
        switchedOff: "unpublished",
        active: "active",
        ended: "ended",
      },
    },
  ])(
    "displays all four story states in newest-first server order with visible accessible labels ($locale)",
    async ({ locale, expected }) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        vi.setSystemTime(FIXED_NOW)
        setLocale(locale)
        mocks.getStories.mockResolvedValue({ data: ALL_STORIES_NEWEST_FIRST })

        renderStoriesAdmin()

        const scheduledCard = await findStoryCard(scheduledStory.title)
        const switchedOffCard = await findStoryCard(switchedOffStory.title)
        const activeCard = await findStoryCard(activeStory.title)
        const endedCard = await findStoryCard(endedStory.title)

        const grid = scheduledCard.parentElement
        expect(grid).not.toBeNull()
        const headings = within(grid!).getAllByRole("heading", { level: 3 })
        expect(headings.map((heading) => heading.textContent)).toEqual([
          scheduledStory.title,
          switchedOffStory.title,
          activeStory.title,
          endedStory.title,
        ])

        expectVisibleAccessibleStatus(scheduledCard, expected.scheduled)
        expectVisibleAccessibleStatus(switchedOffCard, expected.switchedOff)
        expectVisibleAccessibleStatus(activeCard, expected.active)
        expectVisibleAccessibleStatus(endedCard, expected.ended)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each([
    {
      label: "published_at 1 ms in the future is scheduled",
      publishedAt: "2026-08-10T12:00:00.001Z",
      expiresAt: "2026-08-11T12:00:00.000Z",
      locale: "ru" as const,
      expected: "запланирована",
    },
    {
      label: "published_at 1 ms in the future is scheduled",
      publishedAt: "2026-08-10T12:00:00.001Z",
      expiresAt: "2026-08-11T12:00:00.000Z",
      locale: "en" as const,
      expected: "scheduled",
    },
    {
      label: "published_at equal to now is active",
      publishedAt: "2026-08-10T12:00:00.000Z",
      expiresAt: "2026-08-11T12:00:00.000Z",
      locale: "ru" as const,
      expected: "идёт",
    },
    {
      label: "published_at equal to now is active",
      publishedAt: "2026-08-10T12:00:00.000Z",
      expiresAt: "2026-08-11T12:00:00.000Z",
      locale: "en" as const,
      expected: "active",
    },
    {
      label: "expires_at 1 ms in the future is active",
      publishedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-10T12:00:00.001Z",
      locale: "ru" as const,
      expected: "идёт",
    },
    {
      label: "expires_at 1 ms in the future is active",
      publishedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-10T12:00:00.001Z",
      locale: "en" as const,
      expected: "active",
    },
    {
      label: "expires_at equal to now is ended",
      publishedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-10T12:00:00.000Z",
      locale: "ru" as const,
      expected: "закончилась",
    },
    {
      label: "expires_at equal to now is ended",
      publishedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-10T12:00:00.000Z",
      locale: "en" as const,
      expected: "ended",
    },
  ])(
    "evaluates exact boundary: $label ($locale)",
    async ({ publishedAt, expiresAt, locale, expected }) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        vi.setSystemTime(FIXED_NOW)
        setLocale(locale)
        const boundaryStory = makeStory({
          id: "story-boundary",
          title: "Boundary check notice",
          short_text: "Exact transition moment",
          published_at: publishedAt,
          expires_at: expiresAt,
          is_active: true,
        })
        mocks.getStories.mockResolvedValue({ data: [boundaryStory] })

        renderStoriesAdmin()
        const card = await findStoryCard(boundaryStory.title)

        expectVisibleAccessibleStatus(card, expected)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each([
    { state: "scheduled", target: scheduledStory },
    { state: "ended", target: endedStory },
    { state: "switched-off", target: switchedOffStory },
  ])("allows updating timer and deleting a $state story via ConfirmDialog", async ({ target }) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(FIXED_NOW)
      setLocale("en")
      mocks.getStories.mockResolvedValue({ data: [target] })

      renderStoriesAdmin()
      const card = await findStoryCard(target.title)

      const newExpiresIso = new Date(
        new Date(target.expires_at).getTime() + 2 * 60 * 60 * 1000
      ).toISOString()

      fireEvent.change(within(card).getByLabelText(enStories.form.expiresAt), {
        target: { value: formatLocalInput(newExpiresIso) },
      })
      fireEvent.click(
        within(card).getByRole("button", { name: enStories.list.actions.updateTimer })
      )

      await waitFor(() => {
        expect(mocks.updateStory).toHaveBeenCalledWith(target.id, {
          published_at: target.published_at,
          expires_at: newExpiresIso,
        })
      })

      fireEvent.click(within(card).getByRole("button", { name: enCommon.buttons.delete }))
      const dialog = screen.getByRole("alertdialog")
      fireEvent.click(within(dialog).getByRole("button", { name: enCommon.buttons.delete }))

      await waitFor(() => {
        expect(mocks.deleteStory).toHaveBeenCalledWith(target.id)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("disables unpublish for an already switched-off story and enables it for active and scheduled stories", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(FIXED_NOW)
      setLocale("en")
      mocks.getStories.mockResolvedValue({ data: ALL_STORIES_NEWEST_FIRST })

      renderStoriesAdmin()
      const scheduledCard = await findStoryCard(scheduledStory.title)
      const switchedOffCard = await findStoryCard(switchedOffStory.title)
      const activeCard = await findStoryCard(activeStory.title)

      expect(
        within(switchedOffCard).getByRole("button", { name: enStories.list.actions.unpublish })
      ).toBeDisabled()
      expect(
        within(activeCard).getByRole("button", { name: enStories.list.actions.unpublish })
      ).toBeEnabled()
      expect(
        within(scheduledCard).getByRole("button", { name: enStories.list.actions.unpublish })
      ).toBeEnabled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    {
      locale: "ru" as const,
      expectedHeadingPattern: /^Все сторис\s*0$/,
      expectedEmpty: "Сторис пока нет.",
    },
    {
      locale: "en" as const,
      expectedHeadingPattern: /^All stories\s*0$/,
      expectedEmpty: "No stories yet.",
    },
  ])(
    "renders the updated list heading and empty state ($locale)",
    async ({ locale, expectedHeadingPattern, expectedEmpty }) => {
      setLocale(locale)
      mocks.getStories.mockResolvedValue({ data: [] })

      renderStoriesAdmin()

      expect(await screen.findByText(expectedEmpty)).toBeInTheDocument()
      expect(
        screen.getByRole("heading", { level: 2, name: expectedHeadingPattern })
      ).toBeInTheDocument()
    }
  )

  it.each([
    {
      locale: "ru" as const,
      expectedError: ruStories.errors.loadFailed,
      emptyText: "Сторис пока нет.",
    },
    {
      locale: "en" as const,
      expectedError: enStories.errors.loadFailed,
      emptyText: "No stories yet.",
    },
  ])(
    "renders an error alert without empty state when loading fails ($locale)",
    async ({ locale, expectedError, emptyText }) => {
      setLocale(locale)
      mocks.getStories.mockRejectedValueOnce(new AxiosError("Request failed"))

      renderStoriesAdmin()

      const alert = await screen.findByRole("alert")
      expect(alert).toHaveTextContent(expectedError)
      expect(screen.queryByText(emptyText)).not.toBeInTheDocument()
    }
  )

  it.each([390, 1440])(
    "keeps wrapping header, breakable title, non-shrinking badge, and responsive grid at %ipx width",
    async (width) => {
      const originalWidth = window.innerWidth
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        vi.setSystemTime(FIXED_NOW)
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          writable: true,
          value: width,
        })
        window.dispatchEvent(new Event("resize"))

        setLocale("en")
        const longTitleStory = makeStory({
          id: "story-long",
          title: "AnnualUniversityResearchSymposiumAnnouncementWithoutBreakSpaces",
          short_text: "Details inside the campus portal",
        })
        mocks.getStories.mockResolvedValue({ data: [longTitleStory] })

        renderStoriesAdmin()

        const card = await findStoryCard(longTitleStory.title)
        const heading = within(card).getByRole("heading", {
          level: 3,
          name: longTitleStory.title,
        })
        expect(heading).toHaveClass("min-w-0", "break-words")

        const headerWrapper = heading.parentElement
        expect(headerWrapper).not.toBeNull()
        expect(headerWrapper).toHaveClass("flex-wrap")

        const statusText = expectVisibleAccessibleStatus(card, "active")
        const badge = statusText.closest(".rounded-full")
        expect(badge).not.toBeNull()
        expect(badge).toHaveClass("shrink-0")

        const grid = card.parentElement
        expect(grid).not.toBeNull()
        expect(grid).toHaveClass("grid-cols-1", "lg:grid-cols-2")
      } finally {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          writable: true,
          value: originalWidth,
        })
        window.dispatchEvent(new Event("resize"))
        vi.useRealTimers()
      }
    }
  )
})
