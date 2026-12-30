import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ChangeEventHandler, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { mockBrowserTimeZone } from "@/tests/helpers/browserTimeZone"
import type { StoryItem } from "@/types/Story"
import StoriesAdmin from "../StoriesAdmin"

/**
 * Story publish and expiry times are campus wall times. An administrator
 * whose browser is on UTC+2 and who types 23:30 on 1 December means 23:30 on the
 * campus clock, so the API receives the campus instant, the instant comes back
 * into the field as the same wall value, and the card shows the same campus date
 * instead of the browser's own (2 December 05:00 for a St. John's campus).
 */

type StoryPayload = {
  title: string
  short_text: string
  published_at: string
  expires_at: string
}

const mocks = vi.hoisted(() => ({
  stories: [] as StoryItem[],
  getStories: vi.fn(),
  createStory: vi.fn(),
  updateStory: vi.fn(),
  fetchCampusTimezone: vi.fn(),
  // A stable translator, as react-i18next provides: the list request depends on it.
  t: (key: string) => key,
}))

vi.mock("@/api/hooks/campusConfig", () => ({
  fetchCampusTimezone: mocks.fetchCampusTimezone,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "admin-1", role: "admin" } }),
}))
vi.mock("@/api/client", () => ({ default: { get: mocks.getStories } }))
vi.mock("@/api/stories", () => ({
  StoryCoverUploadError: class extends Error {},
  createStory: mocks.createStory,
  deleteStory: vi.fn(),
  updateStory: mocks.updateStory,
  uploadStoryCover: vi.fn(),
}))
vi.mock("@/i18n/formatters", () => ({ useLocaleFormatters: () => ({ localeCode: "en-US" }) }))
vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/media/SmartImage", () => ({ default: () => null }))
vi.mock("@/components/settings", () => ({
  Alert: ({ children }: { children: ReactNode }) => <div role="alert">{children}</div>,
  StatusMessage: ({ message }: { message: string | null }) =>
    message ? <div role="status">{message}</div> : null,
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  CircularProgress: () => null,
  Divider: () => null,
  SectionCard: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  TextField: ({
    label,
    type,
    value,
    onChange,
  }: {
    label: string
    type?: string
    value: string
    onChange: ChangeEventHandler<HTMLInputElement>
  }) => (
    <label>
      {label}
      <input type={type} value={value} onChange={onChange} />
    </label>
  ),
}))
vi.mock("@/components/ui/Badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))
vi.mock("@/components/ui/Card", () => ({
  Card: ({ children }: { children: ReactNode }) => <article>{children}</article>,
}))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))

// 23:50:20.5Z on 1 December: 02:50 on 2 December in Moscow, 01:50 in the browser.
const FROZEN_NOW = new Date("2026-12-01T23:50:20.500Z")
// Europe/Helsinki is UTC+2 in December, like the browser of the stage-4 review run.
const BROWSER_ZONE = "Europe/Helsinki"

// The administrator types these wall times on either side of campus midnight.
const WALL_PUBLISHED = "2026-12-01T23:30"
const WALL_EXPIRES = "2026-12-02T00:30"
const CAMPUS_MIDNIGHT = "2026-12-02T00:00"
// en-US medium date and short time, on the 24-hour clock (owner decision 174).
const PUBLISHED_TEXT = /^Dec 1, 2026, 23:30$/u
const EXPIRES_TEXT = /^Dec 2, 2026, 00:30$/u

const CAMPUS_CASES = [
  {
    // UTC-3:30 in December: no host runs there by accident, so a host-clock
    // read or write cannot agree with it.
    campusZone: "America/St_Johns",
    defaultPublished: "2026-12-01T20:20",
    defaultExpires: "2026-12-02T20:20",
    publishedAt: "2026-12-02T03:00:00.000Z",
    expiresAt: "2026-12-02T04:00:00.000Z",
    midnight: "2026-12-02T03:30:00.000Z",
    // What a browser-clock card would have said for the same instant.
    browserPublishedText: /^Dec 2, 2026, 05:00$/u,
  },
  {
    campusZone: "Europe/Moscow",
    defaultPublished: "2026-12-02T02:50",
    defaultExpires: "2026-12-03T02:50",
    publishedAt: "2026-12-01T20:30:00.000Z",
    expiresAt: "2026-12-01T21:30:00.000Z",
    midnight: "2026-12-01T21:00:00.000Z",
    browserPublishedText: /^Dec 1, 2026, 22:30$/u,
  },
]

const storyAt = (publishedAt: string, expiresAt: string): StoryItem => ({
  id: "story-night",
  title: "Ночная сторис",
  short_text: "Текст сторис",
  published_at: publishedAt,
  expires_at: expiresAt,
  is_active: true,
  created_at: publishedAt,
})

