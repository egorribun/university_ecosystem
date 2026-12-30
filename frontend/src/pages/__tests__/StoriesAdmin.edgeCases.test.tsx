// Behavioral mutation tests for StoriesAdmin.tsx.
import { Activity, StrictMode, Suspense, useState, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { domAnimation, LazyMotion } from "framer-motion"
import type { i18n as I18nInstance } from "i18next"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import enStories from "@/i18n/locales/en/stories.json"
import { acceptBrowserSessionGeneration, rotateBrowserSession } from "@/stores/sessionEpoch"
import type { StoryItem } from "@/types/Story"
import StoriesAdmin from "../StoriesAdmin"
import { deferred } from "@/tests/helpers/testHarness"

type StoriesModule = typeof import("@/api/stories")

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

const COVER_BYTES: Record<"image/jpeg" | "image/png" | "image/webp", Uint8Array<ArrayBuffer>> = {
  "image/jpeg": new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
  "image/png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/webp": new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]),
}

function Providers({
  i18n,
  timeZone = "UTC",
  children,
}: {
  i18n: I18nInstance
  timeZone?: string
  children: ReactNode
}) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <LazyMotion features={domAnimation}>
          <CampusTimezoneProvider timeZone={timeZone}>
            <Suspense fallback={<div>Loading translations</div>}>{children}</Suspense>
          </CampusTimezoneProvider>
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

