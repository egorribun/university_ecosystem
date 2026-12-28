import { StrictMode } from "react"
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * MessageInput unit tests.
 *
 * Covers Blob URL lifecycle (critical regression guard) +
 * A11y batch + baseline send/file behaviour.
 *
 * Blob URL pattern under test:
 *  - URL.createObjectURL fires ONCE per file at add time (not per render)
 *  - URL.revokeObjectURL fires on removeFile
 *  - URL.revokeObjectURL fires on handleSend (files handed off to parent)
 *  - URL.revokeObjectURL fires on component unmount
 *
 * Also covers:
 *  textarea aria-label + 44x44 send/attach/remove buttons.
 *  - SVG rejection (security: only ext-typed image/svg+xml + xml-content
 *    sniff).
 *  - Enter sends, Shift+Enter does not.
 *  - Send button disabled when no text + no files.
 */

const createObjectURLSpy = vi.fn<(obj: Blob | MediaSource) => string>()
const revokeObjectURLSpy = vi.fn<(url: string) => void>()

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, className }: { alt?: string; className?: string }) => (
    <img alt={alt} className={className} />
  ),
}))

import { MessageInput } from "@/components/messenger/MessageInput"

let urlCounter = 0

beforeEach(() => {
  urlCounter = 0
  createObjectURLSpy.mockClear().mockImplementation(() => `blob:mock-${++urlCounter}`)
  revokeObjectURLSpy.mockClear()
  Object.defineProperty(URL, "createObjectURL", { value: createObjectURLSpy, writable: true })
  Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURLSpy, writable: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("MessageInput", () => {
  it("allocates one preview per attachment under StrictMode and releases every URL", async () => {
    const { container, unmount } = render(
      <StrictMode>
        <MessageInput onSend={() => {}} />
      </StrictMode>
    )
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["document"], "notes.txt", { type: "text/plain" })
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } })
    })

    expect(screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })).toHaveLength(
      1
    )
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1)
    unmount()
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:mock-1")
  })

  it("does not allocate a preview when image inspection finishes after unmount", async () => {
    let finishInspection!: (value: string) => void
    const file = new File(["png"], "photo.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({
      text: () =>
        new Promise<string>((resolve) => {
          finishInspection = resolve
        }),
    } as Blob)
    const { container, unmount } = render(<MessageInput onSend={() => {}} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    unmount()
    await act(async () => finishInspection("png"))

    expect(createObjectURLSpy).not.toHaveBeenCalled()
  })

  it.each(["before", "after"] as const)(
    "keeps an inspected attachment that arrives %s an earlier send completes",
    async (inspectionOrder) => {
      let finishInspection!: (value: string) => void
      let finishSend!: (sent: boolean) => void
      const onSend = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finishSend = resolve
          })
      )
      const { container, unmount } = render(<MessageInput onSend={onSend} />)
      const input = container.querySelector('input[type="file"]') as HTMLInputElement
      const first = new File(["first"], "first.txt", { type: "text/plain" })
      const later = new File(["png"], "later.png", { type: "image/png" })
      vi.spyOn(later, "slice").mockReturnValue({
        text: () =>
          new Promise<string>((resolve) => {
            finishInspection = resolve
          }),
      } as Blob)

      await act(async () => {
        fireEvent.change(input, { target: { files: [first] } })
      })
      fireEvent.change(input, { target: { files: [later] } })
      fireEvent.click(screen.getByRole("button", { name: "messenger:aria.sendMessage" }))
      expect(onSend).toHaveBeenCalledWith("", [first])

      if (inspectionOrder === "before") {
        await act(async () => finishInspection("png"))
        expect(revokeObjectURLSpy).not.toHaveBeenCalled()
      }
      await act(async () => finishSend(true))
      if (inspectionOrder === "after") {
        await act(async () => finishInspection("png"))
      }

      expect(createObjectURLSpy).toHaveBeenCalledTimes(2)
      expect(screen.getByRole("img", { name: "later.png" })).toBeTruthy()
      expect(
        screen.getAllByRole("button", { name: "messenger:aria.removeAttachment" })
      ).toHaveLength(1)
      expect(revokeObjectURLSpy.mock.calls).toEqual([["blob:mock-1"]])
      unmount()
      expect(revokeObjectURLSpy.mock.calls).toEqual([["blob:mock-1"], ["blob:mock-2"]])
    }
  )

  it("releases a removed pending-send attachment only once after send and unmount", async () => {
    let finishSend!: (sent: boolean) => void
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishSend = resolve
        })
    )
    const { container, unmount } = render(<MessageInput onSend={onSend} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["text"], "notes.txt", { type: "text/plain" })
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } })
    })
    fireEvent.click(screen.getByRole("button", { name: "messenger:aria.sendMessage" }))
    fireEvent.click(screen.getByRole("button", { name: "messenger:aria.removeAttachment" }))
    expect(revokeObjectURLSpy.mock.calls).toEqual([["blob:mock-1"]])
    await act(async () => finishSend(true))
    unmount()
    expect(revokeObjectURLSpy.mock.calls).toEqual([["blob:mock-1"]])
  })

  it("cancels the SVG rejection timer on unmount", async () => {
    const schedule = vi.spyOn(globalThis, "setTimeout")
    const cancel = vi.spyOn(globalThis, "clearTimeout")
    const { container, unmount } = render(<MessageInput onSend={() => {}} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await act(async () => {
      fireEvent.change(input, {
        target: { files: [new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" })] },
      })
    })
    expect(screen.getByRole("alert")).toHaveTextContent("messenger:svgNotAllowed")
    const timerIndex = schedule.mock.calls.findIndex(([, delay]) => delay === 3000)
    expect(timerIndex).toBeGreaterThanOrEqual(0)
    const timer = schedule.mock.results[timerIndex]?.value
    unmount()
    expect(cancel).toHaveBeenCalledWith(timer)
  })

  it("restarts the SVG rejection notice when another SVG is rejected", async () => {
    vi.useFakeTimers()
    try {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const input = container.querySelector('input[type="file"]') as HTMLInputElement
      const rejectSvg = async () => {
        await act(async () => {
          fireEvent.change(input, {
            target: { files: [new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" })] },
          })
        })
      }
      await rejectSvg()
      act(() => vi.advanceTimersByTime(2000))
      await rejectSvg()

      // The first notice's deadline passes without hiding the restarted notice.
      act(() => vi.advanceTimersByTime(1000))
      expect(screen.getByRole("alert")).toHaveTextContent("messenger:svgNotAllowed")
      act(() => vi.advanceTimersByTime(2000))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  describe("a11y", () => {
    it("textarea has aria-label", () => {
      render(<MessageInput onSend={() => {}} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      expect(textarea).toBeTruthy()
    })

    it("send button has aria-label", () => {
      render(<MessageInput onSend={() => {}} />)
      expect(screen.getByRole("button", { name: "messenger:aria.sendMessage" })).toBeTruthy()
    })

    it("attach button has aria-label", () => {
      render(<MessageInput onSend={() => {}} />)
      expect(screen.getByRole("button", { name: "messenger:aria.attachments" })).toBeTruthy()
    })

    it("send button has 44x44 touch target", () => {
      render(<MessageInput onSend={() => {}} />)
      const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })
      expect(sendButton.className).toContain("min-h-[44px]")
      expect(sendButton.className).toContain("min-w-[44px]")
    })

    it("textarea exposes a UTF-16 envelope for the code-point boundary", () => {
      render(<MessageInput onSend={() => {}} />)
      const textarea = screen.getByRole("textbox", {
        name: "messenger:typeMessage",
      })

      expect(textarea).toHaveAttribute("maxLength", "65536")
    })

    it("counts Unicode code points when guarding composer input", () => {
      render(<MessageInput onSend={() => {}} />)
      const textarea = screen.getByRole("textbox", {
        name: "messenger:typeMessage",
      }) as HTMLTextAreaElement
      const limit = "😀".repeat(32_768)

      fireEvent.change(textarea, { target: { value: limit } })
      expect(textarea.value).toBe(limit)

      fireEvent.change(textarea, { target: { value: `${limit}😀` } })
      expect(textarea.value).toBe(limit)
    })

    it("reply cancel control has a 44x44 hit area", () => {
      render(
        <MessageInput
          onSend={() => {}}
          replyingTo={{ senderName: "Alice", isMe: false, text: "quoted" }}
          onCancelReply={() => {}}
        />
      )

      const cancelButton = screen.getByRole("button", { name: "common:buttons.cancel" })
      expect(cancelButton.className).toContain("min-h-[44px]")
      expect(cancelButton.className).toContain("min-w-[44px]")
    })

    it("attachment menu actions have a 44x44 hit area", () => {
      render(<MessageInput onSend={() => {}} />)
      fireEvent.click(screen.getByRole("button", { name: "messenger:aria.attachments" }))

      for (const type of ["photo", "document", "file"]) {
        const action = document.querySelector(`#chat-attach-type-${type}`)
        expect(action).toBeTruthy()
        expect(action?.className).toContain("min-h-[44px]")
        expect(action?.className).toContain("min-w-[44px]")
      }
    })
  })

  describe("composer height", () => {
    it("grows with a multi-line draft and shrinks back once it is cleared", () => {
      render(<MessageInput onSend={() => {}} />)
      const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: "messenger:typeMessage",
      })
      // jsdom has no layout: report 24 px per line, as a browser would.
      Object.defineProperty(textarea, "scrollHeight", {
        configurable: true,
        get: () => textarea.value.split("\n").length * 24,
      })

      fireEvent.change(textarea, { target: { value: "one\ntwo\nthree" } })
      expect(textarea.style.height).toBe("72px")

      fireEvent.change(textarea, { target: { value: "" } })
      expect(textarea.style.height).toBe("24px")
    })
  })

  describe("composer measuring", () => {
    it("measures the draft at its natural height", () => {
      render(<MessageInput onSend={() => {}} />)
      const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: "messenger:typeMessage",
      })
      const measuredAt: string[] = []
      Object.defineProperty(textarea, "scrollHeight", {
        configurable: true,
        get: () => {
          measuredAt.push(textarea.style.height)
          return 48
        },
      })

      fireEvent.change(textarea, { target: { value: "one\ntwo" } })

      expect(measuredAt).toEqual(["auto"])
    })
  })

  describe("attach menu dismissal", () => {
    const openAttachMenu = () => {
      render(
        <div>
          <p data-testid="outside">outside</p>
          <MessageInput onSend={() => {}} />
        </div>
      )
      const toggle = screen.getByRole("button", { name: "messenger:aria.attachments" })
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute("aria-expanded", "true")
      return toggle
    }

    it("closes on Escape and returns focus to the attach button", () => {
      const toggle = openAttachMenu()
      act(() => document.querySelector<HTMLButtonElement>("#chat-attach-type-photo")!.focus())
      fireEvent.keyDown(document, { key: "Escape" })
      expect(toggle).toHaveAttribute("aria-expanded", "false")
      expect(toggle).toHaveFocus()
    })

    it("closes on a press outside, not on one inside the menu", () => {
      const toggle = openAttachMenu()
      fireEvent.mouseDown(document.querySelector("#chat-attach-type-document")!)
      expect(toggle).toHaveAttribute("aria-expanded", "true")
      fireEvent.mouseDown(screen.getByTestId("outside"))
      expect(toggle).toHaveAttribute("aria-expanded", "false")
    })
  })

  describe("send behaviour", () => {
    it("send button is disabled when no text + no files", () => {
      render(<MessageInput onSend={() => {}} />)
      const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })
      expect(sendButton).toHaveProperty("disabled", true)
    })

    it("Enter key without text does NOT call onSend", () => {
      const onSend = vi.fn()
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      expect(onSend).not.toHaveBeenCalled()
    })

    it("Enter key with text calls onSend", () => {
      const onSend = vi.fn()
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })

      fireEvent.change(textarea, { target: { value: "Hello" } })
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })

      expect(onSend).toHaveBeenCalledWith("Hello", [])
    })

    it("keeps the draft when the send reports failure and clears it once the send succeeds", async () => {
      const onSend = vi.fn<(text: string, files: File[]) => Promise<boolean>>()
      onSend.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "Keep me" } })

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce())
      await act(async () => {})
      expect(textarea).toHaveValue("Keep me")

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      await waitFor(() => expect(textarea).toHaveValue(""))
    })

    it("says why the draft is still there when the send is refused or rejected", async () => {
      const onSend = vi.fn<(text: string, files: File[]) => Promise<boolean>>()
      onSend
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(true)
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "Retry me" } })
      expect(screen.queryByRole("alert")).toBeNull()

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      expect(await screen.findByRole("alert")).toHaveTextContent("messenger:error.sendFailed")

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2))
      expect(await screen.findByRole("alert")).toHaveTextContent("messenger:error.sendFailed")

      // A new attempt clears the notice; a delivered message keeps it cleared.
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      await waitFor(() => expect(textarea).toHaveValue(""))
      expect(screen.queryByRole("alert")).toBeNull()
    })

    it("shows the reason given for a refused send in place of the general notice", async () => {
      const onSend = vi.fn<(text: string, files: File[]) => Promise<boolean | string>>()
      onSend.mockResolvedValueOnce("Вы не участник этого чата").mockResolvedValueOnce(true)
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "Keep me" } })

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      expect(await screen.findByRole("alert")).toHaveTextContent("Вы не участник этого чата")
      expect(screen.getByRole("alert")).not.toHaveTextContent("messenger:error.sendFailed")
      expect(textarea).toHaveValue("Keep me")

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      await waitFor(() => expect(textarea).toHaveValue(""))
      expect(screen.queryByRole("alert")).toBeNull()
    })

    it("keeps text typed while the send is still pending", async () => {
      let finishSend: (sent: boolean) => void = () => undefined
      const onSend = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finishSend = resolve
          })
      )
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "first" } })
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      fireEvent.change(textarea, { target: { value: "first and a second thought" } })

      await act(async () => {
        finishSend(true)
      })

      expect(textarea).toHaveValue("first and a second thought")
    })

    it("keeps the draft when the send rejects", async () => {
      const onSend = vi.fn<(text: string, files: File[]) => Promise<boolean>>()
      onSend.mockRejectedValueOnce(new Error("offline"))
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "Still here" } })

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce())
      await act(async () => {})

      expect(textarea).toHaveValue("Still here")
    })

    it("does not dispatch a second send while the first one is still in flight", async () => {
      const onSend = vi.fn<(text: string, files: File[]) => Promise<boolean>>(
        () => new Promise<boolean>(() => {})
      )
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "Once" } })

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })

      expect(onSend).toHaveBeenCalledOnce()
    })

    it("does not send the draft when Enter only commits an IME composition", () => {
      const onSend = vi.fn()
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      const composedDraft = "Привет"
      fireEvent.change(textarea, { target: { value: composedDraft } })

      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false, isComposing: true })
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false, keyCode: 229 })

      expect(onSend).not.toHaveBeenCalled()
      expect(textarea).toHaveValue(composedDraft)
    })

    it("consumes plain Enter instead of inserting a newline, but not Shift+Enter", () => {
      render(<MessageInput onSend={vi.fn()} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      fireEvent.change(textarea, { target: { value: "Hello" } })

      expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true)
      expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })).toBe(false)
    })

    it("Shift+Enter does NOT trigger onSend (newline behaviour)", () => {
      const onSend = vi.fn()
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })

      fireEvent.change(textarea, { target: { value: "Line 1" } })
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })

      expect(onSend).not.toHaveBeenCalled()
    })

    it("Click send button calls onSend with text", () => {
      const onSend = vi.fn()
      render(<MessageInput onSend={onSend} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })

      fireEvent.change(textarea, { target: { value: "Hello" } })
      fireEvent.click(sendButton)

      expect(onSend).toHaveBeenCalledWith("Hello", [])
    })

    it("clears text after send", () => {
      render(<MessageInput onSend={() => {}} />)
      const textarea = screen.getByRole("textbox", {
        name: "messenger:typeMessage",
      }) as HTMLTextAreaElement
      const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })

      fireEvent.change(textarea, { target: { value: "Hello" } })
      fireEvent.click(sendButton)

      expect(textarea.value).toBe("")
    })

    it("does not send whitespace-only content and notifies typing on edits", () => {
      const onSend = vi.fn()
      const onTyping = vi.fn()
      render(<MessageInput onSend={onSend} onTyping={onTyping} />)
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })

      fireEvent.change(textarea, { target: { value: "   " } })
      expect(onTyping).toHaveBeenCalledOnce()
      expect(screen.getByRole("button", { name: "messenger:aria.sendMessage" })).toBeDisabled()
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
      expect(onSend).not.toHaveBeenCalled()
    })

    it("allows sending attachments without text", async () => {
      const onSend = vi.fn()
      const { container } = render(<MessageInput onSend={onSend} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
      const file = new File(["pdf"], "notes.pdf", { type: "application/pdf" })
      Object.defineProperty(fileInput, "files", { value: [file], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })
      fireEvent.click(screen.getByRole("button", { name: "messenger:aria.sendMessage" }))

      expect(onSend).toHaveBeenCalledWith("", [file])
    })

    it("assigns the correct accept filter before opening each attachment picker", () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
      const click = vi.spyOn(fileInput, "click")
      const attach = screen.getByRole("button", { name: "messenger:aria.attachments" })

      fireEvent.click(attach)
      fireEvent.click(screen.getByRole("button", { name: "messenger:attachPhoto" }))
      expect(fileInput.accept).toBe("image/jpeg,image/png,image/webp,image/gif")
      expect(click).toHaveBeenCalledOnce()

      fireEvent.click(attach)
      fireEvent.click(screen.getByRole("button", { name: "messenger:attachDocument" }))
      expect(fileInput.accept).toBe(".pdf,.txt")

      fireEvent.click(attach)
      fireEvent.click(screen.getByRole("button", { name: "messenger:attachFile" }))
      expect(fileInput.accept).toBe(
        ".jpg,.jpeg,.png,.webp,.gif,.mp4,.mov,.pdf,.txt,image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime,application/pdf,text/plain"
      )
      expect(click).toHaveBeenCalledTimes(3)
    })
  })

  describe("Blob URL lifecycle (regression)", () => {
    it("createObjectURL fires ONCE per file at handleFileSelect time", async () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const file1 = new File(["a"], "a.png", { type: "image/png" })
      const file2 = new File(["b"], "b.png", { type: "image/png" })

      // Use Object.defineProperty since HTMLInputElement.files is readonly
      Object.defineProperty(fileInput, "files", {
        value: [file1, file2],
        writable: false,
      })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      expect(createObjectURLSpy).toHaveBeenCalledTimes(2)
      expect(createObjectURLSpy).toHaveBeenNthCalledWith(1, file1)
      expect(createObjectURLSpy).toHaveBeenNthCalledWith(2, file2)
    })

    it("createObjectURL does NOT fire again on subsequent re-renders", async () => {
      const { container, rerender } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const file = new File(["a"], "a.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [file], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      const callsAfterAdd = createObjectURLSpy.mock.calls.length

      // Force several re-renders
      rerender(<MessageInput onSend={() => {}} />)
      rerender(<MessageInput onSend={() => {}} />)
      rerender(<MessageInput onSend={() => {}} />)

      // Previously the inline URL.createObjectURL(file) in SmartImage
      // srcRaw would fire on EVERY re-render. moved it to
      // handleFileSelect ONCE. Verify the count stays stable.
      expect(createObjectURLSpy.mock.calls.length).toBe(callsAfterAdd)
      expect(revokeObjectURLSpy).not.toHaveBeenCalled()
    })

    it("revokeObjectURL fires when file is removed via X button", async () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const file = new File(["a"], "a.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [file], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      const removeButton = screen.getByRole("button", {
        name: "messenger:aria.removeAttachment",
      })

      expect(removeButton.className).toContain("min-h-[44px]")
      expect(removeButton.className).toContain("min-w-[44px]")

      revokeObjectURLSpy.mockClear()

      await act(async () => {
        fireEvent.click(removeButton)
      })

      expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:mock-1")
    })

    it("revokeObjectURL fires on handleSend (files handed off to parent)", async () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
      const textarea = screen.getByRole("textbox", { name: "messenger:typeMessage" })
      const sendButton = screen.getByRole("button", { name: "messenger:aria.sendMessage" })

      const file = new File(["a"], "a.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [file], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
        fireEvent.change(textarea, { target: { value: "Hi" } })
      })

      revokeObjectURLSpy.mockClear()

      await act(async () => {
        fireEvent.click(sendButton)
      })

      expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:mock-1")
    })

    it("revokeObjectURL fires on component unmount", async () => {
      const { container, unmount } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const file = new File(["a"], "a.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [file], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      revokeObjectURLSpy.mockClear()

      unmount()

      expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:mock-1")
    })
  })

  describe("SVG rejection (security)", () => {
    it("rejects image/svg+xml MIME type", async () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const svgFile = new File(["<svg/>"], "evil.svg", { type: "image/svg+xml" })
      Object.defineProperty(fileInput, "files", { value: [svgFile], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      // SVG should be filtered out — no createObjectURL call.
      expect(createObjectURLSpy).not.toHaveBeenCalled()

      // Alert should appear
      expect(screen.getByRole("alert").textContent).toBe("messenger:svgNotAllowed")
    })

    it("rejects .svg extension even without image/svg+xml MIME", async () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const svgFile = new File(["<svg/>"], "Bad.SVG", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [svgFile], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      expect(createObjectURLSpy).not.toHaveBeenCalled()
    })

    it("accepts valid non-SVG image", async () => {
      const { container } = render(<MessageInput onSend={() => {}} />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

      const pngFile = new File(["png-bytes"], "image.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [pngFile], writable: false })

      await act(async () => {
        fireEvent.change(fileInput)
      })

      expect(createObjectURLSpy).toHaveBeenCalledWith(pngFile)
    })
  })
})