function renderPage(campusZone: string | null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      {campusZone === null ? (
        <StoriesAdmin />
      ) : (
        <CampusTimezoneProvider timeZone={campusZone}>
          <StoriesAdmin />
        </CampusTimezoneProvider>
      )}
    </QueryClientProvider>
  )
}

/** Render with an empty story list and let its initial request settle inside act. */
async function renderEmptyPage(campusZone: string | null) {
  renderPage(campusZone)
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
  expect(screen.getByText("stories:list.empty")).toBeInTheDocument()
}

function fillNewStory(publishedAt: string, expiresAt: string) {
  fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
    target: { value: "Ночная сторис" },
  })
  fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
    target: { value: "Текст сторис" },
  })
  fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
    target: { value: publishedAt },
  })
  fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
    target: { value: expiresAt },
  })
  fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
}

let browser: ReturnType<typeof mockBrowserTimeZone>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(FROZEN_NOW)
  // The browser's own clock: its local reads and the display fallback zone.
  browser = mockBrowserTimeZone(BROWSER_ZONE)

  mocks.stories = []
  mocks.fetchCampusTimezone.mockReset()
  mocks.fetchCampusTimezone.mockResolvedValue(null)
  mocks.getStories.mockImplementation(async () => ({ data: mocks.stories }))
  mocks.createStory.mockImplementation(async (payload: StoryPayload) => {
    mocks.stories = [storyAt(payload.published_at, payload.expires_at)]
    return { id: "story-night" }
  })
  mocks.updateStory.mockResolvedValue(undefined)
})

