import { useLayoutEffect, type ComponentProps, type ReactNode } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type NewsSourceRecord = {
  id: string
  title: string
  content: string
  title_en: string | null
  content_en: string | null
  image_url: string | null
}

type FetchNewsResult = {
  status: number
  data: NewsSourceRecord
}

const apiMocks = vi.hoisted(() => ({
  fetchNewsItem:
    vi.fn<
      (
        id: string,
        options?: { language?: string; signal?: AbortSignal }
      ) => Promise<FetchNewsResult>
    >(),
  updateNews: vi.fn<(id: string, payload: unknown) => Promise<{ data: NewsSourceRecord }>>(),
  uploadNewsImage: vi.fn<(file: File) => Promise<string>>(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/api/news", () => ({
  fetchNewsItem: apiMocks.fetchNewsItem,
  updateNews: apiMocks.updateNews,
  uploadNewsImage: apiMocks.uploadNewsImage,
}))

import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"
import { deferred } from "@/tests/helpers/testHarness"

type EditDialogProps = ComponentProps<typeof NewsDetailEditDialog>

interface DialogCommitSnapshot {
  hasStatus: boolean
  hasAlert: boolean
  hasTitleInput: boolean
  saveDisabled: boolean
}

function LayoutProbe({ onCommit, children }: { onCommit: () => void; children: ReactNode }) {
  useLayoutEffect(() => {
    onCommit()
  })
  return children
}

function captureDialogSnapshot(): DialogCommitSnapshot {
  const saveButton = screen.queryByRole("button", { name: "Save" })
  return {
    hasStatus: Boolean(screen.queryByRole("status")),
    hasAlert: Boolean(screen.queryByRole("alert")),
    hasTitleInput: Boolean(screen.queryByRole("textbox", { name: /^Title\*$/ })),
    saveDisabled: saveButton ? saveButton.hasAttribute("disabled") : false,
  }
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const initialData = {
  title: "Campus research grant",
  content: "Summary of the annual campus research grant program.",
  title_en: "Campus research grant",
  content_en: "Summary of the annual campus research grant program.",
  image_url: "https://example.test/news-cover.jpg",
}

function makeProps(overrides: Partial<EditDialogProps> = {}): EditDialogProps {
  return {
    open: true,
    onClose: vi.fn(),
    newsId: "news-1",
    language: "ru",
    initialData,
    onSuccess: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  }
}

function makeSourceRecord(overrides: Partial<NewsSourceRecord> = {}): NewsSourceRecord {
  return {
    id: "news-1",
    title: "Source article title",
    content: "Source article content.",
    title_en: "English article title",
    content_en: "English article content.",
    image_url: "https://example.test/source.jpg",
    ...overrides,
  }
}

describe("NewsDetailEditDialog source lifecycle", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
    apiMocks.fetchNewsItem.mockReset()
    apiMocks.updateNews.mockReset().mockResolvedValue({ data: makeSourceRecord() })
    apiMocks.uploadNewsImage.mockReset().mockResolvedValue("https://example.test/uploaded.jpg")
  })

  afterEach(() => {
    queryClient.clear()
    vi.restoreAllMocks()
  })

  it("describes the edit dialog for assistive technology", () => {
    render(
      <QueryClientProvider client={queryClient}>
        <NewsDetailEditDialog {...makeProps()} />
      </QueryClientProvider>
    )

    const dialog = screen.getByRole("dialog", { name: "Edit news" })
    expect(dialog).toHaveAccessibleDescription("Edit the article content and image.")
  })

  it("renders the Russian edit form immediately on first paint without flashing status or error states", () => {
    const snapshots: DialogCommitSnapshot[] = []

    render(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={() => snapshots.push(captureDialogSnapshot())}>
          <NewsDetailEditDialog {...makeProps({ language: "ru" })} />
        </LayoutProbe>
      </QueryClientProvider>
    )

    expect(snapshots[0]).toEqual({
      hasStatus: false,
      hasAlert: false,
      hasTitleInput: true,
      saveDisabled: false,
    })
  })

  it("holds the English editor in a loading state on first paint before the Russian source request settles", () => {
    const pending = deferred<FetchNewsResult>()
    apiMocks.fetchNewsItem.mockReturnValueOnce(pending.promise)
    const snapshots: DialogCommitSnapshot[] = []

    const view = render(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={() => snapshots.push(captureDialogSnapshot())}>
          <NewsDetailEditDialog {...makeProps({ language: "en" })} />
        </LayoutProbe>
      </QueryClientProvider>
    )

    expect(snapshots[0]).toEqual({
      hasStatus: true,
      hasAlert: false,
      hasTitleInput: false,
      saveDisabled: true,
    })

    view.unmount()
  })

  it("clears cached English source readiness when a pristine refresh restarts the source load", async () => {
    const initial1 = { ...initialData, title: "Localized v1" }
    const initial2 = { ...initialData, title: "Localized v2" }
    const source1 = makeSourceRecord({ title: "Loaded Russian source" })
    const fetch2 = deferred<FetchNewsResult>()
    const fetch3 = deferred<FetchNewsResult>()

    apiMocks.fetchNewsItem
      .mockResolvedValueOnce({ status: 200, data: source1 })
      .mockReturnValueOnce(fetch2.promise)
      .mockReturnValueOnce(fetch3.promise)

    const snapshots: DialogCommitSnapshot[] = []
    const onCommit = () => snapshots.push(captureDialogSnapshot())

    const view = render(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog
            {...makeProps({ newsId: "news-1", language: "en", initialData: initial1 })}
          />
        </LayoutProbe>
      </QueryClientProvider>
    )

    expect(await screen.findByRole("textbox", { name: /^Title\*$/ })).toHaveValue(source1.title)

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog
            {...makeProps({ newsId: "news-1", language: "en", initialData: initial2 })}
          />
        </LayoutProbe>
      </QueryClientProvider>
    )

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog
            {...makeProps({ newsId: "news-1", language: "ru", initialData: initial2 })}
          />
        </LayoutProbe>
      </QueryClientProvider>
    )

    snapshots.length = 0

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog
            {...makeProps({ newsId: "news-1", language: "en", initialData: initial2 })}
          />
        </LayoutProbe>
      </QueryClientProvider>
    )

    expect(snapshots[0]).toEqual({
      hasStatus: true,
      hasAlert: false,
      hasTitleInput: false,
      saveDisabled: true,
    })

    view.unmount()
  })

  it("keeps the loading gate active across an in-flight switch from English to Russian until source sync finishes", () => {
    const fetch1 = deferred<FetchNewsResult>()
    apiMocks.fetchNewsItem.mockReturnValueOnce(fetch1.promise)

    const russianInitial = { ...initialData, title: "Russian draft title" }
    const snapshots: DialogCommitSnapshot[] = []
    const onCommit = () => snapshots.push(captureDialogSnapshot())

    const view = render(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog {...makeProps({ newsId: "news-1", language: "en" })} />
        </LayoutProbe>
      </QueryClientProvider>
    )

    snapshots.length = 0

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog
            {...makeProps({ newsId: "news-1", language: "ru", initialData: russianInitial })}
          />
        </LayoutProbe>
      </QueryClientProvider>
    )

    expect(snapshots[0]).toEqual({
      hasStatus: true,
      hasAlert: false,
      hasTitleInput: false,
      saveDisabled: true,
    })
    expect(screen.getByRole("textbox", { name: /^Title\*$/ })).toHaveValue(russianInitial.title)
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
  })

  it("ignores an aborted English source completion while a newer item source load is still pending", async () => {
    const fetch1 = deferred<FetchNewsResult>()
    const fetch2 = deferred<FetchNewsResult>()
    apiMocks.fetchNewsItem.mockReturnValueOnce(fetch1.promise).mockReturnValueOnce(fetch2.promise)

    const russianInitial = { ...initialData, title: "Second item Russian title" }
    const snapshots: DialogCommitSnapshot[] = []
    const onCommit = () => snapshots.push(captureDialogSnapshot())

    const view = render(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog {...makeProps({ newsId: "news-1", language: "en" })} />
        </LayoutProbe>
      </QueryClientProvider>
    )

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog {...makeProps({ newsId: "news-2", language: "en" })} />
        </LayoutProbe>
      </QueryClientProvider>
    )

    await act(async () => {
      fetch1.resolve({
        status: 200,
        data: makeSourceRecord({ id: "news-1", title: "Stale first item" }),
      })
      await fetch1.promise
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => undefined)
    })

    snapshots.length = 0

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <LayoutProbe onCommit={onCommit}>
          <NewsDetailEditDialog
            {...makeProps({ newsId: "news-2", language: "ru", initialData: russianInitial })}
          />
        </LayoutProbe>
      </QueryClientProvider>
    )

    expect(snapshots[0]).toEqual({
      hasStatus: true,
      hasAlert: false,
      hasTitleInput: false,
      saveDisabled: true,
    })
  })

  it("ignores a late aborted English source response after switching to the Russian editor", async () => {
    const fetch1 = deferred<FetchNewsResult>()
    apiMocks.fetchNewsItem.mockReturnValueOnce(fetch1.promise)

    const russianInitial = { ...initialData, title: "Russian source title" }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <NewsDetailEditDialog {...makeProps({ newsId: "news-1", language: "en" })} />
      </QueryClientProvider>
    )

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <NewsDetailEditDialog
          {...makeProps({ newsId: "news-1", language: "ru", initialData: russianInitial })}
        />
      </QueryClientProvider>
    )

    expect(screen.getByRole("textbox", { name: /^Title\*$/ })).toHaveValue("Russian source title")

    await act(async () => {
      fetch1.resolve({
        status: 200,
        data: makeSourceRecord({ title: "Stale aborted title", content: "Stale content" }),
      })
      await fetch1.promise
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => undefined)
    })

    expect(screen.getByRole("textbox", { name: /^Title\*$/ })).toHaveValue("Russian source title")
    expect(screen.queryByDisplayValue("Stale aborted title")).not.toBeInTheDocument()
  })

  it("fails closed on a 304 Russian-source response even when response data is populated", async () => {
    apiMocks.fetchNewsItem.mockResolvedValueOnce({
      status: 304,
      data: makeSourceRecord({
        title: "Cached title",
        content: "Cached body",
        title_en: "",
        content_en: "",
        image_url: "",
      }),
    })

    render(
      <QueryClientProvider client={queryClient}>
        <NewsDetailEditDialog {...makeProps({ language: "en" })} />
      </QueryClientProvider>
    )

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    expect(screen.queryByRole("textbox", { name: /^Title\*$/ })).not.toBeInTheDocument()
  })

  it("resets a staged image preview when cancel is clicked while the dialog stays mounted", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:staged-preview")
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL")

    render(
      <QueryClientProvider client={queryClient}>
        <NewsDetailEditDialog {...makeProps({ onClose })} />
      </QueryClientProvider>
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) {
      throw new Error("Expected file input to be rendered")
    }

    await user.upload(fileInput, new File([PNG_BYTES], "preview.png", { type: "image/png" }))

    expect(await screen.findByRole("button", { name: "Change photo" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Discard changes" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole("button", { name: "Reset" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Upload photo" })).toBeInTheDocument()
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:staged-preview")
  })

  it("invalidates only the edited news item and news list queries after saving", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    queryClient.setQueryData(["news", "news-1", "en"], { id: "news-1" })
    queryClient.setQueryData(["news", "news-2", "ru"], { id: "news-2" })
    queryClient.setQueryData(["news", "list"], [])

    render(
      <QueryClientProvider client={queryClient}>
        <NewsDetailEditDialog {...makeProps({ newsId: "news-1", language: "ru", onSuccess })} />
      </QueryClientProvider>
    )

    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("News updated"))
    expect(queryClient.getQueryState(["news", "news-1", "en"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["news", "list"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["news", "news-2", "ru"])?.isInvalidated).toBe(false)
  })
})