describe("StoriesAdmin edge cases", () => {
  beforeEach(async () => {
    localStorage.removeItem(GENERATION_KEY)
    acceptBrowserSessionGeneration()
    await Promise.resolve()
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.getStories.mockReset().mockResolvedValue({ data: [] })
    mocks.createStory.mockReset().mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockReset().mockResolvedValue(undefined)
    mocks.updateStory.mockReset().mockResolvedValue(undefined)
    mocks.uploadStoryCover.mockReset().mockResolvedValue({ url: "https://cdn.example.test/c.png" })
  })

  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    localStorage.removeItem(GENERATION_KEY)
    acceptBrowserSessionGeneration()
    await Promise.resolve()
  })

  it("loads its translations on demand and renders initial form metadata and card details", async () => {
    const storyWithCta: StoryItem = {
      ...baseStory,
      id: "story-cta",
      title: "Story with link",
      cta_url: "https://example.test/festival",
    }
    const storyWithCover: StoryItem = {
      ...baseStory,
      id: "story-cover",
      title: "Story with cover",
      cover_url: "https://cdn.example.test/cover.png",
    }
    mocks.getStories.mockResolvedValue({ data: [storyWithCta, storyWithCover] })
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        stories: enStories,
        common: enCommon,
        news: enNews,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <Providers i18n={instance}>
        <StoriesAdmin />
      </Providers>
    )

    expect(
      await screen.findByRole("heading", { level: 3, name: "Story with link" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 1, name: "Stories management" })
    ).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "Create a story" })).toBeInTheDocument()
    expect(
      screen.getByText(
        "Fill in the details to publish a new story. The cover and action link are optional."
      )
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Submit" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument()

    expect(screen.getByLabelText("Title (EN)")).toHaveValue("")
    expect(screen.getByLabelText("Short text (EN)")).toHaveValue("")
    expect(screen.getByLabelText("Action link")).toHaveValue("")

    const ctaCard = getStoryCard("Story with link")
    expect(within(ctaCard).getByText("Published")).toBeInTheDocument()
    expect(within(ctaCard).getByText("Expires")).toBeInTheDocument()
    expect(within(ctaCard).getByText("Link")).toBeInTheDocument()
    expect(within(ctaCard).getByText("https://example.test/festival")).toBeInTheDocument()
    expect(within(ctaCard).getByText("No cover")).toBeInTheDocument()

    const coverCard = getStoryCard("Story with cover")
    expect(within(coverCard).queryByText("Link")).not.toBeInTheDocument()
    expect(within(coverCard).queryByText("No cover")).not.toBeInTheDocument()
    expect(within(coverCard).getByRole("img", { name: "Story with cover" })).toHaveAttribute(
      "src",
      "https://cdn.example.test/cover.png"
    )

    expect(failedNamespaces).toEqual([])
  })

  it("loads its translations on demand even when no active stories exist", async () => {
    mocks.getStories.mockResolvedValue({ data: [] })
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        stories: enStories,
        common: enCommon,
        news: enNews,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <Providers i18n={instance}>
        <StoriesAdmin />
      </Providers>
    )

    expect(
      await screen.findByRole("heading", { level: 1, name: "Stories management" })
    ).toBeInTheDocument()
    expect(screen.getByText("No stories yet.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  // The server refuses GIF and AVIF covers, so the form does too (decision 174).
  it.each(["image/jpeg", "image/png", "image/webp"] as const)(
    "accepts %s cover files in the create form",
    async (mimeType) => {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:supported-cover")
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      const i18n = createI18nInstance("en")

      render(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )
      await screen.findByText("No stories yet.")

      fireEvent.change(screen.getByLabelText("Upload photo"), {
        target: {
          files: [
            new File([COVER_BYTES[mimeType]], `cover.${mimeType.split("/")[1]}`, {
              type: mimeType,
            }),
          ],
        },
      })

      expect(await screen.findByRole("img", { name: "Story cover preview" })).toHaveAttribute(
        "src",
        "blob:supported-cover"
      )
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Change photo" })).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Remove cover" })).toBeInTheDocument()
    }
  )

  it("rejects unsupported cover files without runtime errors in both create form and story items", async () => {
    mocks.getStories.mockResolvedValue({ data: [baseStory] })
    const i18n = createI18nInstance("en")
    const runtimeErrors: unknown[] = []
    const onWindowError = (event: ErrorEvent) => {
      event.preventDefault()
      runtimeErrors.push(event.error ?? event.message)
    }
    window.addEventListener("error", onWindowError)

    try {
      render(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )
      await screen.findByRole("heading", { level: 3, name: baseStory.title })

      const invalidFile = new File(["<svg/>"], "vector.svg", { type: "image/svg+xml" })
      const createInput = screen.getByLabelText("Upload photo")
      const itemInput = screen.getByLabelText("Choose")

      try {
        fireEvent.change(createInput, { target: { files: [invalidFile] } })
      } catch (error) {
        runtimeErrors.push(error)
      }
      try {
        fireEvent.change(itemInput, { target: { files: [invalidFile] } })
      } catch (error) {
        runtimeErrors.push(error)
      }

      await waitFor(() => {
        expect(screen.getAllByRole("alert")).toHaveLength(2)
      })
      const alerts = screen.getAllByRole("alert")
      for (const alert of alerts) {
        expect(alert).toHaveTextContent("Only .jpg, .jpeg, .png and .webp formats are supported.")
      }
      expect(createInput).toHaveValue("")
      expect(itemInput).toHaveValue("")
      expect(runtimeErrors).toEqual([])
    } finally {
      window.removeEventListener("error", onWindowError)
    }
  })

  it("removes a selected create-form cover without clearing text fields and resets the full form on Reset", async () => {
    vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:first-form-cover")
      .mockReturnValueOnce("blob:second-form-cover")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText("No stories yet.")

    expect(screen.queryByRole("button", { name: "Remove cover" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Upload photo" })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: "Заголовок" } })
    fireEvent.change(screen.getByLabelText("Title (EN)"), { target: { value: "English title" } })
    fireEvent.change(screen.getByLabelText("Short text (RU)"), { target: { value: "Кратко" } })
    fireEvent.change(screen.getByLabelText("Short text (EN)"), {
      target: { value: "Short English" },
    })
    fireEvent.change(screen.getByLabelText("Action link"), {
      target: { value: "https://example.test/cta" },
    })
    fireEvent.change(screen.getByLabelText("Upload photo"), {
      target: { files: [new File([COVER_BYTES["image/png"]], "one.png", { type: "image/png" })] },
    })

    expect(await screen.findByRole("img", { name: "Story cover preview" })).toHaveAttribute(
      "src",
      "blob:first-form-cover"
    )
    expect(screen.getByRole("button", { name: "Change photo" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Remove cover" }))

    expect(screen.queryByRole("button", { name: "Remove cover" })).not.toBeInTheDocument()
    expect(screen.queryByRole("img", { name: "Story cover preview" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Upload photo" })).toBeInTheDocument()
    expect(screen.getByLabelText("Title (RU)")).toHaveValue("Заголовок")

    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await screen.findByRole("status")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
    expect(mocks.createStory).toHaveBeenCalledOnce()

    fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: "Черновик" } })
    fireEvent.change(screen.getByLabelText("Title (EN)"), { target: { value: "Draft" } })
    fireEvent.change(screen.getByLabelText("Short text (RU)"), { target: { value: "Текст" } })
    fireEvent.change(screen.getByLabelText("Short text (EN)"), { target: { value: "Body" } })
    fireEvent.change(screen.getByLabelText("Action link"), {
      target: { value: "https://example.test/draft" },
    })
    fireEvent.change(screen.getByLabelText("Upload photo"), {
      target: { files: [new File([COVER_BYTES["image/png"]], "two.png", { type: "image/png" })] },
    })
    await screen.findByRole("img", { name: "Story cover preview" })

    fireEvent.click(screen.getByRole("button", { name: "Reset" }))

    expect(screen.getByLabelText("Title (RU)")).toHaveValue("")
    expect(screen.getByLabelText("Title (EN)")).toHaveValue("")
    expect(screen.getByLabelText("Short text (RU)")).toHaveValue("")
    expect(screen.getByLabelText("Short text (EN)")).toHaveValue("")
    expect(screen.getByLabelText("Action link")).toHaveValue("")
    expect(screen.queryByRole("img", { name: "Story cover preview" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Remove cover" })).not.toBeInTheDocument()
  })

  it("revokes a pending create-form cover preview URL on unmount", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unmount-form-preview")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    const view = render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText("No stories yet.")

    fireEvent.change(screen.getByLabelText("Upload photo"), {
      target: { files: [new File([COVER_BYTES["image/png"]], "cover.png", { type: "image/png" })] },
    })
    expect(await screen.findByRole("img", { name: "Story cover preview" })).toHaveAttribute(
      "src",
      "blob:unmount-form-preview"
    )
    expect(revokeObjectUrl).not.toHaveBeenCalledWith("blob:unmount-form-preview")

    view.unmount()
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:unmount-form-preview")
  })

  it.each([
    { label: "Russian title only", titleRu: "Только заголовок", shortTextRu: "   " },
    { label: "Russian short text only", titleRu: "   ", shortTextRu: "Только описание" },
  ])("blocks story creation when $label is provided", async ({ titleRu, shortTextRu }) => {
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText("No stories yet.")

    fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: titleRu } })
    fireEvent.change(screen.getByLabelText("Short text (RU)"), { target: { value: shortTextRu } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Please fill in the required Russian fields."
    )
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("clears stale form errors and success banners, trims optional fields, and manages submit pending state", async () => {
    const pendingCreate = deferred<{ id: string }>()
    mocks.createStory.mockReturnValueOnce(pendingCreate.promise)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText("No stories yet.")

    const submitButton = screen.getByRole("button", { name: "Submit" })
    fireEvent.click(submitButton)
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Please fill in the required Russian fields."
    )

    fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: "  Заголовок  " } })
    fireEvent.change(screen.getByLabelText("Short text (RU)"), { target: { value: "  Текст  " } })
    fireEvent.change(screen.getByLabelText("Title (EN)"), {
      target: { value: "  English title  " },
    })
    fireEvent.change(screen.getByLabelText("Short text (EN)"), {
      target: { value: "  English body  " },
    })
    fireEvent.change(screen.getByLabelText("Action link"), {
      target: { value: "  https://example.test/trimmed  " },
    })

    fireEvent.click(submitButton)

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(submitButton).toBeDisabled()
    expect(submitButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      pendingCreate.resolve({ id: "created-1" })
    })

    expect(mocks.createStory).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Заголовок",
        short_text: "Текст",
        title_en: "English title",
        short_text_en: "English body",
        cta_url: "https://example.test/trimmed",
        is_active: true,
      })
    )
    expect(screen.getByRole("status")).toHaveTextContent("Story created successfully.")
    expect(submitButton).toBeEnabled()
    expect(submitButton).not.toHaveAttribute("aria-busy")

    fireEvent.click(submitButton)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Please fill in the required Russian fields."
    )
  })

  it("updates story item cover button label and interpolated preview alt text", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:item-preview")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [baseStory] })
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: "Campus Festival" })
    const card = getStoryCard("Campus Festival")

    expect(within(card).getByRole("button", { name: "Choose" })).toBeInTheDocument()

    fireEvent.change(within(card).getByLabelText("Choose"), {
      target: {
        files: [new File([COVER_BYTES["image/png"]], "festival.png", { type: "image/png" })],
      },
    })

    expect(
      await within(card).findByRole("img", { name: 'Story cover for "Campus Festival"' })
    ).toHaveAttribute("src", "blob:item-preview")
    expect(within(card).getByRole("button", { name: "Change photo" })).toBeInTheDocument()
  })

  it.each([
    { label: "an empty url", response: { url: "" } },
    { label: "a whitespace-only url", response: { url: "   " } },
    { label: "a missing url", response: {} },
  ])(
    "shows an inline error instead of clearing the cover when cover upload returns $label",
    async ({ response }) => {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:updated-cover")
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      const storyWithCover: StoryItem = {
        ...baseStory,
        cover_url: "https://cdn.example.test/existing.png",
      }
      mocks.getStories.mockResolvedValue({ data: [storyWithCover] })
      mocks.uploadStoryCover.mockResolvedValueOnce(response)
      const i18n = createI18nInstance("en")

      render(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )
      await screen.findByRole("heading", { level: 3, name: storyWithCover.title })
      const card = getStoryCard(storyWithCover.title)

      fireEvent.change(within(card).getByLabelText("Choose"), {
        target: {
          files: [new File([COVER_BYTES["image/png"]], "new-cover.png", { type: "image/png" })],
        },
      })
      await within(card).findByRole("img", { name: 'Story cover for "Campus Festival"' })

      const updateCoverButton = within(card).getByRole("button", { name: "Update cover" })
      fireEvent.click(updateCoverButton)

      expect(await within(card).findByRole("alert")).toBeVisible()
      expect(mocks.uploadStoryCover).toHaveBeenCalledOnce()
      expect(mocks.updateStory).not.toHaveBeenCalled()
      expect(updateCoverButton).toBeEnabled()
    }
  )

  it.each([
    { label: "an empty url", response: { url: "" } },
    { label: "a whitespace-only url", response: { url: "   " } },
    { label: "a missing url", response: {} },
  ])(
    "shows an inline error instead of creating a story when cover upload returns $label",
    async ({ response }) => {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:create-cover")
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      mocks.uploadStoryCover.mockResolvedValueOnce(response)
      const i18n = createI18nInstance("en")

      render(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )
      await screen.findByText("No stories yet.")

      fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: "Заголовок" } })
      fireEvent.change(screen.getByLabelText("Short text (RU)"), { target: { value: "Описание" } })
      fireEvent.change(screen.getByLabelText("Upload photo"), {
        target: {
          files: [new File([COVER_BYTES["image/png"]], "cover.png", { type: "image/png" })],
        },
      })
      await screen.findByRole("img", { name: "Story cover preview" })

      const submitButton = screen.getByRole("button", { name: "Submit" })
      fireEvent.click(submitButton)

      expect(await screen.findByRole("alert")).toBeVisible()
      expect(mocks.uploadStoryCover).toHaveBeenCalledOnce()
      expect(mocks.createStory).not.toHaveBeenCalled()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(submitButton).toBeEnabled()
    }
  )

  it("syncs item publish and expiry fields when a refresh returns updated dates for the same story", async () => {
    mocks.getStories.mockResolvedValueOnce({ data: [baseStory] }).mockResolvedValueOnce({
      data: [
        {
          ...baseStory,
          published_at: "2026-08-05T14:15:00.000Z",
          expires_at: "2026-08-06T16:45:00.000Z",
        },
      ],
    })
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: baseStory.title })
    const card = getStoryCard(baseStory.title)

    expect(within(card).getByLabelText("Publish date")).toHaveValue("2026-08-01T10:00")
    expect(within(card).getByLabelText("Expiration date")).toHaveValue("2026-08-02T10:00")

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))

    await waitFor(() => {
      expect(within(card).getByLabelText("Publish date")).toHaveValue("2026-08-05T14:15")
      expect(within(card).getByLabelText("Expiration date")).toHaveValue("2026-08-06T16:45")
    })
  })

  it("clears prior item errors, disables timer button while saving, refreshes list, and re-enables button", async () => {
    const pendingSave = deferred<void>()
    mocks.getStories.mockResolvedValueOnce({ data: [baseStory] }).mockResolvedValueOnce({
      data: [{ ...baseStory, title: "Refreshed after timer save" }],
    })
    mocks.updateStory
      .mockRejectedValueOnce(new Error("timer boom"))
      .mockReturnValueOnce(pendingSave.promise)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: baseStory.title })
    const card = getStoryCard(baseStory.title)
    const saveTimerButton = within(card).getByRole("button", { name: "Update timer" })

    fireEvent.click(saveTimerButton)
    expect(await within(card).findByRole("alert")).toHaveTextContent("timer boom")
    expect(saveTimerButton).toBeEnabled()

    fireEvent.click(saveTimerButton)
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument()
    expect(saveTimerButton).toBeDisabled()
    expect(saveTimerButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      pendingSave.resolve()
    })

    expect(
      await screen.findByRole("heading", { level: 3, name: "Refreshed after timer save" })
    ).toBeInTheDocument()
    expect(saveTimerButton).toBeEnabled()
    expect(saveTimerButton).not.toHaveAttribute("aria-busy")
  })

  it("clears prior item errors, disables unpublish while pending, and re-enables after settlement", async () => {
    const pendingUnpublish = deferred<void>()
    mocks.getStories.mockResolvedValue({ data: [baseStory] })
    mocks.updateStory
      .mockRejectedValueOnce(new Error("unpublish failed once"))
      .mockReturnValueOnce(pendingUnpublish.promise)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: baseStory.title })
    const card = getStoryCard(baseStory.title)
    const unpublishButton = within(card).getByRole("button", { name: "Unpublish" })

    fireEvent.click(unpublishButton)
    expect(await within(card).findByRole("alert")).toHaveTextContent("unpublish failed once")
    expect(unpublishButton).toBeEnabled()

    fireEvent.click(unpublishButton)
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument()
    expect(unpublishButton).toBeDisabled()
    expect(unpublishButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      pendingUnpublish.resolve()
    })

    expect(unpublishButton).toBeEnabled()
    expect(unpublishButton).not.toHaveAttribute("aria-busy")
  })

  it("displays delete confirmation copy, tracks deleting state, clears errors, closes dialog, and refreshes list", async () => {
    const firstDelete = deferred<void>()
    const secondDelete = deferred<void>()
    const postDeleteRefresh = deferred<{ data: StoryItem[] }>()
    mocks.getStories
      .mockResolvedValueOnce({ data: [baseStory] })
      .mockReturnValueOnce(postDeleteRefresh.promise)
    mocks.deleteStory
      .mockReturnValueOnce(firstDelete.promise)
      .mockReturnValueOnce(secondDelete.promise)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: baseStory.title })
    const card = getStoryCard(baseStory.title)
    const cardDeleteButton = within(card).getByRole("button", { name: "Delete" })

    fireEvent.click(cardDeleteButton)
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete this story? This action cannot be undone.",
    })
    expect(
      within(dialog).getByText(
        "Are you sure you want to delete this story? This action cannot be undone."
      )
    ).toBeInTheDocument()

    const confirmButton = within(dialog).getByRole("button", { name: "Delete" })
    fireEvent.click(confirmButton)

    expect(cardDeleteButton).toBeDisabled()
    expect(cardDeleteButton).toHaveAttribute("aria-busy", "true")
    expect(confirmButton).toBeDisabled()
    expect(confirmButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      firstDelete.reject(new Error("delete temporarily rejected"))
    })

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })
    const errorAlert = within(card).getByRole("alert")
    expect(errorAlert).toBeVisible()
    expect(errorAlert).toHaveTextContent("delete temporarily rejected")
    expect(cardDeleteButton).toBeEnabled()
    expect(cardDeleteButton).not.toHaveAttribute("aria-busy")

    fireEvent.click(cardDeleteButton)
    const retryDialog = screen.getByRole("alertdialog", {
      name: "Delete this story? This action cannot be undone.",
    })
    fireEvent.click(within(retryDialog).getByRole("button", { name: "Delete" }))
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument()
    expect(cardDeleteButton).toBeDisabled()

    await act(async () => {
      secondDelete.resolve()
    })

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })
    expect(cardDeleteButton).toBeEnabled()
    expect(cardDeleteButton).not.toHaveAttribute("aria-busy")

    await act(async () => {
      postDeleteRefresh.resolve({ data: [] })
    })

    expect(
      screen.queryByRole("heading", { level: 3, name: baseStory.title })
    ).not.toBeInTheDocument()
    expect(screen.getByText("No stories yet.")).toBeInTheDocument()
  })

  it("clears a prior list error immediately when starting a refresh", async () => {
    const pendingRefresh = deferred<{ data: StoryItem[] }>()
    mocks.getStories
      .mockRejectedValueOnce(new Error("temporary outage"))
      .mockReturnValueOnce(pendingRefresh.promise)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    expect(await screen.findByRole("alert")).toHaveTextContent("temporary outage")

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      pendingRefresh.resolve({ data: [baseStory] })
    })
    expect(screen.getByRole("heading", { level: 3, name: baseStory.title })).toBeInTheDocument()
  })

  it("resets form draft and loaded stories when the same user loses and regains admin role", async () => {
    const pendingNextLoad = deferred<{ data: StoryItem[] }>()
    mocks.getStories
      .mockResolvedValueOnce({ data: [baseStory] })
      .mockReturnValueOnce(pendingNextLoad.promise)
    const i18n = createI18nInstance("en")

    const view = render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: baseStory.title })

    fireEvent.change(screen.getByLabelText("Title (RU)"), { target: { value: "Private draft" } })
    expect(screen.getByLabelText("Title (RU)")).toHaveValue("Private draft")

    mocks.user = { id: "admin-1", role: "student" }
    view.rerender(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    expect(screen.getByText("You do not have permission to manage stories.")).toBeInTheDocument()

    mocks.user = { id: "admin-1", role: "admin" }
    view.rerender(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )

    expect(screen.getByLabelText("Title (RU)")).toHaveValue("")
    expect(
      screen.queryByRole("heading", { level: 3, name: baseStory.title })
    ).not.toBeInTheDocument()

    await act(async () => {
      pendingNextLoad.resolve({ data: [] })
    })
  })

  it("renders the empty state instead of a loading spinner during server rendering", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-08-01T10:00:00.000Z"))
    const i18n = createI18nInstance("en")
    const container = document.createElement("div")
    document.body.appendChild(container)
    try {
      container.innerHTML = renderToString(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )

      expect(within(container).getByText("No stories yet.")).toBeInTheDocument()
      expect(within(container).queryByRole("progressbar")).not.toBeInTheDocument()
    } finally {
      container.remove()
    }
  })

  it("hydrates without mismatch before clearing when another tab rotated the session beforehand", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-08-01T10:00:00.000Z"))
    rotateBrowserSession()
    await Promise.resolve()
    const i18n = createI18nInstance("en")
    const tree = (
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )

    const container = document.createElement("div")
    document.body.appendChild(container)
    container.innerHTML = renderToString(tree)
    expect(
      within(container).getByRole("heading", { level: 1, name: "Stories management" })
    ).toBeInTheDocument()

    localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce: "foreign-session", hash: null }))

    const onRecoverableError = vi.fn()
    let root: Root | undefined
    try {
      await act(async () => {
        root = hydrateRoot(container, tree, { onRecoverableError })
      })

      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(
        within(container).getByText("You do not have permission to manage stories.")
      ).toBeInTheDocument()
      expect(mocks.getStories).not.toHaveBeenCalled()
    } finally {
      if (root) act(() => root?.unmount())
      container.remove()
    }
  })

  it("ignores a late list response after another tab rotates storage before the storage event arrives", async () => {
    rotateBrowserSession()
    await Promise.resolve()
    const pendingStories = deferred<{ data: StoryItem[] }>()
    mocks.getStories.mockReturnValueOnce(pendingStories.promise)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )

    localStorage.setItem(
      GENERATION_KEY,
      JSON.stringify({ nonce: "other-tab-generation", hash: null })
    )

    await act(async () => {
      pendingStories.resolve({ data: [baseStory] })
    })

    expect(
      screen.queryByRole("heading", { level: 3, name: baseStory.title })
    ).not.toBeInTheDocument()
  })

  it("keeps the newer StrictMode list response when the cleaned-up initial request settles later", async () => {
    const initialMountRequest = deferred<{ data: StoryItem[] }>()
    const remountRequest = deferred<{ data: StoryItem[] }>()
    const staleStory: StoryItem = { ...baseStory, id: "story-stale", title: "Stale mount story" }
    const freshStory: StoryItem = { ...baseStory, id: "story-fresh", title: "Fresh remount story" }
    mocks.getStories
      .mockReturnValueOnce(initialMountRequest.promise)
      .mockReturnValueOnce(remountRequest.promise)
    const i18n = createI18nInstance("en")

    render(
      <StrictMode>
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      </StrictMode>
    )

    await act(async () => {
      remountRequest.resolve({ data: [freshStory] })
    })
    expect(
      screen.getByRole("heading", { level: 3, name: "Fresh remount story" })
    ).toBeInTheDocument()

    await act(async () => {
      initialMountRequest.resolve({ data: [staleStory] })
    })

    expect(
      screen.getByRole("heading", { level: 3, name: "Fresh remount story" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("heading", { level: 3, name: "Stale mount story" })
    ).not.toBeInTheDocument()
  })

  it("skips fetching while hidden inside an Activity boundary until it becomes visible", async () => {
    mocks.getStories.mockResolvedValue({ data: [baseStory] })
    const i18n = createI18nInstance("en")

    const view = render(
      <Providers i18n={i18n}>
        <Activity mode="hidden">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )

    const hiddenRefresh = screen.getByRole("button", { name: "Refresh", hidden: true })
    fireEvent.click(hiddenRefresh)
    expect(mocks.getStories).not.toHaveBeenCalled()

    const hiddenSubmit = screen.getByRole("button", { name: "Submit", hidden: true })
    fireEvent.click(hiddenSubmit)
    expect(screen.getByRole("alert", { hidden: true })).toHaveTextContent(
      "Please fill in the required Russian fields."
    )

    view.rerender(
      <Providers i18n={i18n}>
        <Activity mode="visible">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )

    expect(
      await screen.findByRole("heading", { level: 3, name: baseStory.title })
    ).toBeInTheDocument()
  })
})
