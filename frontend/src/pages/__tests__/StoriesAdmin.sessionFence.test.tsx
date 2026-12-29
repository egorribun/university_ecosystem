import type { ChangeEvent, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { deferred } from "@/tests/helpers/testHarness"
import StoriesAdmin from "../StoriesAdmin"

type AdminUser = { id: string; role: "admin" | "student" } | null

const mocks = vi.hoisted(() => ({
  user: { id: "admin-a", role: "admin" } as AdminUser,
  getStories: vi.fn(),
  createStory: vi.fn(),
  deleteStory: vi.fn(),
  updateStory: vi.fn(),
  uploadStoryCover: vi.fn(),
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

vi.mock("@/api/stories", () => ({
  StoryCoverUploadError: class StoryCoverUploadError extends Error {},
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

vi.mock("@/components/settings", async () => {
  const { Button } = await import("@/components/settings/ui/Form")
  const { StatusMessage } = await import("@/components/settings/ui/Feedback")
  return {
    Alert: ({ children }: { children: ReactNode }) => <div role="alert">{children}</div>,
    StatusMessage,
    Button,
    CircularProgress: () => <div aria-label="loading" />,
    Divider: () => <hr />,
    SectionCard: ({ children }: { children: ReactNode }) => <section>{children}</section>,
    TextField: ({
      label,
      multiline,
      fullWidth,
      value,
      onChange,
      type,
      rows,
    }: {
      label: string
      multiline?: boolean
      fullWidth?: boolean
      value?: string
      onChange?: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void
      type?: string
      rows?: number
    }) => (
      <label data-full-width={fullWidth ? "true" : undefined}>
        {label}
        {multiline ? (
          <textarea value={value} rows={rows} onChange={onChange} />
        ) : (
          <input type={type} value={value} onChange={onChange} />
        )}
      </label>
    ),
  }
})

vi.mock("@/components/ui/Badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))

vi.mock("@/components/ui/Card", () => ({
  Card: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    confirmText,
    onConfirm,
  }: {
    open: boolean
    confirmText: string
    onConfirm: () => void
  }) =>
    open ? (
      <div role="alertdialog">
        <button type="button" onClick={onConfirm}>
          {confirmText}
        </button>
      </div>
    ) : null,
}))

const ADMIN_A: AdminUser = { id: "admin-a", role: "admin" }
const ADMIN_B: AdminUser = { id: "admin-b", role: "admin" }

const storyA = {
  id: "story-a",
  title: "Admin A story",
  short_text: "Admin A summary",
  published_at: "2026-08-01T10:00:00.000Z",
  expires_at: "2026-08-02T10:00:00.000Z",
  is_active: true,
  created_at: "2026-07-31T10:00:00.000Z",
}

const storyB = {
  id: "story-b",
  title: "Admin B story",
  short_text: "Admin B summary",
  published_at: "2026-08-01T12:00:00.000Z",
  expires_at: "2026-08-02T12:00:00.000Z",
  is_active: true,
  created_at: "2026-07-31T12:00:00.000Z",
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function createPngFile(name: string) {
  return new File([PNG_BYTES], name, { type: "image/png" })
}

function renderStoriesAdmin() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = render(<StoriesAdmin />, { wrapper })
  return { ...view, queryClient, invalidateSpy }
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe("StoriesAdmin session and upload abort fences", () => {
  beforeEach(() => {
    acceptBrowserSessionGeneration()
    invalidateSessionEpoch()
    mocks.user = ADMIN_A
    mocks.t = (key: string) => key
    mocks.getStories.mockReset().mockResolvedValue({ data: [] })
    mocks.createStory.mockReset().mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockReset().mockResolvedValue(undefined)
    mocks.updateStory.mockReset().mockResolvedValue(undefined)
    mocks.uploadStoryCover.mockReset()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cover-preview")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("aborts cover upload and does not create a story when the session switches to another admin", async () => {
    const uploadGate = deferred<{ url: string }>()
    mocks.getStories.mockImplementation(async () => ({
      data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
    }))
    mocks.uploadStoryCover.mockReturnValue(uploadGate.promise)

    const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
    try {
      expect(await screen.findByText(storyA.title)).toBeInTheDocument()

      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Admin A draft" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Draft body" },
      })
      fireEvent.change(screen.getAllByLabelText("stories:form.publishedAt")[0]!, {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getAllByLabelText("stories:form.expiresAt")[0]!, {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [createPngFile("admin-a.png")] },
      })
      expect(await screen.findByAltText("stories:form.previewAlt")).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
      await waitFor(() => expect(mocks.uploadStoryCover).toHaveBeenCalledOnce())
      const uploadOptions = mocks.uploadStoryCover.mock.calls[0]?.[1] as
        { signal?: AbortSignal } | undefined

      act(() => {
        mocks.user = ADMIN_B
        invalidateSessionEpoch()
        rerender(<StoriesAdmin />)
      })
      expect(await screen.findByText(storyB.title)).toBeInTheDocument()

      await act(async () => {
        uploadGate.resolve({ url: "https://cdn.example/admin-a.png" })
      })
      await flushMicrotasks()

      expect(mocks.createStory).not.toHaveBeenCalled()
      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(screen.getByLabelText("stories:form.titleRu")).toHaveValue("")
      expect(screen.getByText(storyB.title)).toBeInTheDocument()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(uploadOptions?.signal).toBeInstanceOf(AbortSignal)
      expect(uploadOptions?.signal?.aborted).toBe(true)
    } finally {
      uploadGate.resolve({ url: "https://cdn.example/admin-a.png" })
      unmount()
      queryClient.clear()
    }
  })

  it("aborts cover update upload and does not update the story when the session switches to another admin", async () => {
    const uploadGate = deferred<{ url: string }>()
    mocks.getStories.mockImplementation(async () => ({
      data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
    }))
    mocks.uploadStoryCover.mockReturnValue(uploadGate.promise)

    const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
    try {
      expect(await screen.findByText(storyA.title)).toBeInTheDocument()

      fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
        target: { files: [createPngFile("replacement.png")] },
      })
      const updateButton = screen.getByRole("button", { name: "stories:list.actions.updateCover" })
      await waitFor(() => expect(updateButton).toBeEnabled())

      fireEvent.click(updateButton)
      await waitFor(() => expect(mocks.uploadStoryCover).toHaveBeenCalledOnce())
      const uploadOptions = mocks.uploadStoryCover.mock.calls[0]?.[1] as
        { signal?: AbortSignal } | undefined

      act(() => {
        mocks.user = ADMIN_B
        invalidateSessionEpoch()
        rerender(<StoriesAdmin />)
      })
      expect(await screen.findByText(storyB.title)).toBeInTheDocument()

      await act(async () => {
        uploadGate.resolve({ url: "https://cdn.example/stale-cover.png" })
      })
      await flushMicrotasks()

      expect(mocks.updateStory).not.toHaveBeenCalled()
      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(screen.getByText(storyB.title)).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(uploadOptions?.signal).toBeInstanceOf(AbortSignal)
      expect(uploadOptions?.signal?.aborted).toBe(true)
    } finally {
      uploadGate.resolve({ url: "https://cdn.example/stale-cover.png" })
      unmount()
      queryClient.clear()
    }
  })

  it("ignores stale createStory completion after session switch without refreshing or alerting the successor", async () => {
    const createGate = deferred<{ id: string }>()
    mocks.getStories.mockImplementation(async () => ({
      data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
    }))
    mocks.createStory.mockReturnValue(createGate.promise)

    const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
    try {
      expect(await screen.findByText(storyA.title)).toBeInTheDocument()

      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Admin A story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Pending create" },
      })
      fireEvent.change(screen.getAllByLabelText("stories:form.publishedAt")[0]!, {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getAllByLabelText("stories:form.expiresAt")[0]!, {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())

      act(() => {
        mocks.user = ADMIN_B
        invalidateSessionEpoch()
        rerender(<StoriesAdmin />)
      })
      expect(await screen.findByText(storyB.title)).toBeInTheDocument()

      await act(async () => {
        createGate.resolve({ id: "stale-created" })
      })
      await flushMicrotasks()

      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText(storyB.title)).toBeInTheDocument()
    } finally {
      createGate.resolve({ id: "stale-created" })
      unmount()
      queryClient.clear()
    }
  })

  it("ignores stale updateStory completion after session switch without invalidating the successor session", async () => {
    const updateGate = deferred<void>()
    mocks.getStories.mockImplementation(async () => ({
      data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
    }))
    mocks.updateStory.mockReturnValue(updateGate.promise)

    const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
    try {
      expect(await screen.findByText(storyA.title)).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
      await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())

      act(() => {
        mocks.user = ADMIN_B
        invalidateSessionEpoch()
        rerender(<StoriesAdmin />)
      })
      expect(await screen.findByText(storyB.title)).toBeInTheDocument()

      await act(async () => {
        updateGate.resolve(undefined)
      })
      await flushMicrotasks()

      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText(storyB.title)).toBeInTheDocument()
    } finally {
      updateGate.resolve(undefined)
      unmount()
      queryClient.clear()
    }
  })

  it.each(["resolve", "reject"] as const)(
    "ignores stale timer save %s after session switch",
    async (outcome) => {
      const updateGate = deferred<void>()
      mocks.getStories.mockImplementation(async () => ({
        data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
      }))
      mocks.updateStory.mockReturnValue(updateGate.promise)

      const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
      try {
        expect(await screen.findByText(storyA.title)).toBeInTheDocument()
        fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
        await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())

        act(() => {
          mocks.user = ADMIN_B
          invalidateSessionEpoch()
          rerender(<StoriesAdmin />)
        })
        expect(await screen.findByText(storyB.title)).toBeInTheDocument()

        await act(async () => {
          if (outcome === "resolve") updateGate.resolve(undefined)
          else updateGate.reject(new Error("stale timer failure"))
        })
        await flushMicrotasks()

        expect(invalidateSpy).not.toHaveBeenCalled()
        expect(screen.queryByRole("alert")).not.toBeInTheDocument()
        expect(screen.getByText(storyB.title)).toBeInTheDocument()
      } finally {
        updateGate.resolve(undefined)
        unmount()
        queryClient.clear()
      }
    }
  )

  it.each(["resolve", "reject"] as const)(
    "ignores stale cover update %s after upload completes and session switches",
    async (outcome) => {
      const updateGate = deferred<void>()
      mocks.getStories.mockImplementation(async () => ({
        data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
      }))
      mocks.uploadStoryCover.mockResolvedValue({ url: "https://cdn.example/cover.png" })
      mocks.updateStory.mockReturnValue(updateGate.promise)

      const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
      try {
        expect(await screen.findByText(storyA.title)).toBeInTheDocument()
        fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
          target: { files: [createPngFile("replacement.png")] },
        })
        const updateButton = screen.getByRole("button", {
          name: "stories:list.actions.updateCover",
        })
        await waitFor(() => expect(updateButton).toBeEnabled())
        fireEvent.click(updateButton)
        await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())

        act(() => {
          mocks.user = ADMIN_B
          invalidateSessionEpoch()
          rerender(<StoriesAdmin />)
        })
        expect(await screen.findByText(storyB.title)).toBeInTheDocument()

        await act(async () => {
          if (outcome === "resolve") updateGate.resolve(undefined)
          else updateGate.reject(new Error("stale cover failure"))
        })
        await flushMicrotasks()

        expect(invalidateSpy).not.toHaveBeenCalled()
        expect(screen.queryByRole("alert")).not.toBeInTheDocument()
        expect(screen.getByText(storyB.title)).toBeInTheDocument()
      } finally {
        updateGate.resolve(undefined)
        unmount()
        queryClient.clear()
      }
    }
  )

  it("ignores stale unpublish rejection after session switch", async () => {
    const updateGate = deferred<void>()
    mocks.getStories.mockImplementation(async () => ({
      data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
    }))
    mocks.updateStory.mockReturnValue(updateGate.promise)

    const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
    try {
      expect(await screen.findByText(storyA.title)).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
      await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())

      act(() => {
        mocks.user = ADMIN_B
        invalidateSessionEpoch()
        rerender(<StoriesAdmin />)
      })
      expect(await screen.findByText(storyB.title)).toBeInTheDocument()

      await act(async () => {
        updateGate.reject(new Error("stale unpublish failure"))
      })
      await flushMicrotasks()

      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText(storyB.title)).toBeInTheDocument()
    } finally {
      updateGate.resolve(undefined)
      unmount()
      queryClient.clear()
    }
  })

  it.each(["resolve", "reject"] as const)(
    "ignores stale delete %s after session switch",
    async (outcome) => {
      const deleteGate = deferred<void>()
      mocks.getStories.mockImplementation(async () => ({
        data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
      }))
      mocks.deleteStory.mockReturnValue(deleteGate.promise)

      const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
      try {
        expect(await screen.findByText(storyA.title)).toBeInTheDocument()
        fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
        const dialog = await screen.findByRole("alertdialog")
        fireEvent.click(dialog.querySelector("button")!)
        await waitFor(() => expect(mocks.deleteStory).toHaveBeenCalledOnce())

        act(() => {
          mocks.user = ADMIN_B
          invalidateSessionEpoch()
          rerender(<StoriesAdmin />)
        })
        expect(await screen.findByText(storyB.title)).toBeInTheDocument()

        await act(async () => {
          if (outcome === "resolve") deleteGate.resolve(undefined)
          else deleteGate.reject(new Error("stale delete failure"))
        })
        await flushMicrotasks()

        expect(invalidateSpy).not.toHaveBeenCalled()
        expect(screen.queryByRole("alert")).not.toBeInTheDocument()
        expect(screen.getByText(storyB.title)).toBeInTheDocument()
      } finally {
        deleteGate.resolve(undefined)
        unmount()
        queryClient.clear()
      }
    }
  )

  it("ignores stale createStory rejection after session switch", async () => {
    const createGate = deferred<{ id: string }>()
    mocks.getStories.mockImplementation(async () => ({
      data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
    }))
    mocks.createStory.mockReturnValue(createGate.promise)

    const { rerender, unmount, queryClient, invalidateSpy } = renderStoriesAdmin()
    try {
      expect(await screen.findByText(storyA.title)).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
        target: { value: "Admin A story" },
      })
      fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
        target: { value: "Pending create" },
      })
      fireEvent.change(screen.getAllByLabelText("stories:form.publishedAt")[0]!, {
        target: { value: "2026-08-01T10:00" },
      })
      fireEvent.change(screen.getAllByLabelText("stories:form.expiresAt")[0]!, {
        target: { value: "2026-08-02T10:00" },
      })
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())

      act(() => {
        mocks.user = ADMIN_B
        invalidateSessionEpoch()
        rerender(<StoriesAdmin />)
      })
      expect(await screen.findByText(storyB.title)).toBeInTheDocument()

      await act(async () => {
        createGate.reject(new Error("stale create failure"))
      })
      await flushMicrotasks()

      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText(storyB.title)).toBeInTheDocument()
    } finally {
      createGate.resolve({ id: "stale-created" })
      unmount()
      queryClient.clear()
    }
  })

  it.each(["save-time", "unpublish", "delete"] as const)(
    "aborts in-flight %s request when the story card unmounts on session switch",
    async (action) => {
      const gate = deferred<void>()
      mocks.getStories.mockImplementation(async () => ({
        data: mocks.user?.id === ADMIN_B.id ? [storyB] : [storyA],
      }))
      mocks.updateStory.mockReturnValue(gate.promise)
      mocks.deleteStory.mockReturnValue(gate.promise)

      const { rerender, unmount, queryClient } = renderStoriesAdmin()
      try {
        expect(await screen.findByText(storyA.title)).toBeInTheDocument()
        if (action === "save-time") {
          fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
          await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())
        } else if (action === "unpublish") {
          fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
          await waitFor(() => expect(mocks.updateStory).toHaveBeenCalledOnce())
        } else {
          fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
          const dialog = await screen.findByRole("alertdialog")
          fireEvent.click(dialog.querySelector("button")!)
          await waitFor(() => expect(mocks.deleteStory).toHaveBeenCalledOnce())
        }

        const options =
          action === "delete"
            ? (mocks.deleteStory.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined)
            : (mocks.updateStory.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined)

        act(() => {
          mocks.user = ADMIN_B
          invalidateSessionEpoch()
          rerender(<StoriesAdmin />)
        })
        expect(await screen.findByText(storyB.title)).toBeInTheDocument()

        expect(options?.signal).toBeInstanceOf(AbortSignal)
        expect(options?.signal?.aborted).toBe(true)
      } finally {
        gate.resolve(undefined)
        unmount()
        queryClient.clear()
      }
    }
  )

  it.each(["submit", "update-cover", "save-time", "unpublish", "delete"] as const)(
    "blocks %s dispatch when the session already changed before click",
    async (action) => {
      mocks.getStories.mockResolvedValue({ data: [storyA] })
      const { unmount, queryClient } = renderStoriesAdmin()
      try {
        expect(await screen.findByText(storyA.title)).toBeInTheDocument()

        if (action === "submit") {
          fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
            target: { value: "Admin A draft" },
          })
          fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
            target: { value: "Draft body" },
          })
          fireEvent.change(screen.getAllByLabelText("stories:form.publishedAt")[0]!, {
            target: { value: "2026-08-01T10:00" },
          })
          fireEvent.change(screen.getAllByLabelText("stories:form.expiresAt")[0]!, {
            target: { value: "2026-08-02T10:00" },
          })
        } else if (action === "update-cover") {
          fireEvent.change(screen.getByLabelText("stories:list.actions.pickCover"), {
            target: { files: [createPngFile("replacement.png")] },
          })
          await waitFor(() =>
            expect(
              screen.getByRole("button", { name: "stories:list.actions.updateCover" })
            ).toBeEnabled()
          )
        } else if (action === "delete") {
          fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))
          await screen.findByRole("alertdialog")
        }

        // Rotate the session epoch without rerendering the page yet (cross-tab race).
        invalidateSessionEpoch()

        if (action === "submit") {
          fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
        } else if (action === "update-cover") {
          fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateCover" }))
        } else if (action === "save-time") {
          fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.updateTimer" }))
        } else if (action === "unpublish") {
          fireEvent.click(screen.getByRole("button", { name: "stories:list.actions.unpublish" }))
        } else {
          const dialog = screen.getByRole("alertdialog")
          fireEvent.click(dialog.querySelector("button")!)
        }

        await flushMicrotasks()

        expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
        expect(mocks.createStory).not.toHaveBeenCalled()
        expect(mocks.updateStory).not.toHaveBeenCalled()
        expect(mocks.deleteStory).not.toHaveBeenCalled()
      } finally {
        unmount()
        queryClient.clear()
      }
    }
  )
})
