import { act, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MessageInput, screenAttachments } from "@/components/messenger/MessageInput"
import { createI18nInstance } from "@/i18n/config"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

const renderInput = (
  onSend: (text: string, files: File[]) => void | Promise<boolean> = vi.fn()
) => {
  const i18n = createI18nInstance("en")
  return render(
    <I18nextProvider i18n={i18n}>
      <MessageInput onSend={onSend} />
    </I18nextProvider>
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("MessageInput attachment screening, lifecycle, and keyboard behavior", () => {
  it("accepts a dotfile with an allowed extension such as .txt", () => {
    const dotfile = new File(["note"], ".txt", { type: "text/plain" })

    const result = screenAttachments([], [dotfile])

    expect(result.accepted).toEqual([dotfile])
    expect(result.refused).toBe(false)
  })

  it("revokes an attachment preview URL only once when unmounting during a pending send", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pending-preview")
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL")

    let resolveSend!: (sent: boolean) => void
    const sendPromise = new Promise<boolean>((resolve) => {
      resolveSend = resolve
    })
    const onSend = vi.fn(() => sendPromise)

    const { container, unmount } = renderInput(onSend)
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const file = new File(["notes"], "notes.txt", { type: "text/plain" })

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } })
    })

    fireEvent.click(screen.getByRole("button", { name: "Send message" }))
    expect(onSend).toHaveBeenCalledWith("", [file])

    unmount()
    expect(revokeSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledWith("blob:pending-preview")

    await act(async () => {
      resolveSend(true)
      await sendPromise
    })

    expect(revokeSpy).toHaveBeenCalledTimes(1)
  })

  it("keeps focus on the textarea on Escape while the attach menu is closed and after closing it", () => {
    renderInput()
    const textarea = screen.getByRole("textbox", { name: "Message" })
    const attachButton = screen.getByRole("button", { name: "Attachments" })

    textarea.focus()
    expect(textarea).toHaveFocus()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(textarea).toHaveFocus()

    fireEvent.click(attachButton)
    expect(attachButton).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(attachButton)
    expect(attachButton).toHaveAttribute("aria-expanded", "false")

    textarea.focus()
    expect(textarea).toHaveFocus()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(textarea).toHaveFocus()
  })

  it("rejects uppercase .SVG files with the security alert even with a non-image MIME type", async () => {
    const { container } = renderInput()
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const uppercaseSvg = new File(["plain-bytes"], "Vector.SVG", {
      type: "application/octet-stream",
    })

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [uppercaseSvg] } })
    })

    expect(screen.getByRole("alert")).toHaveTextContent(
      "SVG files are not allowed for security reasons"
    )
    expect(screen.queryByRole("button", { name: "Remove attachment" })).not.toBeInTheDocument()
  })

  it("allows text files whose names start with .svg such as .svg.txt", async () => {
    const { container } = renderInput()
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const safePrefixFile = new File(["safe-notes"], ".svg.txt", { type: "text/plain" })

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [safePrefixFile] } })
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Remove attachment" })).toBeInTheDocument()
  })

  it("keeps an active SVG security alert visible after picking a valid file until the 3000ms timer expires", async () => {
    vi.useFakeTimers()
    try {
      const { container } = renderInput()
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!
      const badSvg = new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" })
      const validFile = new File(["ok"], "ok.txt", { type: "text/plain" })

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [badSvg] } })
      })

      expect(screen.getByRole("alert")).toHaveTextContent(
        "SVG files are not allowed for security reasons"
      )

      act(() => {
        vi.advanceTimersByTime(1000)
      })

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [validFile] } })
      })

      expect(screen.getByRole("alert")).toHaveTextContent(
        "SVG files are not allowed for security reasons"
      )
      expect(screen.getByRole("button", { name: "Remove attachment" })).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(1999)
      })
      expect(screen.getByRole("alert")).toHaveTextContent(
        "SVG files are not allowed for security reasons"
      )

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})
