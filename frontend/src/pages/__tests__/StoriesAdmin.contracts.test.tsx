import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import StoriesAdmin from "../StoriesAdmin"

type StoriesModule = typeof import("@/api/stories")

const mocks = vi.hoisted(() => ({
  translate: (key: string) => key,
  user: { id: "admin-1", role: "admin" as "admin" | "student" },
  getStories: vi.fn(),
  createStory: vi.fn(),
  deleteStory: vi.fn(),
  updateStory: vi.fn(),
  uploadStoryCover: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.translate }),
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
      ...props
    }: {
      label: string
      multiline?: boolean
      fullWidth?: boolean
      [key: string]: unknown
    }) => (
      <label data-full-width={fullWidth ? "true" : undefined}>
        {label}
        {multiline ? <textarea {...props} /> : <input {...props} />}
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
  ConfirmDialog: () => null,
}))

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function createDeferredPngFile(name: string) {
  const header = deferred<ArrayBuffer>()
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  const slice = new Blob([PNG_BYTES.slice(0, 12)])
  vi.spyOn(slice, "arrayBuffer").mockReturnValue(header.promise)
  vi.spyOn(file, "slice").mockReturnValue(slice)
  return { file, header }
}

function renderStoriesAdmin() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <StoriesAdmin />
    </QueryClientProvider>
  )
}

function fillRequiredFields() {
  fireEvent.change(screen.getByLabelText("stories:form.titleRu"), {
    target: { value: "Contract story" },
  })
  fireEvent.change(screen.getByLabelText("stories:form.shortTextRu"), {
    target: { value: "Contract text" },
  })
}

describe("StoriesAdmin contracts", () => {
  beforeEach(() => {
    acceptBrowserSessionGeneration()
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.getStories.mockReset().mockResolvedValue({ data: [] })
    mocks.createStory.mockReset().mockResolvedValue({ id: "created-story" })
    mocks.deleteStory.mockReset().mockResolvedValue(undefined)
    mocks.updateStory.mockReset().mockResolvedValue(undefined)
    mocks.uploadStoryCover.mockReset().mockResolvedValue({ url: "https://cdn.example/cover.png" })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("shows the localized fallback instead of an AxiosError transport message when detail is missing", async () => {
    const error = new AxiosError(
      "Request failed with status code 500",
      "ERR_BAD_RESPONSE",
      undefined,
      undefined,
      {
        status: 500,
        statusText: "Internal Server Error",
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {},
      }
    )
    mocks.getStories.mockRejectedValueOnce(error)

    renderStoriesAdmin()

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("stories:errors.loadFailed")
    expect(alert).not.toHaveTextContent("Request failed with status code 500")
  })

  it("clears the file input value immediately when picking a valid cover file", async () => {
    const pending = createDeferredPngFile("valid.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:valid-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      const input = screen.getByLabelText("common:buttons.uploadPhoto") as HTMLInputElement
      Object.defineProperty(input, "value", {
        configurable: true,
        writable: true,
        value: "C:\\fakepath\\valid.png",
      })

      fireEvent.change(input, { target: { files: [pending.file] } })

      expect(input.value).toBe("")
      await act(async () => {
        pending.header.resolve(PNG_BYTES.slice().buffer)
        await pending.header.promise
      })
      expect(await screen.findByAltText("stories:form.previewAlt")).toHaveAttribute(
        "src",
        "blob:valid-cover"
      )
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("keeps awaiting the newer cover check after an older cover check settles first", async () => {
    const older = createDeferredPngFile("older.png")
    const newer = createDeferredPngFile("newer.png")
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:newer-cover")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fillRequiredFields()
      const input = screen.getByLabelText("common:buttons.uploadPhoto")

      fireEvent.change(input, { target: { files: [older.file] } })
      fireEvent.change(input, { target: { files: [newer.file] } })

      await act(async () => {
        older.header.resolve(PNG_BYTES.slice().buffer)
        await older.header.promise
        await Promise.resolve()
      })

      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory).not.toHaveBeenCalled()

      await act(async () => {
        newer.header.resolve(PNG_BYTES.slice().buffer)
        await newer.header.promise
      })

      await waitFor(() => {
        expect(mocks.uploadStoryCover).toHaveBeenCalledExactlyOnceWith(newer.file, {
          signal: expect.any(AbortSignal),
        })
        expect(mocks.createStory).toHaveBeenCalledOnce()
      })
    } finally {
      unmount()
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("submits without a cover immediately after Reset cancels a pending cover check", async () => {
    const pending = createDeferredPngFile("cancelled.png")
    const { unmount } = renderStoriesAdmin()
    try {
      await screen.findByText("stories:list.empty")
      fillRequiredFields()
      fireEvent.change(screen.getByLabelText("common:buttons.uploadPhoto"), {
        target: { files: [pending.file] },
      })

      fireEvent.click(screen.getByRole("button", { name: "common:buttons.reset" }))
      fillRequiredFields()
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.submit" }))

      await waitFor(() => expect(mocks.createStory).toHaveBeenCalledOnce())
      expect(mocks.uploadStoryCover).not.toHaveBeenCalled()
      expect(mocks.createStory.mock.calls[0]?.[0]).not.toHaveProperty("cover_url")
    } finally {
      pending.header.resolve(PNG_BYTES.slice().buffer)
      unmount()
    }
  })

  it("clears the create form draft when the same administrator starts a new session epoch", async () => {
    renderStoriesAdmin()
    await screen.findByText("stories:list.empty")
    const titleInput = screen.getByLabelText("stories:form.titleRu")
    fireEvent.change(titleInput, { target: { value: "Previous session draft" } })
    expect(titleInput).toHaveValue("Previous session draft")

    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })

    await waitFor(() => expect(mocks.getStories).toHaveBeenCalledTimes(2))
    await screen.findByText("stories:list.empty")
    expect(screen.getByLabelText("stories:form.titleRu")).toHaveValue("")
  })
})
