import { expectImagePickerKeyboard } from "@/tests/helpers/imagePickerKeyboard"
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { http, HttpResponse } from "msw"

const apiMocks = vi.hoisted(() => ({
  uploadNewsImage: vi.fn(),
}))

const telemetryMocks = vi.hoisted(() => ({
  run: vi.fn(<T,>(operation: () => T): T => operation()),
  capture: vi.fn(),
}))

telemetryMocks.capture.mockImplementation(() => ({ run: telemetryMocks.run }))

vi.mock("@/api/news", async () => {
  const actual = await vi.importActual<typeof import("@/api/news")>("@/api/news")
  return {
    ...actual,
    uploadNewsImage: apiMocks.uploadNewsImage,
  }
})

vi.mock("@/utils/telemetryContext", () => ({
  captureActiveTelemetryContext: telemetryMocks.capture,
}))

import i18n from "@/i18n/config"
import { server } from "@/tests/mocks/server"
import { NewsFormDialog } from "../NewsFormDialog"
import { LanguageProvider } from "@/contexts/LanguageContext"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const emptyJpeg = () => new File([], "empty.jpg", { type: "image/jpeg" })
const fakeHeicAsJpeg = () =>
  new File(
    [new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])],
    "photo.jpg",
    { type: "image/jpeg" }
  )

// We must wrap the component in a QueryClientProvider because NewsFormDialog uses useQueryClient
const renderWithProviders = (ui: React.ReactElement) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })

  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>{ui}</LanguageProvider>
      </QueryClientProvider>
    ),
    queryClient,
  }
}

