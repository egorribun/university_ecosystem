import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  CHAT_ATTACHMENT_MAX_FILE_BYTES,
  CHAT_ATTACHMENT_MAX_FILES,
  CHAT_ATTACHMENT_MAX_TOTAL_BYTES,
} from "@/api/schemas/chatAttachmentLimits"
import { MessageInput, screenAttachments } from "@/components/messenger/MessageInput"

const pointer = vi.hoisted(() => ({ coarse: false }))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}|${JSON.stringify(options)}` : key,
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => pointer.coarse && query === "(pointer: coarse)",
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt }: { alt?: string }) => <img alt={alt} />,
}))

let urlCounter = 0

beforeEach(() => {
  urlCounter = 0
  pointer.coarse = false
  Object.defineProperty(URL, "createObjectURL", {
    value: () => `blob:attachments-${++urlCounter}`,
    writable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", { value: () => undefined, writable: true })
})

afterEach(() => {
  vi.useRealTimers()
})

const fileOfSize = (name: string, size: number): File => {
  const file = new File(["x"], name, { type: "application/octet-stream" })
  Object.defineProperty(file, "size", { value: size })
  return file
}

const pick = async (container: HTMLElement, ...files: File[]) => {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement
  await act(async () => {
    fireEvent.change(input, { target: { files } })
  })
}

const deferredImage = (name: string) => {
  let resolveText: (value: string) => void = () => undefined
  const textPromise = new Promise<string>((resolve) => {
    resolveText = resolve
  })
  const file = new File(["png"], name, { type: "image/png" })
  Object.defineProperty(file, "slice", {
    value: () => ({ text: () => textPromise }),
  })
  return { file, resolve: () => resolveText("png-header") }
}

describe("screenAttachments", () => {
  it.each(["notes.txt", "scan.PDF", "photo.JPG", "clip.mov", "clip.mp4", "a.b.png"])(
    "takes %s",
    (name) => {
      const file = fileOfSize(name, 10)

      expect(screenAttachments([], [file])).toEqual({ accepted: [file], refused: false })
    }
  )

  it.each(["letter.docx", "letter.doc", "archive", "script.exe", ".hidden"])(
    "refuses %s by its type",
    (name) => {
      expect(screenAttachments([], [fileOfSize(name, 10)])).toEqual({
        accepted: [],
        refused: true,
      })
    }
  )

  it("refuses a file over the per-file limit but takes one at the limit", () => {
    const atLimit = fileOfSize("limit.pdf", CHAT_ATTACHMENT_MAX_FILE_BYTES)
    const over = fileOfSize("over.pdf", CHAT_ATTACHMENT_MAX_FILE_BYTES + 1)

    expect(screenAttachments([], [atLimit, over])).toEqual({ accepted: [atLimit], refused: true })
  })

  it("refuses files beyond the count, counting those already chosen", () => {
    const chosen = Array.from({ length: CHAT_ATTACHMENT_MAX_FILES - 1 }, (_, i) =>
      fileOfSize(`chosen-${i}.txt`, 1)
    )
    const first = fileOfSize("first.txt", 1)
    const second = fileOfSize("second.txt", 1)

    expect(screenAttachments(chosen, [first, second])).toEqual({
      accepted: [first],
      refused: true,
    })
  })

  it("refuses a file that pushes the total over the limit but takes one that fits", () => {
    const half = CHAT_ATTACHMENT_MAX_FILE_BYTES
    const chosen = [fileOfSize("a.pdf", half), fileOfSize("b.pdf", half)]
    expect(CHAT_ATTACHMENT_MAX_TOTAL_BYTES).toBe(half * 2)

    expect(screenAttachments(chosen, [fileOfSize("small.txt", 1)])).toEqual({
      accepted: [],
      refused: true,
    })
    expect(screenAttachments([chosen[0]!], [chosen[1]!])).toEqual({
      accepted: [chosen[1]],
      refused: false,
    })
  })
})

describe("MessageInput attachment notices", () => {
  const NOTICE = `messenger:attachmentNotAllowed|{"count":${CHAT_ATTACHMENT_MAX_FILES},"limit":15,"totalLimit":30}`

  it.each([
    ["type", [fileOfSize("letter.docx", 10)]],
    ["size", [fileOfSize("big.pdf", CHAT_ATTACHMENT_MAX_FILE_BYTES + 1)]],
    [
      "count",
      Array.from({ length: CHAT_ATTACHMENT_MAX_FILES + 1 }, (_, i) => fileOfSize(`f${i}.txt`, 1)),
    ],
    [
      "total",
      [
        fileOfSize("a.pdf", CHAT_ATTACHMENT_MAX_FILE_BYTES),
        fileOfSize("b.pdf", CHAT_ATTACHMENT_MAX_FILE_BYTES),
        fileOfSize("c.txt", 1),
      ],
    ],
  ])("explains a refused %s with the server's limits", async (_kind, files) => {
    const { container } = render(<MessageInput onSend={() => {}} />)

    await pick(container, ...files)

    expect(screen.getByRole("alert").textContent).toBe(NOTICE)
  })

  it("keeps the files it can take and drops the notice after a moment", async () => {
    vi.useFakeTimers()
    const { container } = render(<MessageInput onSend={() => {}} />)

    await pick(container, fileOfSize("ok.txt", 10), fileOfSize("letter.docx", 10))

    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      1
    )
    expect(screen.getByRole("alert")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("shows no notice when every picked file is taken", async () => {
    const { container } = render(<MessageInput onSend={() => {}} />)

    await pick(container, fileOfSize("ok.txt", 10))

    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("counts files already chosen against the limits", async () => {
    const { container } = render(<MessageInput onSend={() => {}} />)

    await pick(
      container,
      ...Array.from({ length: CHAT_ATTACHMENT_MAX_FILES }, (_, i) => fileOfSize(`f${i}.txt`, 1))
    )
    expect(screen.queryByRole("alert")).toBeNull()
    await pick(container, fileOfSize("extra.txt", 1))

    expect(screen.getByRole("alert").textContent).toBe(NOTICE)
    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      CHAT_ATTACHMENT_MAX_FILES
    )
  })

  it("prefers the SVG notice when an SVG is picked among other refused files", async () => {
    const { container } = render(<MessageInput onSend={() => {}} />)

    await pick(
      container,
      new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" }),
      fileOfSize("letter.docx", 10)
    )

    expect(screen.getByRole("alert").textContent).toBe("messenger:svgNotAllowed")
  })

  it("counts overlapping image selections against the attachment limit", async () => {
    const { container } = render(<MessageInput onSend={() => {}} />)
    await pick(
      container,
      ...Array.from({ length: CHAT_ATTACHMENT_MAX_FILES - 1 }, (_, i) => fileOfSize(`f${i}.txt`, 1))
    )
    const first = deferredImage("first.png")
    const second = deferredImage("second.png")
    const input = container.querySelector('input[type="file"]') as HTMLInputElement

    fireEvent.change(input, { target: { files: [first.file] } })
    fireEvent.change(input, { target: { files: [second.file] } })

    await act(async () => {
      first.resolve()
    })
    await act(async () => {
      second.resolve()
    })

    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      CHAT_ATTACHMENT_MAX_FILES
    )
    expect(screen.getByRole("img", { name: "first.png" })).toBeInTheDocument()
    expect(screen.queryByRole("img", { name: "second.png" })).toBeNull()
    expect(screen.getByRole("alert").textContent).toBe(NOTICE)
  })

  it("frees a slot after removing a file while refusing a file beyond the limit", async () => {
    const { container } = render(<MessageInput onSend={() => {}} />)
    await pick(
      container,
      ...Array.from({ length: CHAT_ATTACHMENT_MAX_FILES }, (_, i) => fileOfSize(`f${i}.txt`, 1))
    )
    const removeButtons = screen.getAllByRole("button", {
      name: "messenger:aria.removeAttachment",
    })
    const replacement = deferredImage("replacement.png")
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [replacement.file] } })
    fireEvent.click(removeButtons[0]!)
    await act(async () => {
      replacement.resolve()
    })

    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      CHAT_ATTACHMENT_MAX_FILES
    )
    expect(screen.getByRole("img", { name: "replacement.png" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()

    const extra = deferredImage("extra.png")
    fireEvent.change(input, { target: { files: [extra.file] } })
    await act(async () => {
      extra.resolve()
    })

    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      CHAT_ATTACHMENT_MAX_FILES
    )
    expect(screen.queryByRole("img", { name: "extra.png" })).toBeNull()
    expect(screen.getByRole("alert").textContent).toBe(NOTICE)
  })

  it("clears the counted attachments after sending so a new draft can reach the limit", async () => {
    const onSend = vi.fn()
    const { container } = render(<MessageInput onSend={onSend} />)
    await pick(
      container,
      ...Array.from({ length: CHAT_ATTACHMENT_MAX_FILES }, (_, i) => fileOfSize(`old-${i}.txt`, 1))
    )

    fireEvent.click(screen.getByRole("button", { name: "messenger:aria.sendMessage" }))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(
      screen.queryAllByRole("button", { name: "messenger:aria.removeAttachment" })
    ).toHaveLength(0)

    await pick(
      container,
      ...Array.from({ length: CHAT_ATTACHMENT_MAX_FILES - 1 }, (_, i) =>
        fileOfSize(`new-${i}.txt`, 1)
      )
    )
    expect(screen.queryByRole("alert")).toBeNull()

    const first = deferredImage("first.png")
    const second = deferredImage("second.png")
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [first.file] } })
    fireEvent.change(input, { target: { files: [second.file] } })

    await act(async () => {
      first.resolve()
    })
    await act(async () => {
      second.resolve()
    })

    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      CHAT_ATTACHMENT_MAX_FILES
    )
    expect(screen.getByRole("img", { name: "first.png" })).toBeInTheDocument()
    expect(screen.queryByRole("img", { name: "second.png" })).toBeNull()
    expect(screen.getByRole("alert").textContent).toBe(NOTICE)
  })

  it("sends only the remaining file when removal and send happen in the same tick", async () => {
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
    const onSend = vi.fn()
    const { container } = render(<MessageInput onSend={onSend} />)
    const first = fileOfSize("first.txt", 10)
    const second = fileOfSize("second.txt", 10)
    await pick(container, first, second)

    const removeButtons = screen.getAllByRole("button", {
      name: "messenger:aria.removeAttachment",
    })
    const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })

    act(() => {
      fireEvent.click(removeButtons[0]!)
      fireEvent.click(sendButton)
    })

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:attachments-1")
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith("", [second])
    expect(
      screen.queryAllByRole("button", { name: "messenger:aria.removeAttachment" })
    ).toHaveLength(0)
  })

  it("sends an attached file only once when send is clicked twice in the same tick", async () => {
    const onSend = vi.fn()
    const { container } = render(<MessageInput onSend={onSend} />)
    const file = fileOfSize("report.txt", 10)
    await pick(container, file)

    const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })

    act(() => {
      fireEvent.click(sendButton)
      fireEvent.click(sendButton)
    })

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith("", [file])
    expect(
      screen.queryAllByRole("button", { name: "messenger:aria.removeAttachment" })
    ).toHaveLength(0)
  })
})

describe("MessageInput Enter key", () => {
  it("sends on Enter with a fine pointer and on no keystroke of Shift+Enter", () => {
    const onSend = vi.fn()
    render(<MessageInput onSend={onSend} />)
    const textarea = screen.getByRole("textbox")
    fireEvent.change(textarea, { target: { value: "hello" } })

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(onSend).toHaveBeenCalledWith("hello", [])
  })

  it("leaves Enter to start a new line on a touch screen and sends with the button", () => {
    pointer.coarse = true
    const onSend = vi.fn()
    render(<MessageInput onSend={onSend} />)
    const textarea = screen.getByRole("textbox")
    fireEvent.change(textarea, { target: { value: "line one" } })

    const notPrevented = fireEvent.keyDown(textarea, { key: "Enter" })
    expect(notPrevented).toBe(true)
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "messenger:aria.sendMessage" }))
    expect(onSend).toHaveBeenCalledWith("line one", [])
  })
})
