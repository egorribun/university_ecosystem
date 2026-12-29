import { Activity, Suspense, useState, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { domAnimation, LazyMotion } from "framer-motion"
import type { i18n as I18nInstance } from "i18next"
import { createRoot, type Root } from "react-dom/client"
import { flushSync } from "react-dom"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import enStories from "@/i18n/locales/en/stories.json"
import ruNews from "@/i18n/locales/ru/news.json"
import ruStories from "@/i18n/locales/ru/stories.json"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { deferred } from "@/tests/helpers/testHarness"
import type { StoryItem } from "@/types/Story"
import StoriesAdmin from "../StoriesAdmin"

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

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
])

function createDeferredPngFile(name: string, bytes: Uint8Array<ArrayBuffer> = PNG_BYTES) {
  const header = deferred<ArrayBuffer>()
  const file = new File([bytes], name, { type: "image/png" })
  const slice = new Blob([bytes.slice(0, 12)])
  vi.spyOn(slice, "arrayBuffer").mockReturnValue(header.promise)
  vi.spyOn(file, "slice").mockReturnValue(slice)
  return { file, header }
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

function fillRequiredStoryFields() {
  fireEvent.change(screen.getByLabelText(enStories.form.titleRu), {
    target: { value: "Edge story" },
  })
  fireEvent.change(screen.getByLabelText(enStories.form.shortTextRu), {
    target: { value: "Edge story text" },
  })
}

function Providers({ i18n, children }: { i18n: I18nInstance; children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <LazyMotion features={domAnimation}>
          <CampusTimezoneProvider timeZone="UTC">
            <Suspense fallback={<div>Loading translations</div>}>{children}</Suspense>
          </CampusTimezoneProvider>
        </LazyMotion>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

describe("StoriesAdmin edge behavior", () => {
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
    localStorage.removeItem(GENERATION_KEY)
    acceptBrowserSessionGeneration()
    await Promise.resolve()
  })

  it("uses the latest translator when a pending cover check fails after a language switch", async () => {
    const pending = createDeferredPngFile("fake.png", HEIC_BYTES)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText(enStories.list.empty)

    fireEvent.change(screen.getByLabelText(enCommon.buttons.uploadPhoto), {
      target: { files: [pending.file] },
    })

    await act(async () => {
      await i18n.changeLanguage("ru")
    })
    await act(async () => {
      pending.header.resolve(HEIC_BYTES.slice().buffer)
      await pending.header.promise
      await flushMicrotasks()
    })

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(ruNews.form.validation.imageFormats)
    expect(alert).not.toHaveTextContent(enNews.form.validation.imageFormats)
  })

  it("ignores a cover check started before hiding when another file is picked after showing", async () => {
    const first = createDeferredPngFile("before-hide.png")
    const second = createDeferredPngFile("after-show.png")
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:after-activity-second")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    const view = render(
      <Providers i18n={i18n}>
        <Activity mode="visible">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )
    await screen.findByText(enStories.list.empty)

    fireEvent.change(screen.getByLabelText(enCommon.buttons.uploadPhoto), {
      target: { files: [first.file] },
    })
    view.rerender(
      <Providers i18n={i18n}>
        <Activity mode="hidden">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )
    view.rerender(
      <Providers i18n={i18n}>
        <Activity mode="visible">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )
    fireEvent.change(screen.getByLabelText(enCommon.buttons.uploadPhoto), {
      target: { files: [second.file] },
    })

    await act(async () => {
      first.header.resolve(PNG_BYTES.slice().buffer)
      await first.header.promise
      await flushMicrotasks()
    })
    expect(createObjectUrl).not.toHaveBeenCalled()
    expect(screen.queryByRole("img", { name: enStories.form.previewAlt })).not.toBeInTheDocument()

    await act(async () => {
      second.header.resolve(PNG_BYTES.slice().buffer)
      await second.header.promise
      await flushMicrotasks()
    })
    expect(await screen.findByRole("img", { name: enStories.form.previewAlt })).toHaveAttribute(
      "src",
      "blob:after-activity-second"
    )
    expect(createObjectUrl).toHaveBeenCalledExactlyOnceWith(second.file)
  })

  it("submits without waiting for a pending cover check started before hiding", async () => {
    const pending = createDeferredPngFile("hidden-pending.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:never-shown")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    const view = render(
      <Providers i18n={i18n}>
        <Activity mode="visible">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )
    await screen.findByText(enStories.list.empty)
    fillRequiredStoryFields()

    fireEvent.change(screen.getByLabelText(enCommon.buttons.uploadPhoto), {
      target: { files: [pending.file] },
    })
    view.rerender(
      <Providers i18n={i18n}>
        <Activity mode="hidden">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )
    view.rerender(
      <Providers i18n={i18n}>
        <Activity mode="visible">
          <StoriesAdmin />
        </Activity>
      </Providers>
    )

    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.submit }))
    await act(async () => {
      await flushMicrotasks()
    })

    expect(mocks.createStory).toHaveBeenCalledOnce()
    expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("cover_url")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()

    await act(async () => {
      pending.header.resolve(PNG_BYTES.slice().buffer)
      await pending.header.promise
      await flushMicrotasks()
    })
    expect(createObjectUrl).not.toHaveBeenCalled()
  })

  it("clears the file input value on empty and valid selections before validation finishes", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cleared-input")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    const clearedInputs: HTMLInputElement[] = []
    const setterSpy = vi
      .spyOn(HTMLInputElement.prototype, "value", "set")
      .mockImplementation(function (this: HTMLInputElement, value: string) {
        if (value === "") clearedInputs.push(this)
        valueSetter?.call(this, value)
      })
    const i18n = createI18nInstance("en")

    try {
      render(
        <Providers i18n={i18n}>
          <StoriesAdmin />
        </Providers>
      )
      await screen.findByText(enStories.list.empty)
      const createInput = screen.getByLabelText(enCommon.buttons.uploadPhoto) as HTMLInputElement

      clearedInputs.length = 0
      fireEvent.change(createInput, { target: { files: [] } })
      expect(clearedInputs).toEqual([createInput])

      clearedInputs.length = 0
      fireEvent.change(createInput, {
        target: { files: [new File([PNG_BYTES], "valid.png", { type: "image/png" })] },
      })
      expect(clearedInputs).toEqual([createInput])

      expect(await screen.findByRole("img", { name: enStories.form.previewAlt })).toHaveAttribute(
        "src",
        "blob:cleared-input"
      )
    } finally {
      setterSpy.mockRestore()
      createObjectUrl.mockRestore()
    }
  })

  it("submits a story without a cover after a rejected cover check finishes", async () => {
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText(enStories.list.empty)

    fireEvent.change(screen.getByLabelText(enCommon.buttons.uploadPhoto), {
      target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent(enNews.form.validation.imageFormats)
    await act(async () => {
      await flushMicrotasks()
    })

    fillRequiredStoryFields()
    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.submit }))

    await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
    expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("cover_url")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
    expect(await screen.findByRole("status")).toHaveTextContent(enStories.form.success)
  })

  it("keeps waiting for the newest cover check when an older replaced check settles first", async () => {
    const first = createDeferredPngFile("first.png")
    const second = createDeferredPngFile("second.png")
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:second-pending")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockResolvedValueOnce({ url: "https://cdn.example.test/second.png" })
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText(enStories.list.empty)
    fillRequiredStoryFields()

    const coverInput = screen.getByLabelText(enCommon.buttons.uploadPhoto)
    fireEvent.change(coverInput, { target: { files: [first.file] } })
    fireEvent.change(coverInput, { target: { files: [second.file] } })

    await act(async () => {
      first.header.resolve(PNG_BYTES.slice().buffer)
      await first.header.promise
      await flushMicrotasks()
    })

    const submit = screen.getByRole("button", { name: enCommon.buttons.submit })
    fireEvent.click(submit)
    expect(submit).toBeDisabled()
    expect(submit).toHaveAttribute("aria-busy", "true")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
    expect(mocks.createStory).not.toHaveBeenCalled()

    await act(async () => {
      second.header.resolve(PNG_BYTES.slice().buffer)
      await second.header.promise
      await flushMicrotasks()
    })

    await waitFor(() => {
      expect(mocks.uploadStoryCover).toHaveBeenCalledExactlyOnceWith(second.file)
      expect(mocks.createStory).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Edge story",
          cover_url: "https://cdn.example.test/second.png",
        })
      )
    })
  })

  it("ignores a cover check cancelled by reset even after another file is picked", async () => {
    const first = createDeferredPngFile("before-reset.png")
    const second = createDeferredPngFile("after-reset.png")
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:second-after-reset")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText(enStories.list.empty)

    const coverInput = screen.getByLabelText(enCommon.buttons.uploadPhoto)
    fireEvent.change(coverInput, { target: { files: [first.file] } })
    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.reset }))
    fireEvent.change(coverInput, { target: { files: [second.file] } })

    await act(async () => {
      first.header.resolve(PNG_BYTES.slice().buffer)
      await first.header.promise
      await flushMicrotasks()
    })
    expect(createObjectUrl).not.toHaveBeenCalled()
    expect(screen.queryByRole("img", { name: enStories.form.previewAlt })).not.toBeInTheDocument()

    await act(async () => {
      second.header.resolve(PNG_BYTES.slice().buffer)
      await second.header.promise
      await flushMicrotasks()
    })
    expect(await screen.findByRole("img", { name: enStories.form.previewAlt })).toHaveAttribute(
      "src",
      "blob:second-after-reset"
    )
    expect(createObjectUrl).toHaveBeenCalledExactlyOnceWith(second.file)
  })

  it("submits immediately without waiting for a pending cover check cancelled by reset", async () => {
    const pending = createDeferredPngFile("reset-pending.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:never-used")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText(enStories.list.empty)

    fireEvent.change(screen.getByLabelText(enCommon.buttons.uploadPhoto), {
      target: { files: [pending.file] },
    })
    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.reset }))

    fillRequiredStoryFields()
    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.submit }))
    await act(async () => {
      await flushMicrotasks()
    })

    expect(mocks.createStory).toHaveBeenCalledOnce()
    expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("cover_url")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()

    await act(async () => {
      pending.header.resolve(PNG_BYTES.slice().buffer)
      await pending.header.promise
      await flushMicrotasks()
    })
    expect(createObjectUrl).not.toHaveBeenCalled()
  })

  it("clears a previous create-form cover error when a valid cover is selected", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cleared-form-error")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByText(enStories.list.empty)

    const coverInput = screen.getByLabelText(enCommon.buttons.uploadPhoto)
    fireEvent.change(coverInput, {
      target: { files: [new File(["nope"], "notes.txt", { type: "text/plain" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent(enNews.form.validation.imageFormats)

    fireEvent.change(coverInput, {
      target: { files: [new File([PNG_BYTES], "valid.png", { type: "image/png" })] },
    })
    expect(await screen.findByRole("img", { name: enStories.form.previewAlt })).toHaveAttribute(
      "src",
      "blob:cleared-form-error"
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("uses the updated translator when refreshing after a story change following a language switch", async () => {
    mocks.getStories.mockResolvedValue({ data: [baseStory] })
    const i18n = createI18nInstance("en")

    render(
      <Providers i18n={i18n}>
        <StoriesAdmin />
      </Providers>
    )
    await screen.findByRole("heading", { level: 3, name: baseStory.title })

    await act(async () => {
      await i18n.changeLanguage("ru")
      await flushMicrotasks()
    })
    const unpublishButton = await screen.findByRole("button", {
      name: ruStories.list.actions.unpublish,
    })
    await waitFor(() => expect(mocks.getStories).toHaveBeenCalledTimes(2))

    mocks.getStories.mockRejectedValueOnce({})
    fireEvent.click(unpublishButton)

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(ruStories.errors.loadFailed)
    expect(alert).not.toHaveTextContent(enStories.errors.loadFailed)
  })

  it("does not upload or create a story if unmounted right as a pending cover check fulfills", async () => {
    const pending = createDeferredPngFile("race-unmount.png")
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    let unmounted = false
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      queueMicrotask(() => {
        unmounted = true
        flushSync(() => root.unmount())
      })
      return "blob:race-unmount"
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockResolvedValue({ url: "https://cdn.example.test/race.png" })
    const i18n = createI18nInstance("en")

    try {
      await act(async () => {
        root.render(
          <Providers i18n={i18n}>
            <StoriesAdmin />
          </Providers>
        )
      })
      expect(await within(container).findByText(enStories.list.empty)).toBeInTheDocument()

      fireEvent.change(within(container).getByLabelText(enStories.form.titleRu), {
        target: { value: "Race unmount story" },
      })
      fireEvent.change(within(container).getByLabelText(enStories.form.shortTextRu), {
        target: { value: "Race unmount text" },
      })
      fireEvent.change(within(container).getByLabelText(enCommon.buttons.uploadPhoto), {
        target: { files: [pending.file] },
      })
      fireEvent.click(within(container).getByRole("button", { name: enCommon.buttons.submit }))

      await act(async () => {
        pending.header.resolve(PNG_BYTES.slice().buffer)
        await pending.header.promise
        await flushMicrotasks()
      })

      expect(unmounted).toBe(true)
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory).not.toHaveBeenCalled()
    } finally {
      if (!unmounted) act(() => root.unmount())
      container.remove()
    }
  })
})