describe("NewsFormDialog", () => {
  const defaultProps = {
    open: true,
    onClose: vi.fn(),
  }

  beforeEach(() => {
    window.__UE_SELECTED_LANG__ = "en"
    localStorage.setItem("ue:language", "en")
    vi.clearAllMocks()
    telemetryMocks.capture.mockImplementation(() => ({ run: telemetryMocks.run }))
    server.resetHandlers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("opens the image picker by keyboard and pointer without publishing", async () => {
    const onClose = vi.fn()
    renderWithProviders(<NewsFormDialog open onClose={onClose} />)

    fireEvent.change(screen.getByLabelText(/^Title(?! \()/i), {
      target: { value: "Keyboard image" },
    })
    fireEvent.change(screen.getByLabelText(/^News text(?! \()/i), {
      target: { value: "A complete valid news draft." },
    })
    await waitFor(() => expect(screen.getByRole("button", { name: /Publish/i })).toBeEnabled())

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    await expectImagePickerKeyboard(
      screen.getByRole("button", { name: /Upload photo/i }),
      input,
      screen.getByLabelText(/News text \(English\)/i),
      screen.getByRole("button", { name: /Cancel/i })
    )

    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(telemetryMocks.capture).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("renders correctly when open", () => {
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    expect(screen.getByRole("dialog", { name: "Add news" })).toBeInTheDocument()
    expect(screen.getByLabelText(/^Title(?! \()/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/^News text(?! \()/i)).toBeInTheDocument()
  })

  it("submits the form successfully without image_url when imageless and calls onClose", async () => {
    const user = userEvent.setup()
    const createPayloads: Array<Record<string, unknown>> = []

    server.use(
      http.post("*/news", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown> & {
          title: string
          content: string
        }
        createPayloads.push(body)
        return HttpResponse.json({
          id: "123e4567-e89b-12d3-a456-426614174000",
          title: body.title,
          content: body.content,
          created_at: new Date().toISOString(),
          image_url_optimized: null,
          likes_count: 0,
          comments_count: 0,
          is_liked: false,
        })
      })
    )

    const { queryClient } = renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")

    const titleInput = screen.getByLabelText(/^Title(?! \()/i)
    const contentInput = screen.getByLabelText(/^News text(?! \()/i)

    await user.type(titleInput, "My Breaking News")
    await user.type(contentInput, "This is the content of the news.")

    const submitBtn = screen.getByRole("button", { name: /Publish/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(defaultProps.onClose).toHaveBeenCalledTimes(1)
    })
    expect(createPayloads).toHaveLength(1)
    expect(createPayloads[0]).not.toHaveProperty("image_url")
    expect(invalidateQueries).toHaveBeenCalledTimes(1)
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["news", "list"] })
    expect(telemetryMocks.run).toHaveBeenCalledTimes(2)
  })

  it("displays server error upon submission failure", async () => {
    const user = userEvent.setup()

    server.use(
      http.post("*/news", () => {
        return HttpResponse.json({ detail: "Title must be unique" }, { status: 400 })
      })
    )

    renderWithProviders(<NewsFormDialog {...defaultProps} />)

    const titleInput = screen.getByLabelText(/^Title(?! \()/i)
    const contentInput = screen.getByLabelText(/^News text(?! \()/i)

    await user.type(titleInput, "Duplicate News")
    await user.type(contentInput, "This is the content of the duplicate news.")

    const submitBtn = screen.getByRole("button", { name: /Publish/i })
    await user.click(submitBtn)

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Title must be unique")

    // Ensure dialog remains open
    expect(defaultProps.onClose).not.toHaveBeenCalled()
  })

  it("previews an image and submits optional English fields with the uploaded URL", async () => {
    const user = userEvent.setup()
    const createPayloads: Array<Record<string, unknown>> = []
    const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:news-preview")

    server.use(
      http.post("*/news", async ({ request }) => {
        createPayloads.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json({
          id: "123e4567-e89b-12d3-a456-426614174000",
          title: "My Breaking News",
          content: "This is the content of the news.",
          title_en: "Breaking News",
          content_en: "English content",
          created_at: new Date().toISOString(),
          image_url_optimized: "https://cdn.example.com/news-cover.png",
          likes_count: 0,
          comments_count: 0,
          is_liked: false,
        })
      })
    )
    apiMocks.uploadNewsImage.mockResolvedValueOnce("https://cdn.example.com/news-cover.png")

    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const image = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    await user.upload(imageInput, image)

    await waitFor(() => expect(objectUrl).toHaveBeenCalledWith(image))
    expect(screen.getByText(/Change photo/i)).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole("img", { name: /new cover/i })).toHaveAttribute(
        "src",
        "blob:news-preview"
      )
    )

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "My Breaking News")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "This is the content of the news.")
    await user.type(screen.getByLabelText(/Title \(English\)/i), "Breaking News")
    await user.type(screen.getByLabelText(/News text \(English\)/i), "English content")
    const submitBtn = screen.getByRole("button", { name: /Publish/i })
    await waitFor(() => expect(submitBtn).toBeEnabled())
    await user.click(submitBtn)

    await waitFor(() => expect(defaultProps.onClose).toHaveBeenCalledTimes(1))
    expect(apiMocks.uploadNewsImage).toHaveBeenCalledWith(image, expect.any(AbortSignal))
    expect(createPayloads).toHaveLength(1)
    expect(createPayloads[0]).toMatchObject({
      title: "My Breaking News",
      content: "This is the content of the news.",
      image_url: "https://cdn.example.com/news-cover.png",
      title_en: "Breaking News",
      content_en: "English content",
    })
  })

  it("shows image validation errors and resets fields after reopening", async () => {
    // The picker only offers the accepted formats, but "All files" gets past it.
    const user = userEvent.setup({ applyAccept: false })
    const { rerender } = renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(imageInput, new File(["gif"], "cover.gif", { type: "image/gif" }))

    expect(
      await screen.findByText(/Only \.jpg, \.jpeg, \.png and \.webp formats are supported/i)
    ).toBeInTheDocument()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Temporary title")
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <NewsFormDialog {...defaultProps} open={false} />
      </QueryClientProvider>
    )
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <NewsFormDialog {...defaultProps} open={true} />
      </QueryClientProvider>
    )
    expect(screen.getByLabelText(/^Title(?! \()/i)).toHaveValue("")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each([
    ["an empty file", emptyJpeg, "The selected file is empty."],
    [
      "a HEIC file renamed to .jpg",
      fakeHeicAsJpeg,
      /Only \.jpg, \.jpeg, \.png and \.webp formats are supported/i,
    ],
  ])("shows an image validation alert for %s", async (_name, createFile, message) => {
    const user = userEvent.setup({ applyAccept: false })
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement

    await user.upload(imageInput, createFile())

    expect(await screen.findByRole("alert")).toHaveTextContent(message)
  })

  it("does not create a preview URL or render a cover image for an invalid file", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:invalid")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const user = userEvent.setup({ applyAccept: false })
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement

    await user.upload(imageInput, new File(["gif"], "cover.gif", { type: "image/gif" }))

    expect(
      await screen.findByText(/Only \.jpg, \.jpeg, \.png and \.webp formats are supported/i)
    ).toBeInTheDocument()
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(screen.queryByRole("img", { name: /new cover/i })).not.toBeInTheDocument()
  })

  it("revokes a valid preview URL and hides the cover preview when an invalid file is chosen", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:valid")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const user = userEvent.setup({ applyAccept: false })
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement

    await user.upload(imageInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await waitFor(() =>
      expect(screen.getByRole("img", { name: /new cover/i })).toHaveAttribute("src", "blob:valid")
    )

    await user.upload(imageInput, new File(["gif"], "cover.gif", { type: "image/gif" }))
    expect(
      await screen.findByText(/Only \.jpg, \.jpeg, \.png and \.webp formats are supported/i)
    ).toBeInTheDocument()
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:valid"))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("img", { name: /new cover/i })).not.toBeInTheDocument()
  })

  it("does not create a preview URL when unmounted before image validation settles", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:late")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
    vi.spyOn(image, "slice").mockReturnValue({
      arrayBuffer: () => pendingBuffer,
    } as Blob)

    const { unmount } = renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(imageInput, { target: { files: [image] } })
    unmount()

    await act(async () => {
      resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pendingBuffer
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    })

    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it("does not create a preview URL when closed before image validation settles", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:closed-late")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
    vi.spyOn(image, "slice").mockReturnValue({
      arrayBuffer: () => pendingBuffer,
    } as Blob)

    const { rerender, queryClient } = renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(imageInput, { target: { files: [image] } })
    rerender(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <NewsFormDialog {...defaultProps} open={false} />
        </LanguageProvider>
      </QueryClientProvider>
    )

    await act(async () => {
      resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pendingBuffer
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    })

    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it("keeps the previous preview URL alive until a replacement image passes validation", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const firstFile = new File([PNG_BYTES], "first.png", { type: "image/png" })
    const secondFile = new File([PNG_BYTES], "second.png", { type: "image/png" })
    vi.spyOn(secondFile, "slice").mockReturnValue({
      arrayBuffer: () => pendingBuffer,
    } as Blob)

    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const imageInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(imageInput, { target: { files: [firstFile] } })

    await waitFor(() =>
      expect(screen.getByRole("img", { name: /new cover/i })).toHaveAttribute("src", "blob:first")
    )

    createObjectURL.mockReturnValue("blob:second")
    fireEvent.change(imageInput, { target: { files: [secondFile] } })

    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
    expect(revokeObjectURL).not.toHaveBeenCalledWith("blob:first")
    expect(screen.getByRole("img", { name: /new cover/i })).toHaveAttribute("src", "blob:first")

    resolveBuffer(PNG_BYTES.buffer.slice(0))

    await waitFor(() =>
      expect(screen.getByRole("img", { name: /new cover/i })).toHaveAttribute("src", "blob:second")
    )
    // The effect that releases the old URL runs after the new picture is shown.
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:first"))
  })

  it("asks the browser to focus the cover input when the cover is the only invalid field on submit", async () => {
    // The picker only offers the accepted formats, but "All files" gets past it.
    const user = userEvent.setup({ applyAccept: false })
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Campus news")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Body text")
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(imageInput, new File(["gif"], "cover.gif", { type: "image/gif" }))
    await screen.findByText(/Only \.jpg, \.jpeg, \.png and \.webp formats are supported/i)

    const focus = vi.spyOn(imageInput, "focus")
    fireEvent.submit(document.getElementById("news-form") as HTMLFormElement)

    // The picker is visually hidden, so the browser may decline; the form still asks.
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1))
    expect(defaultProps.onClose).not.toHaveBeenCalled()
  })

  it("outlines each invalid text field and the photo button in the error tone, and only while invalid", async () => {
    // The picker only offers the accepted formats, but "All files" gets past it.
    const user = userEvent.setup({ applyAccept: false })
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    const fields = {
      title: document.querySelector<HTMLInputElement>("#news-title")!,
      content: document.querySelector<HTMLTextAreaElement>("#news-content")!,
      titleEn: document.querySelector<HTMLInputElement>("#news-title-en")!,
      contentEn: document.querySelector<HTMLTextAreaElement>("#news-content-en")!,
    }
    const photoButton = screen.getByRole("button", { name: /Upload photo/i })

    for (const field of Object.values(fields)) {
      expect(field).not.toHaveClass("border-error-text/50")
    }
    expect(photoButton).not.toHaveClass("border-error-text/50")
    expect(photoButton).not.toHaveClass("text-error-text")

    // The required fields are outlined once the empty form is submitted.
    fireEvent.submit(document.querySelector("form")!)
    expect(await screen.findByText("Title is required")).toBeInTheDocument()
    expect(fields.title).toHaveClass("border-error-text/50")
    expect(fields.content).toHaveClass("border-error-text/50")
    expect(fields.titleEn).not.toHaveClass("border-error-text/50")
    expect(fields.contentEn).not.toHaveClass("border-error-text/50")

    // The optional English fields are outlined only when they exceed their limits.
    fireEvent.change(fields.titleEn, { target: { value: "x".repeat(513) } })
    fireEvent.change(fields.contentEn, { target: { value: "x".repeat(50_001) } })
    expect(await screen.findByText("Title (EN) must be at most 512 characters")).toBeInTheDocument()
    expect(fields.titleEn).toHaveClass("border-error-text/50")
    expect(fields.contentEn).toHaveClass("border-error-text/50")

    // A rejected photo outlines the upload button and turns its label to the error tone.
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(imageInput, new File(["gif"], "cover.gif", { type: "image/gif" }))
    expect(
      await screen.findByText(/Only \.jpg, \.jpeg, \.png and \.webp formats are supported/i)
    ).toBeInTheDocument()
    expect(photoButton).toHaveClass("border-error-text/50", "text-error-text")

    // Fixing the text fields removes their outline again.
    fireEvent.change(fields.titleEn, { target: { value: "Short" } })
    fireEvent.change(fields.contentEn, { target: { value: "Short" } })
    fireEvent.change(fields.title, { target: { value: "A title" } })
    fireEvent.change(fields.content, { target: { value: "Some content" } })
    await waitFor(() => expect(fields.title).not.toHaveClass("border-error-text/50"))
    expect(fields.content).not.toHaveClass("border-error-text/50")
    expect(fields.titleEn).not.toHaveClass("border-error-text/50")
    expect(fields.contentEn).not.toHaveClass("border-error-text/50")
  })

  it("handles message-shaped and network submission errors without closing", async () => {
    const user = userEvent.setup()
    server.use(
      http.post("*/news", () =>
        HttpResponse.json({ message: "Publishing is temporarily disabled" }, { status: 503 })
      )
    )
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Unavailable")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Please retry later")
    await user.click(screen.getByRole("button", { name: /Publish/i }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Publishing is temporarily disabled")
    expect(defaultProps.onClose).not.toHaveBeenCalled()

    server.use(http.post("*/news", () => HttpResponse.error()))
    await user.click(screen.getByRole("button", { name: /Publish/i }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/network error|network error/i)
  })

  it("uses the translated generic fallback for a 422 response with Pydantic validation details", async () => {
    const detail = [
      {
        type: "string_too_short",
        loc: ["body", "title"],
        msg: "String should have at least 1 character",
      },
    ]
    window.__UE_SELECTED_LANG__ = "ru"
    localStorage.setItem("ue:language", "ru")
    server.use(http.post("*/news", () => HttpResponse.json({ detail }, { status: 422 })))

    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    fireEvent.change(document.querySelector<HTMLInputElement>("#news-title")!, {
      target: { value: "Новость" },
    })
    fireEvent.change(document.querySelector<HTMLTextAreaElement>("#news-content")!, {
      target: { value: "Текст новости" },
    })
    fireEvent.submit(document.querySelector("form")!)

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Ошибка сохранения")
    expect(defaultProps.onClose).not.toHaveBeenCalled()
  })

  it("allows cancelling", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithProviders(<NewsFormDialog open={true} onClose={onClose} />)
    await user.click(screen.getByRole("button", { name: /Cancel/i }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("ignores a second submit while the resolver waits for the image header check", async () => {
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
    vi.spyOn(image, "slice").mockReturnValue({
      arrayBuffer: () => pendingBuffer,
    } as Blob)

    let createCalls = 0
    server.use(
      http.post("*/news", async ({ request }) => {
        createCalls += 1
        const body = (await request.json()) as { title: string; content: string }
        return HttpResponse.json({
          id: "123e4567-e89b-12d3-a456-426614174000",
          title: body.title,
          content: body.content,
          created_at: new Date().toISOString(),
          image_url_optimized: "https://cdn.example.com/slow.png",
          likes_count: 0,
          comments_count: 0,
          is_liked: false,
        })
      })
    )
    apiMocks.uploadNewsImage.mockResolvedValueOnce("https://cdn.example.com/slow.png")

    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    fireEvent.change(screen.getByLabelText(/^Title(?! \()/i), {
      target: { value: "Deferred header" },
    })
    fireEvent.change(screen.getByLabelText(/^News text(?! \()/i), {
      target: { value: "Waiting for magic bytes." },
    })
    const imageInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(imageInput, { target: { files: [image] } })

    const form = document.getElementById("news-form") as HTMLFormElement
    const firstSubmit = createEvent.submit(form)
    const secondSubmit = createEvent.submit(form)
    fireEvent(form, firstSubmit)
    fireEvent(form, secondSubmit)

    expect(firstSubmit.defaultPrevented).toBe(true)
    expect(secondSubmit.defaultPrevented).toBe(true)
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()

    resolveBuffer(PNG_BYTES.buffer.slice(0))

    await waitFor(() => expect(defaultProps.onClose).toHaveBeenCalledTimes(1))
    expect(apiMocks.uploadNewsImage).toHaveBeenCalledTimes(1)
    expect(createCalls).toBe(1)
  })

  it("renders required and optional English validation messages", async () => {
    renderWithProviders(<NewsFormDialog {...defaultProps} />)
    fireEvent.submit(document.querySelector("form")!)

    expect(await screen.findByText("Title is required")).toBeInTheDocument()
    expect(screen.getByText("Content is required")).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/Title \(English\)/i), {
      target: { value: "x".repeat(513) },
    })
    fireEvent.change(screen.getByLabelText(/News text \(English\)/i), {
      target: { value: "x".repeat(50_001) },
    })
    expect(await screen.findByText("Title (EN) must be at most 512 characters")).toBeInTheDocument()
    expect(screen.getByText("Content (EN) must be at most 50,000 characters")).toBeInTheDocument()
  })
})

describe("NewsFormDialog validation locale regression", () => {
  it("renders required field validation in the active Russian language provider", async () => {
    window.__UE_SELECTED_LANG__ = "ru"
    localStorage.setItem("ue:language", "ru")
    renderWithProviders(<NewsFormDialog open onClose={() => undefined} />)
    fireEvent.submit(document.querySelector("form")!)
    const title = document.querySelector<HTMLInputElement>("#news-title")!
    const content = document.querySelector<HTMLTextAreaElement>("#news-content")!
    await waitFor(() => expect(title.parentElement?.querySelector("p")).toBeInTheDocument())
    expect(title).toHaveAttribute("aria-invalid", "true")
    expect(title).toHaveAttribute("aria-describedby", "news-title-error")
    expect(content).toHaveAttribute("aria-invalid", "true")
    expect(content).toHaveAttribute("aria-describedby", "news-content-error")
    expect(title.parentElement?.querySelector("p")).toHaveAttribute("role", "alert")
    expect(title.parentElement?.querySelector("p")?.textContent).toBe("Введите заголовок новости")
    expect(content.parentElement?.querySelector("p")?.textContent).toBe("Введите текст новости")
  })

  it("says so in the reader's language, not the server's", async () => {
    server.use(
      http.post("*/news", () =>
        HttpResponse.json(
          { detail: "server wording", code: "text_processing_failed" },
          { status: 400 }
        )
      )
    )
    await i18n.loadNamespaces("news")
    renderWithProviders(<NewsFormDialog open onClose={vi.fn()} />)
    const publish = { name: i18n.t("news:actions.publish") }

    fireEvent.change(document.querySelector("#news-title")!, { target: { value: "A title" } })
    fireEvent.change(document.querySelector("#news-content")!, {
      target: { value: "A complete valid news draft." },
    })
    await waitFor(() => expect(screen.getByRole("button", publish)).toBeEnabled())
    fireEvent.click(screen.getByRole("button", publish))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      i18n.t("news:notifications.textProcessingFailed")
    )
  })
})
