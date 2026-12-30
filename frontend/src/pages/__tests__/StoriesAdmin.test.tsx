type _MockedModuleType1 = typeof import("@/api/generated")
type _MockedModuleType2 = typeof import("@/api/stories")
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import userEvent from "@testing-library/user-event"
import enStories from "@/i18n/locales/en/stories.json"
import ruStories from "@/i18n/locales/ru/stories.json"
import { evaluateAdminGuard } from "@/routes/guards"
import {
  acceptBrowserSessionGeneration,
  getSessionIdentitySnapshot,
  invalidateSessionEpoch,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import StoriesAdmin from "../StoriesAdmin"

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
  generatedUploadStoryCover: vi.fn(),
  t: (key: string) => key,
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

vi.mock("@/api/generated", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType1>()),
  uploadStoryCoverApiV1StoriesUploadCoverPost: mocks.generatedUploadStoryCover,
}))

vi.mock("@/api/stories", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType2>()),
  createStory: mocks.createStory,
  deleteStory: mocks.deleteStory,
  updateStory: mocks.updateStory,
  uploadStoryCover: mocks.uploadStoryCover,
}))

vi.mock("@/i18n/formatters", () => ({
  useLocaleFormatters: () => ({ localeCode: "en-US" }),
}))

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt: string; srcRaw: string }) => <img alt={alt} src={srcRaw} />,
}))

vi.mock("@/components/settings", async () => {
  const { Button } = await import("@/components/settings/ui/Form")
  const { StatusMessage } = await import("@/components/settings/ui/Feedback")
  return {
    Alert: ({ children }: { children: React.ReactNode }) => <div role="alert">{children}</div>,
    StatusMessage,
    Button,
    CircularProgress: () => <div aria-label="loading" />,
    Divider: () => <hr />,
    SectionCard: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
    TextField: ({ label, multiline, fullWidth, ...props }: any) => (
      <label data-full-width={fullWidth ? "true" : undefined}>
        {label}
        {multiline ? <textarea {...props} /> : <input {...props} />}
      </label>
    ),
  }
})

vi.mock("@/components/ui/Badge", () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}))

vi.mock("@/components/ui/Card", () => ({
  Card: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmText,
    cancelText,
    isLoading,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    title: string
    confirmText: string
    cancelText: string
    isLoading?: boolean
    onConfirm: () => void
    onCancel: () => void
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <button disabled={isLoading} onClick={onCancel}>
          {cancelText}
        </button>
        <button disabled={isLoading} onClick={onConfirm}>
          {confirmText}
        </button>
      </div>
    ) : null,
}))

const story = {
  id: "story-1",
  title: "Existing story",
  short_text: "Existing text",
  published_at: "2026-08-01T10:00:00.000Z",
  expires_at: "2026-08-02T10:00:00.000Z",
  is_active: true,
  created_at: "2026-07-31T10:00:00.000Z",
}

// No campus zone is provided here, so the page reads and writes the browser zone.
const localDateTimeToIso = (value: string) => new Date(value).toISOString()

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngFile(name: string) {
  return new File([PNG_BYTES], name, { type: "image/png" })
}

function createDeferredPngFile(name: string, bytes: Uint8Array<ArrayBuffer> = PNG_BYTES) {
  const header = deferred<ArrayBuffer>()
  const file = new File([bytes], name, { type: "image/png" })
  const slice = new Blob([bytes.slice(0, 12)])
  vi.spyOn(slice, "arrayBuffer").mockReturnValue(header.promise)
  vi.spyOn(file, "slice").mockReturnValue(slice)
  return { file, header }
}

function renderStoriesAdmin(ui: React.ReactNode = <StoriesAdmin />) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return render(ui, { wrapper })
}

