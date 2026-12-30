// Session-fence tests for StoriesAdmin mutation handlers.
import { useState, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { domAnimation, LazyMotion } from "framer-motion"
import type { i18n as I18nInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import type { StoryItem } from "@/types/Story"
import StoriesAdmin from "../StoriesAdmin"

type StoriesModule = typeof import("@/api/stories")
type MutationAction = "submit" | "update-cover" | "save-time" | "unpublish" | "delete"

const GENERATION_KEY = "ecosystem.session.generation.v1"

const mocks = vi.hoisted(() => ({
  user: { id: "admin-1", role: "admin" } as {
    id: string
    role: "admin" | "student"
  } | null,
  getStories: vi.fn(),
  createStory: vi.fn(),
  deleteStory: vi.fn(),
  updateStory: vi.fn(),
  uploadStoryCover: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock("@/api/client", () => ({
  default: { get: mocks.getStories },
}))

vi.mock("@/api/stories", async (importOriginal) => ({
  ...(await importOriginal<StoriesModule>()),
  createStory: mocks.createStory,
  deleteStory: mocks.deleteStory,
  updateStory: mocks.updateStory,
  uploadStoryCover: mocks.uploadStoryCover,
}))

vi.mock("@/i18n/formatters", () => ({
  useLocaleFormatters: () => ({ localeCode: "en-US" }),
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

const baseStory: StoryItem = {
  id: "story-1",
  title: "Campus Festival",
  short_text: "Main square kickoff.",
  published_at: "2026-08-01T10:00:00.000Z",
  expires_at: "2026-08-02T10:00:00.000Z",
  is_active: true,
  created_at: "2026-07-31T10:00:00.000Z",
}

const PNG_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
])

function Providers({ i18n, children }: { i18n: I18nInstance; children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <LazyMotion features={domAnimation}>
          <CampusTimezoneProvider timeZone="UTC">{children}</CampusTimezoneProvider>
        </LazyMotion>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

function getStoryCard(title: string): HTMLElement {
  const heading = screen.getByRole("heading", { level: 3, name: title })
  const card = heading.parentElement?.parentElement?.parentElement
  if (!card) throw new Error(`Missing card wrapper for story "${title}"`)
  return card
}

async function prepareActionButton(action: MutationAction): Promise<HTMLElement> {
  if (action === "submit") {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:session-fence-cover")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: "New story" } })
    fireEvent.change(screen.getByLabelText("Short text (RU)"), {
      target: { value: "Short story text" },
    })
    fireEvent.change(screen.getByLabelText("Upload photo"), {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await screen.findByRole("img", { name: "Story cover preview" })
    await act(async () => {
      await Promise.resolve()
    })
    return screen.getByRole("button", { name: "Submit" })
  }

  const card = getStoryCard(baseStory.title)

  if (action === "update-cover") {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:session-fence-cover")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    fireEvent.change(within(card).getByLabelText("Choose"), {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await within(card).findByRole("img", { name: `Story cover for "${baseStory.title}"` })
    await act(async () => {
      await Promise.resolve()
    })
    return within(card).getByRole("button", { name: "Update cover" })
  }

  if (action === "save-time") {
    return within(card).getByRole("button", { name: "Update timer" })
  }

  if (action === "unpublish") {
    return within(card).getByRole("button", { name: "Unpublish" })
  }

  fireEvent.click(within(card).getByRole("button", { name: "Delete" }))
  const dialog = screen.getByRole("alertdialog", {
    name: "Delete this story? This action cannot be undone.",
  })
  return within(dialog).getByRole("button", { name: "Delete" })
}

describe("StoriesAdmin session fence", () => {
  beforeEach(async () => {
    localStorage.removeItem(GENERATION_KEY)
    acceptBrowserSessionGeneration()
    await Promise.resolve()
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.getStories.mockReset().mockResolvedValue({ data: [baseStory] })
    mocks.createStory.mockReset().mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockReset().mockResolvedValue(undefined)
    mocks.updateStory.mockReset().mockResolvedValue(undefined)
    mocks.uploadStoryCover.mockReset().mockResolvedValue({ url: "https://cdn.example.test/c.png" })
  })

  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    localStorage.removeItem(GENERATION_KEY)
    acceptBrowserSessionGeneration()
    await Promise.resolve()
  })

  it.each(["submit", "update-cover", "save-time", "unpublish", "delete"] as const)(
    "blocks %s requests when the session epoch changes before click",
    async (action) => {
      const i18n = createI18nInstance("en")
      render(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )
      await screen.findByRole("heading", { level: 3, name: baseStory.title })

      const actionButton = await prepareActionButton(action)
      expect(actionButton).toBeEnabled()

      invalidateSessionEpoch()
      fireEvent.click(actionButton)
      await act(async () => {
        await Promise.resolve()
      })

      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory).not.toHaveBeenCalled()
      expect(mocks.updateStory).not.toHaveBeenCalled()
      expect(mocks.deleteStory).not.toHaveBeenCalled()
    }
  )
})