afterEach(() => {
  browser.restore()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("StoriesAdmin campus wall times", () => {
  it.each(CAMPUS_CASES)(
    "sends the campus instant for wall times typed near midnight and reads it back: campus $campusZone",
    async (expected) => {
      await renderEmptyPage(expected.campusZone)

      // A new story starts at the current campus minute and runs for 24 hours.
      expect(screen.getByLabelText("stories:form.publishedAt")).toHaveValue(
        expected.defaultPublished
      )
      expect(screen.getByLabelText("stories:form.expiresAt")).toHaveValue(expected.defaultExpires)

      fillNewStory(WALL_PUBLISHED, WALL_EXPIRES)

      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
      expect(mocks.createStory).toHaveBeenCalledWith(
        expect.objectContaining({
          published_at: expected.publishedAt,
          expires_at: expected.expiresAt,
        })
      )

      // The refreshed list returns the stored instants: same wall values, same campus date.
      const card = await screen.findByRole("article")
      expect(within(card).getByLabelText("stories:form.publishedAt")).toHaveValue(WALL_PUBLISHED)
      expect(within(card).getByLabelText("stories:form.expiresAt")).toHaveValue(WALL_EXPIRES)
      expect(within(card).getByText(PUBLISHED_TEXT)).toBeInTheDocument()
      expect(within(card).getByText(EXPIRES_TEXT)).toBeInTheDocument()
      expect(within(card).queryByText(expected.browserPublishedText)).not.toBeInTheDocument()
    }
  )

  it.each(CAMPUS_CASES)(
    "keeps an untouched story timer and saves an edited one on the campus clock: campus $campusZone",
    async (expected) => {
      mocks.stories = [storyAt(expected.publishedAt, expected.expiresAt)]
      renderPage(expected.campusZone)

      const card = await screen.findByRole("article")
      const publishedInput = within(card).getByLabelText("stories:form.publishedAt")
      expect(publishedInput).toHaveValue(WALL_PUBLISHED)
      expect(within(card).getByLabelText("stories:form.expiresAt")).toHaveValue(WALL_EXPIRES)
      expect(within(card).getByText(PUBLISHED_TEXT)).toBeInTheDocument()

      const save = within(card).getByRole("button", { name: "stories:list.actions.updateTimer" })
      fireEvent.click(save)
      await waitFor(() =>
        expect(mocks.updateStory).toHaveBeenLastCalledWith("story-night", {
          published_at: expected.publishedAt,
          expires_at: expected.expiresAt,
        })
      )

      fireEvent.change(publishedInput, { target: { value: CAMPUS_MIDNIGHT } })
      fireEvent.click(save)
      await waitFor(() =>
        expect(mocks.updateStory).toHaveBeenLastCalledWith("story-night", {
          published_at: expected.midnight,
          expires_at: expected.expiresAt,
        })
      )
      expect(mocks.updateStory).toHaveBeenCalledTimes(2)
    }
  )

  it("rejects an expiry that is not after the publish time on the campus clock", async () => {
    await renderEmptyPage("Europe/Moscow")

    fillNewStory(WALL_EXPIRES, WALL_PUBLISHED)

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.expirationAfterPublish")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("follows the browser zone for both the fields and the card while the campus zone is unknown", async () => {
    await renderEmptyPage(null)

    expect(screen.getByLabelText("stories:form.publishedAt")).toHaveValue("2026-12-02T01:50")

    fillNewStory(WALL_PUBLISHED, WALL_EXPIRES)

    await waitFor(() =>
      expect(mocks.createStory).toHaveBeenCalledWith(
        expect.objectContaining({
          published_at: "2026-12-01T21:30:00.000Z",
          expires_at: "2026-12-01T22:30:00.000Z",
        })
      )
    )
    const card = await screen.findByRole("article")
    expect(within(card).getByLabelText("stories:form.publishedAt")).toHaveValue(WALL_PUBLISHED)
    expect(within(card).getByText(PUBLISHED_TEXT)).toBeInTheDocument()
  })

  it("submits a story timer edit in the zone active when it was typed even after the campus zone arrives", async () => {
    browser.restore()
    browser = mockBrowserTimeZone("America/New_York")
    let resolveZone!: (value: string | null) => void
    mocks.fetchCampusTimezone.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveZone = resolve
      })
    )
    mocks.stories = [storyAt("2026-08-01T10:00:00.000Z", "2026-08-02T10:00:00.000Z")]

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <CampusTimezoneProvider timeZone={null}>
          <StoriesAdmin />
        </CampusTimezoneProvider>
      </QueryClientProvider>
    )

    const card = await screen.findByRole("article")
    const publishedInput = within(card).getByLabelText("stories:form.publishedAt")
    const expiresInput = within(card).getByLabelText("stories:form.expiresAt")
    expect(expiresInput).toHaveValue("2026-08-02T06:00")

    fireEvent.change(publishedInput, { target: { value: "2026-08-01T07:00" } })

    await act(async () => {
      resolveZone("Europe/Moscow")
      await Promise.resolve()
    })
    await waitFor(() => expect(expiresInput).toHaveValue("2026-08-02T13:00"))
    await waitFor(() => expect(publishedInput).toHaveValue("2026-08-01T14:00"))

    fireEvent.click(within(card).getByRole("button", { name: "stories:list.actions.updateTimer" }))

    await waitFor(() =>
      expect(mocks.updateStory).toHaveBeenCalledWith("story-night", {
        published_at: "2026-08-01T11:00:00.000Z",
        expires_at: "2026-08-02T10:00:00.000Z",
      })
    )
  })

  it("submits a new story publish time in the zone active when it was typed even after the campus zone arrives", async () => {
    browser.restore()
    browser = mockBrowserTimeZone("America/New_York")
    let resolveZone!: (value: string | null) => void
    mocks.fetchCampusTimezone.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveZone = resolve
      })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <CampusTimezoneProvider timeZone={null}>
          <StoriesAdmin />
        </CampusTimezoneProvider>
      </QueryClientProvider>
    )

    await screen.findByText("stories:list.empty")
    const publishedInput = screen.getByLabelText("stories:form.publishedAt")
    const expiresInput = screen.getByLabelText("stories:form.expiresAt")
    expect(expiresInput).toHaveValue("2026-12-02T18:50")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Ночная сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Текст сторис" },
    })
    fireEvent.change(publishedInput, {
      target: { value: "2026-08-01T07:00" },
    })

    await act(async () => {
      resolveZone("Europe/Moscow")
      await Promise.resolve()
    })
    await waitFor(() => expect(expiresInput).toHaveValue("2026-12-03T02:50"))
    await waitFor(() => expect(publishedInput).toHaveValue("2026-08-01T14:00"))

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    await waitFor(() =>
      expect(mocks.createStory).toHaveBeenCalledWith(
        expect.objectContaining({
          published_at: "2026-08-01T11:00:00.000Z",
          expires_at: "2026-12-02T23:50:00.000Z",
        })
      )
    )
  })

  it("rejects an empty expiry after a zone transition without submitting", async () => {
    browser.restore()
    browser = mockBrowserTimeZone("America/New_York")
    let resolveZone!: (value: string | null) => void
    mocks.fetchCampusTimezone.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveZone = resolve
      })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <CampusTimezoneProvider timeZone={null}>
          <StoriesAdmin />
        </CampusTimezoneProvider>
      </QueryClientProvider>
    )

    await screen.findByText("stories:list.empty")
    const expiresInput = screen.getByLabelText("stories:form.expiresAt")
    expect(expiresInput).toHaveValue("2026-12-02T18:50")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Ночная сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Текст сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T07:00" },
    })

    await act(async () => {
      resolveZone("Europe/Moscow")
      await Promise.resolve()
    })
    await waitFor(() => expect(expiresInput).toHaveValue("2026-12-03T02:50"))

    fireEvent.change(expiresInput, { target: { value: "" } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.invalidDate")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("rejects an expiry that is earlier in UTC when publish and expiry were typed in different zones", async () => {
    browser.restore()
    browser = mockBrowserTimeZone("America/New_York")
    let resolveZone!: (value: string | null) => void
    mocks.fetchCampusTimezone.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveZone = resolve
      })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <CampusTimezoneProvider timeZone={null}>
          <StoriesAdmin />
        </CampusTimezoneProvider>
      </QueryClientProvider>
    )

    await screen.findByText("stories:list.empty")
    const expiresInput = screen.getByLabelText("stories:form.expiresAt")
    expect(expiresInput).toHaveValue("2026-12-02T18:50")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Ночная сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Текст сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T07:00" },
    })

    await act(async () => {
      resolveZone("Europe/Moscow")
      await Promise.resolve()
    })
    await waitFor(() => expect(expiresInput).toHaveValue("2026-12-03T02:50"))

    fireEvent.change(expiresInput, { target: { value: "2026-08-01T13:30" } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.expirationAfterPublish")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("keeps a rejected spring-forward gap invalid even after a different campus zone arrives", async () => {
    browser.restore()
    browser = mockBrowserTimeZone("America/New_York")
    let resolveZone!: (value: string | null) => void
    mocks.fetchCampusTimezone.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveZone = resolve
      })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <CampusTimezoneProvider timeZone={null}>
          <StoriesAdmin />
        </CampusTimezoneProvider>
      </QueryClientProvider>
    )

    await screen.findByText("stories:list.empty")
    const expiresInput = screen.getByLabelText("stories:form.expiresAt")
    expect(expiresInput).toHaveValue("2026-12-02T18:50")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Ночная сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Текст сторис" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-03-08T02:30" },
    })

    await act(async () => {
      resolveZone("Europe/Moscow")
      await Promise.resolve()
    })
    await waitFor(() => expect(expiresInput).toHaveValue("2026-12-03T02:50"))

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.invalidDate")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("preserves a story's original autumn DST fold published_at when restored after editing", async () => {
    mocks.updateStory.mockReset().mockResolvedValue(undefined)
    mocks.stories = [storyAt("2026-11-01T05:30:00.000Z", "2026-11-01T08:00:00.000Z")]
    renderPage("America/New_York")

    const card = await screen.findByRole("article")
    const publishedInput = within(card).getByLabelText("stories:form.publishedAt")
    const expiresInput = within(card).getByLabelText("stories:form.expiresAt")
    expect(publishedInput).toHaveValue("2026-11-01T01:30")
    expect(expiresInput).toHaveValue("2026-11-01T03:00")

    fireEvent.change(publishedInput, { target: { value: "2026-11-01T02:00" } })
    fireEvent.change(publishedInput, { target: { value: "2026-11-01T01:30" } })
    fireEvent.change(expiresInput, { target: { value: "2026-11-01T04:00" } })
    fireEvent.click(within(card).getByRole("button", { name: "stories:list.actions.updateTimer" }))

    await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())
    expect(mocks.updateStory).toHaveBeenCalledWith("story-night", {
      published_at: "2026-11-01T05:30:00.000Z",
      expires_at: "2026-11-01T09:00:00.000Z",
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("preserves a story's original autumn DST fold expires_at when restored after editing", async () => {
    mocks.updateStory.mockReset().mockResolvedValue(undefined)
    mocks.stories = [storyAt("2026-11-01T04:00:00.000Z", "2026-11-01T05:30:00.000Z")]
    renderPage("America/New_York")

    const card = await screen.findByRole("article")
    const publishedInput = within(card).getByLabelText("stories:form.publishedAt")
    const expiresInput = within(card).getByLabelText("stories:form.expiresAt")
    expect(publishedInput).toHaveValue("2026-11-01T00:00")
    expect(expiresInput).toHaveValue("2026-11-01T01:30")

    fireEvent.change(expiresInput, { target: { value: "2026-11-01T02:00" } })
    fireEvent.change(expiresInput, { target: { value: "2026-11-01T01:30" } })
    fireEvent.click(within(card).getByRole("button", { name: "stories:list.actions.updateTimer" }))

    await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())
    expect(mocks.updateStory).toHaveBeenCalledWith("story-night", {
      published_at: "2026-11-01T04:00:00.000Z",
      expires_at: "2026-11-01T05:30:00.000Z",
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