describe("StoriesAdmin", () => {
  beforeEach(() => {
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.getStories.mockReset()
    mocks.createStory.mockReset()
    mocks.deleteStory.mockReset()
    mocks.updateStory.mockReset()
    mocks.uploadStoryCover.mockReset()
    mocks.generatedUploadStoryCover.mockReset()
    mocks.t = (key: string) => key
    mocks.getStories.mockResolvedValue({ data: [] })
    mocks.createStory.mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockResolvedValue(undefined)
    mocks.updateStory.mockResolvedValue(undefined)
  })

  it.each(["common:buttons.uploadPhoto", "stories:list.actions.pickCover"])(
    "opens the %s file picker from a keyboard-reachable button",
    async (name) => {
      mocks.getStories.mockResolvedValue({ data: [story] })
      const user = userEvent.setup()
      renderStoriesAdmin()
      await screen.findByText(story.title)

      const picker = screen.getByRole("button", { name })
      const input = screen.getByLabelText(name) as HTMLInputElement
      const openPicker = vi.spyOn(input, "click")
      try {
        for (let index = 0; index < 64 && document.activeElement !== picker; index += 1) {
          await user.tab()
        }
        expect(picker).toHaveFocus()
        await user.keyboard("{Enter}")
        expect(openPicker).toHaveBeenCalledTimes(1)
        await user.keyboard(" ")
        expect(openPicker).toHaveBeenCalledTimes(2)
      } finally {
        openPicker.mockRestore()
      }
    }
  )

  it("blocks non-administrators before fetching private stories", () => {
    mocks.user = { id: "student-1", role: "student" as const }

    renderStoriesAdmin()

    expect(screen.getByText("stories:notAuthorized")).toBeInTheDocument()
    expect(mocks.getStories).not.toHaveBeenCalled()
  })

  it("loads stories and performs unpublish and confirmed delete actions", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })

    renderStoriesAdmin()

    expect(await screen.findByText(story.title)).toBeInTheDocument()
    expect(mocks.getStories).toHaveBeenCalledWith("/stories/all", {
      params: { limit: 100, offset: 0 },
      headers: { "Cache-Control": "no-cache, no-store" },
    })

    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
    await waitFor(() => {
      expect(mocks.updateStory).toHaveBeenCalledWith(story.id, { is_active: false })
    })

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole("button", { name: "common:buttons.delete" }).at(-1)!)

    await waitFor(() => {
      expect(mocks.deleteStory).toHaveBeenCalledWith(story.id)
    })
  })

  it("refreshes from the server after unpublishing a cached story", async () => {
    const cachedStories = [story]
    let serverStories = [story]
    mocks.getStories.mockImplementation(async (_path, options) => {
      const directives = (options?.headers?.["Cache-Control"] ?? "")
        .split(",")
        .map((value: string) => value.trim())
      return {
        data:
          directives.includes("no-cache") && directives.includes("no-store")
            ? serverStories
            : cachedStories,
      }
    })
    mocks.updateStory.mockImplementation(async () => {
      serverStories = []
    })

    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))

    await waitFor(() => expect(screen.queryByText(story.title)).not.toBeInTheDocument())
    expect(mocks.getStories).toHaveBeenCalledTimes(2)
  })

  it.each(["empty", "error"] as const)(
    "keeps a newer list when an older request later returns %s",
    async (olderOutcome) => {
      const older = deferred<{ data: (typeof story)[] }>()
      const newer = deferred<{ data: (typeof story)[] }>()
      mocks.getStories.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

      renderStoriesAdmin()
      expect(mocks.getStories).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.refresh" }))
      expect(mocks.getStories).toHaveBeenCalledTimes(2)

      await act(async () => newer.resolve({ data: [story] }))
      expect(screen.getByText(story.title)).toBeInTheDocument()
      await act(async () => {
        if (olderOutcome === "empty") older.resolve({ data: [] })
        else older.reject(new Error("obsolete request failed"))
      })

      expect(screen.getByText(story.title)).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("keeps loading while a newer list request is still pending", async () => {
    const older = deferred<{ data: (typeof story)[] }>()
    const newer = deferred<{ data: (typeof story)[] }>()
    mocks.getStories.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

    renderStoriesAdmin()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.refresh" }))
    await act(async () => older.resolve({ data: [] }))
    expect(screen.getByLabelText("loading")).toBeInTheDocument()
    expect(screen.queryByText("stories:list.empty")).not.toBeInTheDocument()
    await act(async () => newer.resolve({ data: [story] }))
    expect(screen.getByText(story.title)).toBeInTheDocument()
  })

  it("spins the refresh icon only while the story list is loading", async () => {
    const pending = deferred<{ data: (typeof story)[] }>()
    mocks.getStories.mockReturnValueOnce(pending.promise)

    renderStoriesAdmin()
    const refreshIcon = () =>
      screen
        .getByRole("button", { name: "common:buttons.refresh" })
        .querySelector<SVGElement>("svg.h-4.w-4")
    expect(refreshIcon()).toHaveClass("animate-spin")

    await act(async () => pending.resolve({ data: [story] }))
    expect(screen.getByText(story.title)).toBeInTheDocument()
    expect(refreshIcon()).not.toHaveClass("animate-spin")
  })

  it("keeps the newest result when a translation change starts another load", async () => {
    const older = deferred<{ data: (typeof story)[] }>()
    const newer = deferred<{ data: (typeof story)[] }>()
    mocks.getStories.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    const view = renderStoriesAdmin()
    mocks.t = (key: string) => key
    view.rerender(<StoriesAdmin />)
    expect(mocks.getStories).toHaveBeenCalledTimes(2)
    await act(async () => newer.resolve({ data: [story] }))
    await act(async () => older.resolve({ data: [] }))
    expect(screen.getByText(story.title)).toBeInTheDocument()
  })

  it("retires in-flight results when the same administrator starts a new session", async () => {
    const older = deferred<{ data: (typeof story)[] }>()
    const newer = deferred<{ data: (typeof story)[] }>()
    mocks.getStories.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    renderStoriesAdmin()

    await act(async () => {
      invalidateSessionEpoch()
      older.resolve({ data: [story] })
      await Promise.resolve()
    })
    await waitFor(() => expect(mocks.getStories).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(story.title)).not.toBeInTheDocument()
    await act(async () => newer.resolve({ data: [story] }))
    expect(screen.getByText(story.title)).toBeInTheDocument()
  })

  it("does not let an old mutation start a refresh in a new session", async () => {
    const pendingSave = deferred<void>()
    const nextLoad = deferred<{ data: (typeof story)[] }>()
    mocks.getStories.mockResolvedValueOnce({ data: [story] }).mockReturnValueOnce(nextLoad.promise)
    mocks.updateStory.mockReturnValueOnce(pendingSave.promise)
    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
    expect(mocks.updateStory).toHaveBeenCalledTimes(1)

    await act(async () => {
      invalidateSessionEpoch()
      pendingSave.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(mocks.getStories).toHaveBeenCalledTimes(2))
    await act(async () => nextLoad.resolve({ data: [story] }))
    expect(screen.getByText(story.title)).toBeInTheDocument()
    expect(mocks.getStories).toHaveBeenCalledTimes(2)
  })

  it("loads and refreshes normally under StrictMode", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    renderStoriesAdmin(
      <StrictMode>
        <StoriesAdmin />
      </StrictMode>
    )
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    const initialCalls = mocks.getStories.mock.calls.length
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.refresh" }))
    await waitFor(() => expect(mocks.getStories).toHaveBeenCalledTimes(initialCalls + 1))
    expect(screen.getByText(story.title)).toBeInTheDocument()
  })

  it("does not reuse an old list when the administrator logs out and back in", async () => {
    const older = deferred<{ data: (typeof story)[] }>()
    const newer = deferred<{ data: (typeof story)[] }>()
    mocks.getStories.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    const view = renderStoriesAdmin()
    mocks.user = null
    view.rerender(<StoriesAdmin />)
    expect(screen.getByText("stories:notAuthorized")).toBeInTheDocument()
    await act(async () => older.resolve({ data: [story] }))

    mocks.user = { id: "admin-1", role: "admin" }
    view.rerender(<StoriesAdmin />)
    expect(screen.queryByText(story.title)).not.toBeInTheDocument()
    await act(async () => newer.resolve({ data: [story] }))
    expect(screen.getByText(story.title)).toBeInTheDocument()
  })

  it("clears the previous administrator's list and ignores its late refresh", async () => {
    const older = deferred<{ data: (typeof story)[] }>()
    const newer = deferred<{ data: (typeof story)[] }>()
    const nextStory = { ...story, id: "story-2", title: "Next administrator story" }
    mocks.getStories
      .mockResolvedValueOnce({ data: [story] })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise)
    const view = renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.refresh" }))

    mocks.user = { id: "admin-2", role: "admin" }
    view.rerender(<StoriesAdmin />)
    expect(screen.queryByText(story.title)).not.toBeInTheDocument()
    expect(mocks.getStories).toHaveBeenCalledTimes(3)
    await act(async () => older.resolve({ data: [story] }))
    expect(screen.queryByText(story.title)).not.toBeInTheDocument()
    await act(async () => newer.resolve({ data: [nextStory] }))
    expect(screen.getByText(nextStory.title)).toBeInTheDocument()
  })

  it("clears the old admin view and skips fetching when another tab changes generation", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    const previousAuth = useAuthStore.getState()
    const oldRefresh = deferred<{ data: (typeof story)[] }>()
    localStorage.removeItem(generationKey)
    acceptBrowserSessionGeneration()
    rotateBrowserSession()
    mocks.getStories
      .mockResolvedValueOnce({ data: [story] })
      .mockReturnValueOnce(oldRefresh.promise)
    const view = renderStoriesAdmin()
    try {
      expect(await screen.findByText(story.title)).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Private draft" },
      })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.refresh" }))
      expect(mocks.getStories).toHaveBeenCalledTimes(2)

      useAuthStore.setState({ user: mocks.user as UserState, loading: false })
      expect(() => evaluateAdminGuard(useAuthStore.getState())).not.toThrow()
      await act(async () => {
        localStorage.setItem(generationKey, JSON.stringify({ nonce: "new-session", hash: null }))
        window.dispatchEvent(new StorageEvent("storage", { key: generationKey }))
        await Promise.resolve()
      })
      expect(screen.queryByText(story.title)).not.toBeInTheDocument()
      expect(screen.queryByLabelText("stories:form.titleRu")).not.toBeInTheDocument()
      expect(screen.queryByDisplayValue("Private draft")).not.toBeInTheDocument()
      expect(mocks.getStories).toHaveBeenCalledTimes(2)

      await act(async () => oldRefresh.resolve({ data: [story] }))
      expect(screen.queryByText(story.title)).not.toBeInTheDocument()
      expect(mocks.getStories).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      localStorage.removeItem(generationKey)
      acceptBrowserSessionGeneration()
      useAuthStore.setState({ user: previousAuth.user, loading: previousAuth.loading })
    }
  })

  it("still loads online when browser storage is unavailable", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    localStorage.removeItem(generationKey)
    acceptBrowserSessionGeneration()
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable")
    })
    let unmount = () => {}
    try {
      expect(JSON.parse(getSessionIdentitySnapshot())[2]).toBe(false)
      mocks.getStories.mockResolvedValueOnce({ data: [story] })
      unmount = renderStoriesAdmin().unmount
      expect(await screen.findByText(story.title)).toBeInTheDocument()
      expect(mocks.getStories).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      getItem.mockRestore()
      acceptBrowserSessionGeneration()
    }
  })

  it("hydrates the admin page before switching to the browser session snapshot", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = (
      <QueryClientProvider client={queryClient}>
        <StoriesAdmin />
      </QueryClientProvider>
    )
    const container = document.createElement("div")
    document.body.appendChild(container)
    container.innerHTML = renderToString(tree)
    const recoverableError = vi.fn()
    let root: Root | undefined
    try {
      await act(async () => {
        root = hydrateRoot(container, tree, { onRecoverableError: recoverableError })
        await Promise.resolve()
      })
      expect(await screen.findByText(story.title)).toBeInTheDocument()
      expect(recoverableError).not.toHaveBeenCalled()
    } finally {
      if (root) act(() => root?.unmount())
      container.remove()
    }
  })

  it("does not publish an earlier request after unmount and remount", async () => {
    const older = deferred<{ data: (typeof story)[] }>()
    const newer = deferred<{ data: (typeof story)[] }>()
    const nextStory = { ...story, id: "story-2", title: "Remounted administrator story" }
    mocks.getStories.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    const view = renderStoriesAdmin()
    view.unmount()
    renderStoriesAdmin()
    await act(async () => newer.resolve({ data: [nextStory] }))
    await act(async () => older.resolve({ data: [story] }))
    expect(screen.getByText(nextStory.title)).toBeInTheDocument()
    expect(screen.queryByText(story.title)).not.toBeInTheDocument()
  })

  it("advances story expiry on one shared clock without changing item order or edits", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-10-20T10:00:00.000Z"))
    const firstStory = {
      ...story,
      id: "story-first",
      title: "First story",
      expires_at: "2026-10-20T10:01:00.000Z",
    }
    const secondStory = {
      ...story,
      id: "story-second",
      title: "Second story",
      expires_at: "2026-10-20T10:02:00.000Z",
    }
    mocks.getStories.mockResolvedValueOnce({ data: [firstStory, secondStory] })
    const timersBefore = vi.getTimerCount()
    const view = renderStoriesAdmin()
    let unmounted = false

    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByText(firstStory.title)).toBeInTheDocument()
      expect(screen.getByText("in 1 minute")).toBeInTheDocument()
      expect(screen.getByText("in 2 minutes")).toBeInTheDocument()

      const firstExpiryInput = screen.getAllByLabelText("stories:form.expiresAt")[1]!
      fireEvent.change(firstExpiryInput, { target: { value: "2026-10-20T10:05" } })
      expect(firstExpiryInput).toHaveValue("2026-10-20T10:05")

      act(() => vi.advanceTimersByTime(60_000))
      expect(screen.getByText("now")).toBeInTheDocument()
      expect(screen.getByText("in 1 minute")).toBeInTheDocument()
      expect(firstExpiryInput).toHaveValue("2026-10-20T10:05")
      expect(vi.getTimerCount()).toBe(timersBefore + 1)
      expect(
        screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)
      ).toEqual([firstStory.title, secondStory.title])

      act(() => vi.advanceTimersByTime(60_000))
      expect(screen.getByText("1 minute ago")).toBeInTheDocument()
      expect(screen.getByText("now")).toBeInTheDocument()
      expect(
        screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)
      ).toEqual([firstStory.title, secondStory.title])

      view.unmount()
      unmounted = true
      expect(vi.getTimerCount()).toBe(timersBefore)
    } finally {
      if (!unmounted) view.unmount()
      vi.useRealTimers()
    }
  })

  it("uses the wide admin page width shared with the other admin pages", async () => {
    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")

    const page = screen.getByRole("heading", { level: 1, name: "stories:pageTitle" }).parentElement
    expect(page).toHaveClass("mx-auto", "w-full", "max-w-(--layout-max-wide)", "px-fluid-x")
    expect(page).not.toHaveClass("max-w-(--layout-max-page)")
  })

  it("lets every single-line story field fill its grid column", async () => {
    const { container } = renderStoriesAdmin()
    await screen.findByText("stories:list.empty")

    const singleLine = Array.from(container.querySelectorAll("label")).filter((label) =>
      label.querySelector("input:not([type=file])")
    )
    expect(singleLine.length).toBeGreaterThanOrEqual(5)
    for (const label of singleLine) expect(label).toHaveAttribute("data-full-width", "true")
  })

  it("validates required fields before creating a story", async () => {
    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.required")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("submits a valid new story and refreshes the list", async () => {
    const { container } = renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    // The success is announced from a polite region mounted before it: a live
    // region inserted already holding its text can be skipped.
    const region = container.querySelector('[aria-live="polite"][aria-atomic="true"].sr-only')
    expect(region).toBeEmptyDOMElement()

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "New story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "New story text" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
      target: { value: "2026-08-02T10:00" },
    })

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    await waitFor(() => {
      expect(mocks.createStory).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "New story",
          short_text: "New story text",
          is_active: true,
          published_at: expect.any(String),
          expires_at: expect.any(String),
        })
      )
    })
    // A success is a polite status, never an alert, and the region speaks it once.
    const success = await screen.findByRole("status")
    expect(success).toHaveTextContent("stories:form.success")
    expect(success).toHaveAttribute("aria-live", "off")
    expect(region).toHaveTextContent("stories:form.success")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(mocks.getStories).toHaveBeenCalledTimes(2)
  })

  it("trims required text and omits whitespace-only optional fields", async () => {
    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "  New story  " },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "  New story text  " },
    })
    fireEvent.change(screen.getByLabelText("stories:form.titleEn"), {
      target: { value: "   " },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextEn"), {
      target: { value: "\t" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.ctaUrl"), {
      target: { value: "  " },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
      target: { value: "2026-08-02T10:00" },
    })

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
    expect(mocks.createStory.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        title: "New story",
        short_text: "New story text",
      })
    )
    expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("title_en")
    expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("short_text_en")
    expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("cta_url")
  })

  it("shows the API error when loading stories fails", async () => {
    mocks.getStories.mockRejectedValueOnce(new Error("story service unavailable"))

    renderStoriesAdmin()

    expect(await screen.findByRole("alert")).toHaveTextContent("story service unavailable")
    // Nothing is known about the list after a failed load.
    expect(screen.queryByText("stories:list.empty")).not.toBeInTheDocument()
  })

  it("normalizes a non-array list response to the empty state", async () => {
    mocks.getStories.mockResolvedValueOnce({ data: { items: [] } })

    renderStoriesAdmin()

    expect(await screen.findByText("stories:list.empty")).toBeInTheDocument()
    expect(screen.getByText("stories:list.title")).toBeInTheDocument()
  })

  it("validates invalid and non-increasing form dates before submitting", async () => {
    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "New story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "New story text" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "" },
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.invalidDate")
    expect(mocks.createStory).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-02T10:00" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.expirationAfterPublish")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it("uploads a cover and includes optional form fields in the request", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:story-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockResolvedValue({ url: "https://cdn.example/story.png" })

    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Новая история" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.titleEn"), {
      target: { value: "New story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Текст" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextEn"), {
      target: { value: "Text" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.ctaUrl"), {
      target: { value: "https://example.com/story" },
    })
    fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
      target: {
        files: [pngFile("story.png")],
      },
    })

    expect(await screen.findByAltText("stories:form.previewAlt")).toHaveAttribute(
      "src",
      "blob:story-cover"
    )
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    await waitFor(() => {
      expect(mocks.uploadStoryCover).toHaveBeenCalledWith(expect.any(File))
      expect(mocks.createStory).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Новая история",
          short_text: "Текст",
          title_en: "New story",
          short_text_en: "Text",
          cta_url: "https://example.com/story",
          cover_url: "https://cdn.example/story.png",
          is_active: true,
        })
      )
    })

    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:story-cover")
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("surfaces a structured API error from cover upload", async () => {
    mocks.uploadStoryCover.mockRejectedValue({
      isAxiosError: true,
      response: { data: { detail: "cover rejected" } },
    })

    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "New story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "New story text" },
    })
    fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
      target: {
        files: [pngFile("story.png")],
      },
    })
    await screen.findByAltText("stories:form.previewAlt")
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("cover rejected")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it.each([
    ["English", "create", enStories],
    ["Russian", "create", ruStories],
    ["English", "update", enStories],
    ["Russian", "update", ruStories],
  ] as const)(
    "shows the %s localized fallback when cover upload fails during %s",
    async (_language, action, locale) => {
      const expectedKey =
        action === "create" ? "stories:errors.createFailed" : "stories:errors.coverUpdateFailed"
      const expectedMessage =
        action === "create" ? locale.errors.createFailed : locale.errors.coverUpdateFailed
      mocks.t = (key: string) => (key === expectedKey ? expectedMessage : key)
      mocks.generatedUploadStoryCover.mockResolvedValueOnce({ data: undefined })
      if (action === "update") mocks.getStories.mockResolvedValue({ data: [story] })
      const actualStories = await vi.importActual<typeof import("@/api/stories")>("@/api/stories")
      mocks.uploadStoryCover.mockImplementation(actualStories.uploadStoryCover)
      const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cover-failure")
      const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      const { unmount } = renderStoriesAdmin()

      try {
        if (action === "create") {
          await screen.findByText("stories:list.empty")
          fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
            target: { value: "New story" },
          })
          fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
            target: { value: "Story text" },
          })
          fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
            target: { files: [pngFile("story.png")] },
          })
          await screen.findByAltText("stories:form.previewAlt")
          fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
        } else {
          await screen.findByText(story.title)
          fireEvent.change(screen.getAllByLabelText("stories:list.actions.pickCover").at(-1)!, {
            target: { files: [pngFile("story.png")] },
          })
          const updateCover = screen.getByRole("button", {
            name: "stories:list.actions.updateCover",
          })
          await waitFor(() => expect(updateCover).toBeEnabled())
          fireEvent.click(updateCover)
        }

        expect(await screen.findByRole("alert")).toHaveTextContent(expectedMessage)
        expect(mocks.generatedUploadStoryCover).toHaveBeenCalledOnce()
        expect(mocks.createStory).not.toHaveBeenCalled()
        expect(mocks.updateStory).not.toHaveBeenCalled()
      } finally {
        unmount()
        createObjectUrl.mockRestore()
        revokeObjectUrl.mockRestore()
      }
    }
  )

  it("allows one cover update at a time and requires a new selection after saving", async () => {
    const pendingUpload = deferred<{ url: string }>()
    const pendingSave = deferred<void>()
    const file = pngFile("cover.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:item-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    mocks.updateStory.mockReturnValueOnce(pendingSave.promise)

    const { unmount } = renderStoriesAdmin()
    await screen.findByText(story.title)
    const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
    const coverInput = screen.getByLabelText("stories:list.actions.pickCover")

    expect(updateCover).toBeDisabled()
    fireEvent.click(updateCover)
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()

    fireEvent.change(coverInput, { target: { files: [file] } })
    await waitFor(() => expect(updateCover).toBeEnabled())
    fireEvent.click(updateCover)

    expect(updateCover).toBeDisabled()
    expect(updateCover).toHaveAttribute("aria-busy", "true")
    expect(mocks.uploadStoryCover).toHaveBeenCalledExactlyOnceWith(file)
    expect(mocks.updateStory).not.toHaveBeenCalled()
    fireEvent.click(updateCover)
    expect(mocks.uploadStoryCover).toHaveBeenCalledTimes(1)

    await act(async () => {
      pendingUpload.resolve({ url: "https://cdn.example/new.png" })
      await pendingUpload.promise
    })
    expect(mocks.updateStory).toHaveBeenCalledExactlyOnceWith(story.id, {
      cover_url: "https://cdn.example/new.png",
    })
    expect(updateCover).toBeDisabled()
    expect(updateCover).toHaveAttribute("aria-busy", "true")
    fireEvent.click(updateCover)
    expect(mocks.uploadStoryCover).toHaveBeenCalledTimes(1)
    expect(mocks.updateStory).toHaveBeenCalledTimes(1)

    await act(async () => {
      pendingSave.resolve()
      await pendingSave.promise
    })
    expect(mocks.getStories).toHaveBeenCalledTimes(2)
    expect(updateCover).toBeDisabled()
    expect(updateCover).not.toHaveAttribute("aria-busy")
    expect(screen.queryByAltText("stories:list.coverAlt")).not.toBeInTheDocument()

    fireEvent.change(coverInput, {
      target: { files: [pngFile("next.png")] },
    })
    await waitFor(() => expect(updateCover).toBeEnabled())
    unmount()
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("disables the story cover picker, file input, and clear button while updating the cover", async () => {
    const pendingUpload = deferred<{ url: string }>()
    const file = pngFile("cover.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:item-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    const { unmount } = renderStoriesAdmin()

    try {
      await screen.findByText(story.title)
      const coverInput = screen.getByLabelText("stories:list.actions.pickCover")
      fireEvent.change(coverInput, { target: { files: [file] } })

      const clearCover = await screen.findByRole("button", {
        name: "stories:list.actions.clearCover",
      })
      const updateCover = screen.getByRole("button", {
        name: "stories:list.actions.updateCover",
      })
      await waitFor(() => expect(updateCover).toBeEnabled())
      fireEvent.click(updateCover)

      expect(screen.getByRole("button", { name: "common:buttons.changePhoto" })).toBeDisabled()
      expect(coverInput).toBeDisabled()
      expect(clearCover).toBeDisabled()

      await act(async () => {
        pendingUpload.resolve({ url: "https://cdn.example/updated.png" })
        await pendingUpload.promise
      })
      await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())
      const pickCover = await screen.findByRole("button", {
        name: "stories:list.actions.pickCover",
      })
      await waitFor(() => expect(pickCover).toBeEnabled())
      expect(coverInput).toBeEnabled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("disables create form fields, cover controls, and reset button while submitting a story", async () => {
    const pendingUpload = deferred<{ url: string }>()
    const pendingCreate = deferred<{ id: string }>()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:submit-disabled")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    mocks.createStory.mockReturnValueOnce(pendingCreate.promise)
    const { unmount } = renderStoriesAdmin()

    try {
      await screen.findByText("stories:list.empty")
      const titleRu = screen.getByLabelText("stories:form.titleRu")
      const titleEn = screen.getByLabelText("stories:form.titleEn")
      const shortTextRu = screen.getByLabelText("stories:form.shortTextRu")
      const shortTextEn = screen.getByLabelText("stories:form.shortTextEn")
      const ctaUrl = screen.getByLabelText("stories:form.ctaUrl")
      const publishedAt = screen.getByLabelText("stories:form.publishedAt")
      const expiresAt = screen.getByLabelText("stories:form.expiresAt")
      const coverInput = screen.getByLabelText("common:buttons.uploadPhoto")
      const resetButton = screen.getByRole("button", { name: "common:buttons.reset" })

      fireEvent.change(titleRu, { target: { value: "Submitting story" } })
      fireEvent.change(shortTextRu, { target: { value: "Submitting text" } })
      fireEvent.change(publishedAt, { target: { value: "2026-08-01T10:00" } })
      fireEvent.change(expiresAt, { target: { value: "2026-08-02T10:00" } })
      fireEvent.change(coverInput, { target: { files: [pngFile("submit.png")] } })

      const changePhotoButton = await screen.findByRole("button", {
        name: "common:buttons.changePhoto",
      })
      const resetCoverButton = screen.getByRole("button", { name: "stories:form.resetCover" })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

      await waitFor(() => expect(mocks.uploadStoryCover).toHaveBeenCalledOnce())
      for (const control of [
        titleRu,
        titleEn,
        shortTextRu,
        shortTextEn,
        ctaUrl,
        publishedAt,
        expiresAt,
        changePhotoButton,
        coverInput,
        resetCoverButton,
        resetButton,
      ]) {
        expect(control).toBeDisabled()
      }

      await act(async () => {
        pendingUpload.resolve({ url: "https://cdn.example/submit.png" })
        await pendingUpload.promise
      })
      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
      expect(titleRu).toBeDisabled()
      expect(resetButton).toBeDisabled()

      await act(async () => {
        pendingCreate.resolve({ id: "created-story" })
        await pendingCreate.promise
      })
      expect(await screen.findByRole("status")).toHaveTextContent("stories:form.success")
      expect(titleRu).toBeEnabled()
      expect(screen.getByRole("button", { name: "common:buttons.uploadPhoto" })).toBeEnabled()
      expect(coverInput).toBeEnabled()
      expect(resetButton).toBeEnabled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores synchronous reset cover click fired right after submitting a story", async () => {
    const pendingUpload = deferred<{ url: string }>()
    const pendingCreate = deferred<{ id: string }>()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:sync-reset")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    mocks.createStory.mockReturnValueOnce(pendingCreate.promise)
    const { unmount } = renderStoriesAdmin()

    try {
      await screen.findByText("stories:list.empty")
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Sync reset story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Sync reset text" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pngFile("sync-reset.png")] },
      })

      const resetCoverButton = await screen.findByRole("button", {
        name: "stories:form.resetCover",
      })
      fireEvent.click(resetCoverButton)
      expect(screen.queryByAltText("stories:form.previewAlt")).not.toBeInTheDocument()

      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pngFile("sync-reset.png")] },
      })
      const activeResetCoverButton = await screen.findByRole("button", {
        name: "stories:form.resetCover",
      })
      const submitButton = screen.getByRole("button", { name: "common:buttons.submit" })

      act(() => {
        submitButton.click()
        activeResetCoverButton.click()
      })

      expect(mocks.uploadStoryCover).toHaveBeenCalledOnce()
      expect(screen.getByAltText("stories:form.previewAlt")).toBeInTheDocument()
      expect(activeResetCoverButton).toBeDisabled()

      await act(async () => {
        pendingUpload.resolve({ url: "https://cdn.example/sync-reset.png" })
        await pendingUpload.promise
      })
      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
      await act(async () => {
        pendingCreate.resolve({ id: "created-story" })
        await pendingCreate.promise
      })
      expect(await screen.findByRole("status")).toHaveTextContent("stories:form.success")
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it.each(["upload", "save"])(
    "keeps the selected cover available to retry after a failed %s",
    async (failedStage) => {
      const pendingUpload = deferred<{ url: string }>()
      const pendingSave = deferred<void>()
      const file = pngFile("retry.png")
      const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:retry-cover")
      const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      mocks.getStories.mockResolvedValue({ data: [story] })
      mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
      if (failedStage === "save") mocks.updateStory.mockReturnValueOnce(pendingSave.promise)

      const { unmount } = renderStoriesAdmin()
      await screen.findByText(story.title)
      const updateCover = screen.getByRole("button", {
        name: "stories:list.actions.updateCover",
      })
      fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
        target: { files: [file] },
      })
      await waitFor(() => expect(updateCover).toBeEnabled())
      fireEvent.click(updateCover)
      expect(updateCover).toBeDisabled()

      await act(async () => {
        if (failedStage === "upload") {
          pendingUpload.reject(new Error("cover update failed"))
        } else {
          pendingUpload.resolve({ url: "https://cdn.example/retry.png" })
          await pendingUpload.promise
          pendingSave.reject(new Error("cover update failed"))
        }
      })

      expect(screen.getByRole("alert")).toHaveTextContent("cover update failed")
      expect(updateCover).toBeEnabled()
      expect(updateCover).not.toHaveAttribute("aria-busy")
      expect(screen.getByAltText("stories:list.coverAlt")).toHaveAttribute(
        "src",
        "blob:retry-cover"
      )
      expect(mocks.uploadStoryCover).toHaveBeenCalledExactlyOnceWith(file)
      expect(mocks.updateStory).toHaveBeenCalledTimes(failedStage === "upload" ? 0 : 1)
      expect(mocks.getStories).toHaveBeenCalledTimes(1)

      mocks.uploadStoryCover.mockResolvedValueOnce({ url: "https://cdn.example/retried.png" })
      mocks.updateStory.mockResolvedValueOnce(undefined)
      fireEvent.click(updateCover)
      await waitFor(() => {
        expect(mocks.getStories).toHaveBeenCalledTimes(2)
      })
      expect(mocks.uploadStoryCover).toHaveBeenNthCalledWith(2, file)
      expect(mocks.updateStory).toHaveBeenLastCalledWith(story.id, {
        cover_url: "https://cdn.example/retried.png",
      })
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.queryByAltText("stories:list.coverAlt")).not.toBeInTheDocument()
      expect(updateCover).toBeDisabled()
      expect(updateCover).not.toHaveAttribute("aria-busy")
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  )

  it("handles timer validation, cover update, and delete cancellation", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:item-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({
      data: [
        { ...story, cover_url: "https://cdn.example/old.png", cta_url: "https://example.com" },
      ],
    })
    mocks.uploadStoryCover.mockResolvedValue({ url: "https://cdn.example/new.png" })

    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()

    const itemInputs = screen.getAllByLabelText("stories:list.actions.pickCover")
    fireEvent.change(itemInputs.at(-1)!, {
      target: { files: [new File(["not-an-image"], "story.txt", { type: "text/plain" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageFormats")

    fireEvent.change(itemInputs.at(-1)!, {
      target: { files: [pngFile("story.png")] },
    })
    const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
    await waitFor(() => expect(updateCover).toBeEnabled())
    fireEvent.click(updateCover)
    await waitFor(() => {
      expect(mocks.uploadStoryCover).toHaveBeenCalledWith(expect.any(File))
      expect(mocks.updateStory).toHaveBeenCalledWith(story.id, {
        cover_url: "https://cdn.example/new.png",
      })
    })

    const timerInputs = screen.getAllByLabelText("stories:form.publishedAt")
    const expiryInputs = screen.getAllByLabelText("stories:form.expiresAt")
    fireEvent.change(timerInputs.at(-1)!, { target: { value: "2026-08-02T10:00" } })
    fireEvent.change(expiryInputs.at(-1)!, { target: { value: "2026-08-01T10:00" } })
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.expirationAfterPublish")

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:item-cover")
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("covers item date errors, successful timer updates, refresh, and action failures", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()

    mocks.getStories.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.refresh" }))
    await waitFor(() =>
      expect(mocks.getStories).toHaveBeenCalledWith("/stories/all", {
        params: { limit: 100, offset: 0 },
        headers: { "Cache-Control": "no-cache, no-store" },
      })
    )

    const publishedInput = screen.getAllByLabelText("stories:form.publishedAt").at(-1)!
    const expiryInput = screen.getAllByLabelText("stories:form.expiresAt").at(-1)!
    fireEvent.change(publishedInput, { target: { value: "" } })
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
    expect(screen.getByRole("alert")).toHaveTextContent("stories:errors.invalidDate")

    fireEvent.change(publishedInput, { target: { value: "2026-08-01T10:00" } })
    fireEvent.change(expiryInput, { target: { value: "2026-08-02T10:00" } })
    mocks.updateStory.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
    await waitFor(() => {
      expect(mocks.updateStory).toHaveBeenCalledWith(story.id, {
        published_at: localDateTimeToIso("2026-08-01T10:00"),
        expires_at: localDateTimeToIso("2026-08-02T10:00"),
      })
    })

    mocks.updateStory.mockRejectedValueOnce({})
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("stories:errors.unpublishFailed")

    mocks.deleteStory.mockRejectedValueOnce({})
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    fireEvent.click(screen.getAllByRole("button", { name: "common:buttons.delete" }).at(-1)!)
    expect(await screen.findByRole("alert")).toHaveTextContent("stories:errors.deleteFailed")
  })

  it("surfaces timer and item cover update failures", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:failure-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    const { unmount } = renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()

    mocks.updateStory.mockRejectedValueOnce({})
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("stories:errors.updateFailed")

    mocks.uploadStoryCover.mockRejectedValueOnce(new Error("cover update failed"))
    const coverInput = screen.getAllByLabelText("stories:list.actions.pickCover").at(-1)!
    fireEvent.change(coverInput, {
      target: { files: [pngFile("failure.png")] },
    })
    const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
    await waitFor(() => expect(updateCover).toBeEnabled())
    fireEvent.click(updateCover)
    expect(await screen.findByRole("alert")).toHaveTextContent("cover update failed")

    unmount()
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:failure-cover")
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("replaces form previews and rejects an upload response without a URL", async () => {
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:first-cover")
      .mockReturnValueOnce("blob:second-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockResolvedValueOnce({})

    const { unmount } = renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    const coverInput = screen.getByLabelText("common:buttons.uploadPhoto")
    const firstFile = pngFile("first.png")
    const secondFile = pngFile("second.png")

    fireEvent.change(coverInput, { target: { files: [] } })
    fireEvent.change(coverInput, { target: { files: [firstFile] } })
    expect(await screen.findByText("stories:form.previewTitleFallback")).toBeInTheDocument()
    expect(screen.getByText("stories:form.previewTextFallback")).toBeInTheDocument()
    fireEvent.change(coverInput, { target: { files: [secondFile] } })
    await waitFor(() => expect(revokeObjectUrl).toHaveBeenCalledWith("blob:first-cover"))

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Story without returned cover" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Short text" },
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("stories:errors.createFailed")
    expect(mocks.createStory).not.toHaveBeenCalled()
    unmount()
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:second-cover")
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("shows an error instead of clearing the cover when an item upload has no URL", async () => {
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:item-first")
      .mockReturnValueOnce("blob:item-no-url")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockResolvedValueOnce({})

    const { unmount } = renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    const coverInput = screen.getAllByLabelText("stories:list.actions.pickCover").at(-1)!
    fireEvent.change(coverInput, { target: { files: [] } })
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateCover" }))
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()

    fireEvent.change(coverInput, {
      target: { files: [pngFile("item-first.png")] },
    })
    expect(await screen.findByAltText("stories:list.coverAlt")).toHaveAttribute(
      "src",
      "blob:item-first"
    )
    fireEvent.change(coverInput, {
      target: { files: [pngFile("item-second.png")] },
    })
    await waitFor(() => expect(revokeObjectUrl).toHaveBeenCalledWith("blob:item-first"))
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateCover" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("stories:errors.coverUpdateFailed")
    expect(mocks.updateStory).not.toHaveBeenCalled()
    unmount()
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:item-no-url")
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("uses a raw Axios string detail for cover upload errors", async () => {
    mocks.uploadStoryCover.mockRejectedValueOnce({
      isAxiosError: true,
      response: { data: "raw cover rejection" },
    })

    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Raw error story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Text" },
    })
    fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
      target: { files: [pngFile("raw.png")] },
    })
    await screen.findByAltText("stories:form.previewAlt")
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("raw cover rejection")
    expect(mocks.createStory).not.toHaveBeenCalled()
  })

  it.each([
    ["missing response data", undefined],
    ["non-string nested detail", { detail: {} }],
  ])("falls back for Axios errors with %s", async (_case, data) => {
    mocks.getStories.mockRejectedValueOnce({ isAxiosError: true, response: { data } })

    renderStoriesAdmin()

    expect(await screen.findByRole("alert")).toHaveTextContent("stories:errors.loadFailed")
  })

  it("resets an item cover whose object URL is empty", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("")
    mocks.getStories.mockResolvedValueOnce({ data: [story] })
    mocks.uploadStoryCover.mockResolvedValueOnce({ url: "https://cdn.example/new.png" })

    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    fireEvent.change(screen.getAllByLabelText("stories:list.actions.pickCover").at(-1)!, {
      target: { files: [pngFile("empty-url.png")] },
    })
    const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
    await waitFor(() => expect(updateCover).toBeEnabled())
    fireEvent.click(updateCover)

    await waitFor(() =>
      expect(mocks.updateStory).toHaveBeenCalledWith(story.id, {
        cover_url: "https://cdn.example/new.png",
      })
    )
    createObjectUrl.mockRestore()
  })

  it("finishes an item cover update safely after unmount", async () => {
    const pendingUpload = deferred<{ url: string }>()
    vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:pending-item-cover")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValueOnce({ data: [story] })
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)

    const { unmount } = renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    fireEvent.change(screen.getAllByLabelText("stories:list.actions.pickCover").at(-1)!, {
      target: { files: [pngFile("pending.png")] },
    })
    const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
    await waitFor(() => expect(updateCover).toBeEnabled())
    fireEvent.click(updateCover)
    unmount()

    await act(async () => {
      pendingUpload.resolve({ url: "https://cdn.example/pending.png" })
      await pendingUpload.promise
    })
    await waitFor(() =>
      expect(mocks.updateStory).toHaveBeenCalledWith(story.id, {
        cover_url: "https://cdn.example/pending.png",
      })
    )
    expect(mocks.getStories).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it("finishes form reset safely after unmount", async () => {
    const pendingCreate = deferred<{ id: string }>()
    mocks.createStory.mockReturnValueOnce(pendingCreate.promise)

    const { unmount } = renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "Pending story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "Pending story text" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
      target: { value: "2026-08-02T10:00" },
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
    unmount()

    await act(async () => {
      pendingCreate.resolve({ id: "created-after-unmount" })
      await pendingCreate.promise
    })
    expect(mocks.createStory).toHaveBeenCalledTimes(1)
    expect(mocks.getStories).toHaveBeenCalledTimes(1)
  })

  it("names the item cover reset and restores the saved cover", async () => {
    const existingCoverUrl = "https://cdn.example/existing.png"
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:item-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValueOnce({ data: [{ ...story, cover_url: existingCoverUrl }] })
    let unmount: (() => void) | undefined
    try {
      const view = renderStoriesAdmin()
      unmount = view.unmount
      expect(await screen.findByText(story.title)).toBeInTheDocument()
      const coverInput = screen.getAllByLabelText("stories:list.actions.pickCover").at(-1)!
      fireEvent.change(coverInput, {
        target: { files: [pngFile("pending.png")] },
      })
      expect(await screen.findByAltText("stories:list.coverAlt")).toHaveAttribute(
        "src",
        "blob:item-cover"
      )

      fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.clearCover" }))

      expect(screen.getByAltText(story.title)).toHaveAttribute("src", existingCoverUrl)
      expect(
        screen.queryByRole("button", { name: "stories:list.actions.clearCover" })
      ).not.toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      ).toBeDisabled()
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.updateStory).not.toHaveBeenCalled()
      expect(revokeObjectUrl).toHaveBeenCalledWith("blob:item-cover")
    } finally {
      unmount?.()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("rejects non-image cover files in the create form", async () => {
    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    const createCoverInput = screen.getByLabelText("common:buttons.uploadPhoto")
    fireEvent.change(createCoverInput, {
      target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageFormats")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
  })

  it("says that a cover above 5 MB is too large and uploads nothing", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()
    const hugeBytes = new Uint8Array(5 * 1024 * 1024 + 1)
    hugeBytes.set(PNG_BYTES)
    const huge = new File([hugeBytes], "huge.png", {
      type: "image/png",
    })

    fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
      target: { files: [huge] },
    })

    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageMaxSize")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
  })

  it("restricts both cover inputs to raster images and resets invalid selections", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    renderStoriesAdmin()
    expect(await screen.findByText(story.title)).toBeInTheDocument()

    const expectedAccept = "image/jpeg,image/png,image/webp"
    const createCoverInput = screen.getByLabelText("common:buttons.uploadPhoto") as HTMLInputElement
    const itemCoverInput = screen.getByLabelText(
      "stories:list.actions.pickCover"
    ) as HTMLInputElement

    expect(createCoverInput).toHaveAttribute("accept", expectedAccept)
    expect(itemCoverInput).toHaveAttribute("accept", expectedAccept)

    const svgFile = new File(["<svg/>"], "vector.svg", { type: "image/svg+xml" })
    fireEvent.change(createCoverInput, { target: { files: [svgFile] } })
    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageFormats")
    expect(createCoverInput.value).toBe("")

    fireEvent.change(itemCoverInput, { target: { files: [svgFile] } })
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("alert")
          .some((el) => el.textContent === "news:form.validation.imageFormats")
      ).toBe(true)
    )
    expect(itemCoverInput.value).toBe("")
    expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
  })

  describe("cover file validation", () => {
    const heicBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    ])
    const invalidCoverCases = [
      {
        label: "a 0-byte JPEG file",
        createFile: () => new File([], "empty.jpg", { type: "image/jpeg" }),
        expectedError: "common:errors.emptyFile",
      },
      {
        label: "a HEIC file renamed to .jpg",
        createFile: () => new File([heicBytes], "photo.jpg", { type: "image/jpeg" }),
        expectedError: "news:form.validation.imageFormats",
      },
    ]

    it.each(invalidCoverCases)(
      "refuses $label in the create-story cover picker without previewing or uploading",
      async ({ createFile, expectedError }) => {
        const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:bad-create")
        const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
        const { unmount } = renderStoriesAdmin()
        try {
          await screen.findByText("stories:list.empty")
          const createCoverInput = screen.getByLabelText(
            "common:buttons.uploadPhoto"
          ) as HTMLInputElement

          fireEvent.change(createCoverInput, { target: { files: [createFile()] } })

          expect(await screen.findByRole("alert")).toHaveTextContent(expectedError)
          expect(screen.queryByAltText("stories:form.previewAlt")).not.toBeInTheDocument()
          expect(createCoverInput.value).toBe("")
          expect(createObjectUrl).not.toHaveBeenCalled()
          expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
        } finally {
          unmount()
          createObjectUrl.mockRestore()
          revokeObjectUrl.mockRestore()
        }
      }
    )

    it.each(invalidCoverCases)(
      "refuses $label in an existing story cover picker without previewing or uploading",
      async ({ createFile, expectedError }) => {
        const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:bad-item")
        const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
        mocks.getStories.mockResolvedValue({ data: [story] })
        const { unmount } = renderStoriesAdmin()
        try {
          const title = await screen.findByText(story.title)
          const card = title.closest("section")!
          const cardQueries = within(card)
          const itemCoverInput = cardQueries.getByLabelText(
            "stories:list.actions.pickCover"
          ) as HTMLInputElement

          fireEvent.change(itemCoverInput, { target: { files: [createFile()] } })

          expect(await cardQueries.findByRole("alert")).toHaveTextContent(expectedError)
          expect(cardQueries.queryByAltText("stories:list.coverAlt")).not.toBeInTheDocument()
          expect(
            cardQueries.getByRole("button", { name: "stories:list.actions.updateCover" })
          ).toBeDisabled()
          expect(itemCoverInput.value).toBe("")
          expect(createObjectUrl).not.toHaveBeenCalled()
          expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
        } finally {
          unmount()
          createObjectUrl.mockRestore()
          revokeObjectUrl.mockRestore()
        }
      }
    )
  })

  it("ignores a slower cover check after a newer file replaces it", async () => {
    const first = createDeferredPngFile("first.png")
    const second = createDeferredPngFile("second.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:second-only")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      const coverInput = screen.getByLabelText("common:buttons.uploadPhoto")

      fireEvent.change(coverInput, { target: { files: [first.file] } })
      fireEvent.change(coverInput, { target: { files: [second.file] } })

      await act(async () => {
        first.header.resolve(PNG_BYTES.slice().buffer)
        await first.header.promise
        await Promise.resolve()
      })
      expect(screen.queryByAltText("stories:form.previewAlt")).not.toBeInTheDocument()
      expect(createObjectUrl).not.toHaveBeenCalled()

      await act(async () => {
        second.header.resolve(PNG_BYTES.slice().buffer)
        await second.header.promise
      })
      expect(await screen.findByAltText("stories:form.previewAlt")).toHaveAttribute(
        "src",
        "blob:second-only"
      )
      expect(createObjectUrl).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores a pending cover check after resetting the form", async () => {
    const pending = createDeferredPngFile("reset-me.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:reset-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pending.file] },
      })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.reset" }))

      await act(async () => {
        pending.header.resolve(PNG_BYTES.slice().buffer)
        await pending.header.promise
        await Promise.resolve()
      })
      expect(screen.queryByAltText("stories:form.previewAlt")).not.toBeInTheDocument()
      expect(createObjectUrl).not.toHaveBeenCalled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("waits for a pending cover check on submit and ignores a duplicate click", async () => {
    const pending = createDeferredPngFile("pending-submit.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pending-submit")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockResolvedValueOnce({ url: "https://cdn.example/pending.png" })
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Pending cover story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Pending cover text" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pending.file] },
      })

      const submit = screen.getByRole("button", { name: "common:buttons.submit" })
      act(() => {
        submit.click()
        submit.click()
      })
      expect(submit).toBeDisabled()
      expect(submit).toHaveAttribute("aria-busy", "true")
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()

      await act(async () => {
        pending.header.resolve(PNG_BYTES.slice().buffer)
        await pending.header.promise
      })

      await waitFor(() => {
        expect(mocks.uploadStoryCover).toHaveBeenCalledExactlyOnceWith(pending.file)
        expect(mocks.createStory).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Pending cover story",
            cover_url: "https://cdn.example/pending.png",
          })
        )
      })
      expect(await screen.findByRole("status")).toHaveTextContent("stories:form.success")
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("stops form submission when a pending cover check rejects the file", async () => {
    const heicBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    ])
    const pending = createDeferredPngFile("fake.png", heicBytes)
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fake-submit")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Rejected cover story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Rejected cover text" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pending.file] },
      })

      const submit = screen.getByRole("button", { name: "common:buttons.submit" })
      fireEvent.click(submit)
      expect(submit).toBeDisabled()

      await act(async () => {
        pending.header.resolve(heicBytes.slice().buffer)
        await pending.header.promise
      })

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "news:form.validation.imageFormats"
      )
      expect(submit).toBeEnabled()
      expect(createObjectUrl).not.toHaveBeenCalled()
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory).not.toHaveBeenCalled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("does not upload or create a story after unmounting during a pending cover check", async () => {
    const pending = createDeferredPngFile("unmount-submit.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unmount-submit")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const view = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Unmounted story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Unmounted text" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pending.file] },
      })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
      view.unmount()

      await act(async () => {
        pending.header.resolve(PNG_BYTES.slice().buffer)
        await pending.header.promise
        await Promise.resolve()
      })
      expect(createObjectUrl).not.toHaveBeenCalled()
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory).not.toHaveBeenCalled()
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("does not upload or create a story when the session rotates during a pending cover check", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    localStorage.removeItem(generationKey)
    acceptBrowserSessionGeneration()
    rotateBrowserSession()
    const pending = createDeferredPngFile("rotated-submit.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rotated-submit")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Rotated story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Rotated text" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pending.file] },
      })
      const submit = screen.getByRole("button", { name: "common:buttons.submit" })
      fireEvent.click(submit)
      expect(submit).toBeDisabled()

      localStorage.setItem(generationKey, JSON.stringify({ nonce: "other-session", hash: null }))
      await act(async () => {
        pending.header.resolve(PNG_BYTES.slice().buffer)
        await pending.header.promise
      })

      await waitFor(() => expect(submit).toBeEnabled())
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory).not.toHaveBeenCalled()
    } finally {
      unmount()
      localStorage.removeItem(generationKey)
      acceptBrowserSessionGeneration()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("clears a previous item cover error when a valid cover is selected", async () => {
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:cleared-item-error")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      const itemInput = screen.getByLabelText("stories:list.actions.pickCover")

      fireEvent.change(itemInput, {
        target: { files: [new File(["nope"], "notes.txt", { type: "text/plain" })] },
      })
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "news:form.validation.imageFormats"
      )

      fireEvent.change(itemInput, { target: { files: [pngFile("valid.png")] } })
      expect(await screen.findByAltText("stories:list.coverAlt")).toHaveAttribute(
        "src",
        "blob:cleared-item-error"
      )
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "stories:list.actions.updateCover" })).toBeEnabled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores a duplicate synchronous click on update cover", async () => {
    const pendingUpload = deferred<{ url: string }>()
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:double-click-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
        target: { files: [pngFile("double.png")] },
      })
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      await waitFor(() => expect(updateCover).toBeEnabled())

      act(() => {
        updateCover.click()
        updateCover.click()
      })
      expect(mocks.uploadStoryCover).toHaveBeenCalledTimes(1)

      await act(async () => {
        pendingUpload.resolve({ url: "https://cdn.example/once.png" })
        await pendingUpload.promise
      })
      await waitFor(() =>
        expect(mocks.updateStory).toHaveBeenCalledExactlyOnceWith(story.id, {
          cover_url: "https://cdn.example/once.png",
        })
      )
      await waitFor(() => expect(updateCover).toBeDisabled())
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores duplicate synchronous clicks on update timer and disables sibling item actions", async () => {
    const pendingSave = deferred<void>()
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:double-click-timer")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.updateStory.mockReturnValueOnce(pendingSave.promise)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      const coverInput = screen.getByLabelText("stories:list.actions.pickCover")
      fireEvent.change(coverInput, { target: { files: [pngFile("timer-item.png")] } })
      const clearCover = await screen.findByRole("button", {
        name: "stories:list.actions.clearCover",
      })
      const changePhoto = screen.getByRole("button", { name: "common:buttons.changePhoto" })
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      const updateTimer = screen.getByRole("button", { name: "stories:list.actions.updateTimer" })
      const unpublish = screen.getByRole("button", { name: "stories:list.actions.unpublish" })
      const deleteBtn = screen.getByRole("button", { name: "common:buttons.delete" })
      await waitFor(() => expect(updateCover).toBeEnabled())

      act(() => {
        updateTimer.click()
        updateTimer.click()
      })
      expect(mocks.updateStory).toHaveBeenCalledTimes(1)
      for (const control of [
        updateTimer,
        unpublish,
        deleteBtn,
        changePhoto,
        coverInput,
        clearCover,
        updateCover,
      ]) {
        expect(control).toBeDisabled()
      }

      await act(async () => {
        pendingSave.resolve()
        await pendingSave.promise
      })
      await waitFor(() => expect(updateTimer).toBeEnabled())
      expect(unpublish).toBeEnabled()
      expect(deleteBtn).toBeEnabled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores duplicate synchronous clicks on unpublish and disables sibling item actions", async () => {
    const pendingSave = deferred<void>()
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:double-click-unpublish")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.updateStory.mockReturnValueOnce(pendingSave.promise)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      const coverInput = screen.getByLabelText("stories:list.actions.pickCover")
      fireEvent.change(coverInput, { target: { files: [pngFile("unpublish-item.png")] } })
      const clearCover = await screen.findByRole("button", {
        name: "stories:list.actions.clearCover",
      })
      const changePhoto = screen.getByRole("button", { name: "common:buttons.changePhoto" })
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      const updateTimer = screen.getByRole("button", { name: "stories:list.actions.updateTimer" })
      const unpublish = screen.getByRole("button", { name: "stories:list.actions.unpublish" })
      const deleteBtn = screen.getByRole("button", { name: "common:buttons.delete" })
      await waitFor(() => expect(updateCover).toBeEnabled())

      act(() => {
        unpublish.click()
        unpublish.click()
      })
      expect(mocks.updateStory).toHaveBeenCalledTimes(1)
      for (const control of [
        unpublish,
        updateTimer,
        deleteBtn,
        changePhoto,
        coverInput,
        clearCover,
        updateCover,
      ]) {
        expect(control).toBeDisabled()
      }

      await act(async () => {
        pendingSave.resolve()
        await pendingSave.promise
      })
      await waitFor(() => expect(updateTimer).toBeEnabled())
      expect(deleteBtn).toBeEnabled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores duplicate synchronous clicks on delete confirmation and disables sibling item actions", async () => {
    const pendingDelete = deferred<void>()
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:double-click-delete")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.deleteStory.mockReturnValueOnce(pendingDelete.promise)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      const coverInput = screen.getByLabelText("stories:list.actions.pickCover")
      fireEvent.change(coverInput, { target: { files: [pngFile("delete-item.png")] } })
      const clearCover = await screen.findByRole("button", {
        name: "stories:list.actions.clearCover",
      })
      const changePhoto = screen.getByRole("button", { name: "common:buttons.changePhoto" })
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      const updateTimer = screen.getByRole("button", { name: "stories:list.actions.updateTimer" })
      const unpublish = screen.getByRole("button", { name: "stories:list.actions.unpublish" })
      const deleteBtn = screen.getByRole("button", { name: "common:buttons.delete" })
      await waitFor(() => expect(updateCover).toBeEnabled())

      fireEvent.click(deleteBtn)
      const dialog = screen.getByRole("alertdialog")
      const cancelBtn = within(dialog).getByRole("button", { name: "common:buttons.cancel" })
      const confirmBtn = within(dialog).getByRole("button", { name: "common:buttons.delete" })

      act(() => {
        confirmBtn.click()
        confirmBtn.click()
      })
      expect(mocks.deleteStory).toHaveBeenCalledTimes(1)
      for (const control of [
        confirmBtn,
        cancelBtn,
        deleteBtn,
        updateTimer,
        unpublish,
        changePhoto,
        coverInput,
        clearCover,
        updateCover,
      ]) {
        expect(control).toBeDisabled()
      }

      await act(async () => {
        pendingDelete.resolve()
        await pendingDelete.promise
      })
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("waits for a pending replacement cover check before updating a story cover", async () => {
    const second = createDeferredPngFile("second.png")
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:replacement-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockResolvedValueOnce({ url: "https://cdn.example/second.png" })
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      const itemInput = screen.getByLabelText("stories:list.actions.pickCover")
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })

      fireEvent.change(itemInput, { target: { files: [pngFile("first.png")] } })
      await screen.findByAltText("stories:list.coverAlt")
      await waitFor(() => expect(updateCover).toBeEnabled())

      fireEvent.change(itemInput, { target: { files: [second.file] } })
      fireEvent.click(updateCover)
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()

      await act(async () => {
        second.header.resolve(PNG_BYTES.slice().buffer)
        await second.header.promise
      })

      await waitFor(() => {
        expect(mocks.uploadStoryCover).toHaveBeenCalledExactlyOnceWith(second.file)
        expect(mocks.updateStory).toHaveBeenCalledExactlyOnceWith(story.id, {
          cover_url: "https://cdn.example/second.png",
        })
      })
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("stops updating a story cover when a pending replacement cover check rejects the file", async () => {
    const heicBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    ])
    const fake = createDeferredPngFile("fake.png", heicBytes)
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:first-valid-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText(story.title)
      const itemInput = screen.getByLabelText("stories:list.actions.pickCover")
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })

      fireEvent.change(itemInput, { target: { files: [pngFile("first.png")] } })
      await screen.findByAltText("stories:list.coverAlt")
      await waitFor(() => expect(updateCover).toBeEnabled())

      fireEvent.change(itemInput, { target: { files: [fake.file] } })
      fireEvent.click(updateCover)

      await act(async () => {
        fake.header.resolve(heicBytes.slice().buffer)
        await fake.header.promise
      })

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "news:form.validation.imageFormats"
      )
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.updateStory).not.toHaveBeenCalled()
      expect(updateCover).toBeEnabled()
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })
})

describe("dashboard stories cache invalidation", () => {
  const activeClients: QueryClient[] = []

  function renderWithQueryClient() {
    const client = new QueryClient()
    activeClients.push(client)
    client.setQueryData(["dashboard", "stories"], [story])
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const view = render(
      <QueryClientProvider client={client}>
        <StoriesAdmin />
      </QueryClientProvider>
    )
    return { ...view, client, invalidateSpy }
  }

  beforeEach(() => {
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.getStories.mockReset()
    mocks.createStory.mockReset()
    mocks.deleteStory.mockReset()
    mocks.updateStory.mockReset()
    mocks.uploadStoryCover.mockReset()
    mocks.generatedUploadStoryCover.mockReset()
    mocks.t = (key: string) => key
    mocks.getStories.mockResolvedValue({ data: [] })
    mocks.createStory.mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockResolvedValue(undefined)
    mocks.updateStory.mockResolvedValue(undefined)
  })

  afterEach(() => {
    for (const client of activeClients.splice(0)) {
      client.clear()
    }
  })

  it("invalidates dashboard stories after publishing a new story", async () => {
    const { client, invalidateSpy } = renderWithQueryClient()
    await screen.findByText("stories:list.empty")

    fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
      target: { value: "New story" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "New story text" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
      target: { value: "2026-08-02T10:00" },
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

    await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({
        queryKey: ["dashboard", "stories"],
      })
    )
    expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
  })

  it("invalidates dashboard stories after updating a story timer", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    const { client, invalidateSpy } = renderWithQueryClient()
    await screen.findByText(story.title)

    fireEvent.change(screen.getAllByLabelText("stories:form.publishedAt").at(-1)!, {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.change(screen.getAllByLabelText("stories:form.expiresAt").at(-1)!, {
      target: { value: "2026-08-02T12:00" },
    })
    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))

    await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({
        queryKey: ["dashboard", "stories"],
      })
    )
    expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
  })

  it("invalidates dashboard stories after updating a story cover", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dashboard-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockResolvedValueOnce({ url: "https://cdn.example/new.png" })

    const { client, invalidateSpy, unmount } = renderWithQueryClient()
    try {
      await screen.findByText(story.title)

      fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
        target: { files: [pngFile("cover.png")] },
      })
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      await waitFor(() => expect(updateCover).toBeEnabled())
      fireEvent.click(updateCover)

      await waitFor(() =>
        expect(mocks.updateStory).toHaveBeenCalledWith(story.id, {
          cover_url: "https://cdn.example/new.png",
        })
      )
      await waitFor(() =>
        expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({
          queryKey: ["dashboard", "stories"],
        })
      )
      expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("invalidates dashboard stories after unpublishing a story", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    const { client, invalidateSpy } = renderWithQueryClient()
    await screen.findByText(story.title)

    fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))

    await waitFor(() =>
      expect(mocks.updateStory).toHaveBeenCalledWith(story.id, { is_active: false })
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({
        queryKey: ["dashboard", "stories"],
      })
    )
    expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
  })

  it("invalidates dashboard stories after deleting a story", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    const { client, invalidateSpy } = renderWithQueryClient()
    await screen.findByText(story.title)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole("button", { name: "common:buttons.delete" }).at(-1)!)

    await waitFor(() => expect(mocks.deleteStory).toHaveBeenCalledWith(story.id))
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({
        queryKey: ["dashboard", "stories"],
      })
    )
    expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
  })

  it("does not invalidate dashboard stories when create or delete fails", async () => {
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.createStory.mockRejectedValueOnce(new Error("create failed"))
    mocks.deleteStory.mockRejectedValueOnce(new Error("delete failed"))
    const { client, invalidateSpy } = renderWithQueryClient()
    await screen.findByText(story.title)

    const createForm = screen
      .getByRole("heading", { name: "stories:form.title" })
      .closest("section")!
    const createFormQueries = within(createForm)

    fireEvent.change(createFormQueries.getByLabelText("stories:form.titleRu"), {
      target: { value: "New story" },
    })
    fireEvent.change(createFormQueries.getByLabelText("stories:form.shortTextRu"), {
      target: { value: "New story text" },
    })
    fireEvent.change(createFormQueries.getByLabelText("stories:form.publishedAt"), {
      target: { value: "2026-08-01T10:00" },
    })
    fireEvent.change(createFormQueries.getByLabelText("stories:form.expiresAt"), {
      target: { value: "2026-08-02T10:00" },
    })
    fireEvent.click(createFormQueries.getByRole("button", { name: "common:buttons.submit" }))
    expect(await screen.findByText("create failed")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole("button", { name: "common:buttons.delete" }).at(-1)!)
    expect(await screen.findByText("delete failed")).toBeInTheDocument()

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(false)
  })

  it("does not create a story or invalidate dashboard stories when the session rotates during cover upload", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    localStorage.removeItem(generationKey)
    acceptBrowserSessionGeneration()
    rotateBrowserSession()
    const pendingUpload = deferred<{ url: string }>()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rotated-upload")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    const { client, invalidateSpy, unmount } = renderWithQueryClient()
    try {
      await screen.findByText("stories:list.empty")

      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Rotated upload story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Rotated upload text" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pngFile("rotated-upload.png")] },
      })
      await screen.findByAltText("stories:form.previewAlt")
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

      await waitFor(() => expect(mocks.uploadStoryCover).toHaveBeenCalledOnce())
      await act(async () => {
        invalidateSessionEpoch()
        rotateBrowserSession()
        pendingUpload.resolve({ url: "https://cdn.example/rotated-upload.png" })
        await pendingUpload.promise
        await Promise.resolve()
      })

      expect(mocks.createStory).not.toHaveBeenCalled()
      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(false)
    } finally {
      unmount()
      localStorage.removeItem(generationKey)
      acceptBrowserSessionGeneration()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("still publishes the story when the page is left during the cover upload", async () => {
    const pendingUpload = deferred<{ url: string }>()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unmount-upload")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    const { client, invalidateSpy, unmount } = renderWithQueryClient()
    let unmounted = false
    try {
      await screen.findByText("stories:list.empty")

      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Unmount upload story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Unmount upload text" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pngFile("unmount-upload.png")] },
      })
      await screen.findByAltText("stories:form.previewAlt")
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

      await waitFor(() => expect(mocks.uploadStoryCover).toHaveBeenCalledOnce())
      const listLoads = mocks.getStories.mock.calls.length
      unmount()
      unmounted = true
      await act(async () => {
        pendingUpload.resolve({ url: "https://cdn.example/unmount-upload.png" })
        await pendingUpload.promise
      })

      await waitFor(() =>
        expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
      )
      expect(mocks.createStory).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          title: "Unmount upload story",
          cover_url: "https://cdn.example/unmount-upload.png",
        })
      )
      expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: ["dashboard", "stories"] })
      expect(mocks.getStories).toHaveBeenCalledTimes(listLoads)
    } finally {
      if (!unmounted) unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("does not update a story or invalidate dashboard stories when the session rotates during item cover upload", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    localStorage.removeItem(generationKey)
    acceptBrowserSessionGeneration()
    rotateBrowserSession()
    const pendingUpload = deferred<{ url: string }>()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rotated-item")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.getStories.mockResolvedValue({ data: [story] })
    mocks.uploadStoryCover.mockReturnValueOnce(pendingUpload.promise)
    const { client, invalidateSpy, unmount } = renderWithQueryClient()
    try {
      await screen.findByText(story.title)

      fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
        target: { files: [pngFile("rotated-item.png")] },
      })
      const updateCover = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      await waitFor(() => expect(updateCover).toBeEnabled())
      fireEvent.click(updateCover)

      await waitFor(() => expect(mocks.uploadStoryCover).toHaveBeenCalledOnce())
      await act(async () => {
        invalidateSessionEpoch()
        rotateBrowserSession()
        pendingUpload.resolve({ url: "https://cdn.example/rotated-item.png" })
        await pendingUpload.promise
        await Promise.resolve()
      })

      expect(mocks.updateStory).not.toHaveBeenCalled()
      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(false)
    } finally {
      unmount()
      localStorage.removeItem(generationKey)
      acceptBrowserSessionGeneration()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("invalidates dashboard stories without refetching when unmounted during create", async () => {
    const pendingCreate = deferred<{ id: string }>()
    mocks.createStory.mockReturnValueOnce(pendingCreate.promise)
    const { client, invalidateSpy, unmount } = renderWithQueryClient()
    let unmounted = false
    try {
      await screen.findByText("stories:list.empty")
      expect(mocks.getStories).toHaveBeenCalledTimes(1)

      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Unmounted create story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Unmounted create text" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.publishedAt"), {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.expiresAt"), {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
      unmount()
      unmounted = true
      await act(async () => {
        pendingCreate.resolve({ id: "created-after-unmount" })
        await pendingCreate.promise
        await Promise.resolve()
      })

      await waitFor(() =>
        expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({
          queryKey: ["dashboard", "stories"],
        })
      )
      expect(client.getQueryState(["dashboard", "stories"])?.isInvalidated).toBe(true)
      expect(mocks.getStories).toHaveBeenCalledTimes(1)
    } finally {
      if (!unmounted) unmount()
    }
  })
})
