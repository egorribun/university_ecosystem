import { renderToString } from "react-dom/server"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { OtpEntry } from "../OtpEntry"

// Mock translations
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key === "mfa.otp.digitLabel"
        ? String(options?.method) + " — цифра " + String(options?.digit)
        : key,
  }),
  useId: () => "test-id",
}))
vi.mock("@/components/settings", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    loading,
    className,
  }: {
    children: ReactNode
    onClick?: () => void
    disabled?: boolean
    loading?: boolean
    className?: string
  }) => (
    <button
      type="button"
      onClick={onClick}
      className={className}
      data-disabled={disabled ? "true" : "false"}
      data-loading={loading ? "true" : "false"}
    >
      {children}
    </button>
  ),
}))

describe("OtpEntry", () => {
  it("renders 6 input fields", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")
    expect(inputs).toHaveLength(6)
    expect(screen.getByRole("heading")).toHaveTextContent("mfa.otp.methods.totp")
    expect(inputs[0]).toHaveAttribute("aria-label", "mfa.otp.methods.totp — цифра 1")
    expect(inputs[0]).toHaveAttribute("inputmode", "numeric")
    expect(inputs[0]).toHaveAttribute("maxlength", "1")
  })

  it("titles the method at level 3 unless a level is given", () => {
    const { rerender } = render(<OtpEntry onSubmit={vi.fn()} />)
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("mfa.otp.methods.totp")

    rerender(<OtpEntry titleLevel={2} onSubmit={vi.fn()} />)
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("mfa.otp.methods.totp")
    expect(screen.queryByRole("heading", { level: 3 })).not.toBeInTheDocument()
  })

  it("labels email OTP inputs with the selected verification method", () => {
    render(<OtpEntry method="email_otp" onSubmit={vi.fn()} />)

    expect(screen.getByRole("heading")).toHaveTextContent("mfa.otp.methods.email_otp")
    expect(screen.getByLabelText("mfa.otp.methods.email_otp — цифра 1")).toBeInTheDocument()
    expect(screen.getByText("mfa.otp.descriptions.email_otp")).toBeInTheDocument()
  })

  it("calls onSubmit automatically when 6 digits are entered", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<OtpEntry onSubmit={onSubmit} />)

    // Simulate typing 6 digits
    // Note: We need to type into the first input, or handle how the component distributes focus
    // The component manages focus, but for userEvent we might need to be careful
    // Let's try typing into the first one and see if it propagates or just type one by one if needed.
    // However, fast typing or pasting is handled.
    // Let's paste the whole code.

    await user.paste("123456")

    // The component has a delay or effect tick, so we wait
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith("123456")
    })
  })

  it("does not call onSubmit if less than 6 digits are entered", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<OtpEntry onSubmit={onSubmit} />)

    await user.paste("12345")

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("sanitizes single-digit input, advances focus, and supports clearing", async () => {
    const user = userEvent.setup()
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    await user.type(inputs[0]!, "a1")
    expect(inputs[0]).toHaveValue("1")
    expect(document.activeElement).toBe(inputs[1])

    await user.clear(inputs[0]!)
    expect(inputs[0]).toHaveValue("")
  })

  it("distributes multi-digit changes across fields and focuses the end", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[2]!, { target: { value: "98x7" } })

    expect(inputs.map((input) => (input as HTMLInputElement).value)).toEqual([
      "",
      "",
      "9",
      "8",
      "7",
      "",
    ])
    expect(document.activeElement).toBe(inputs[5])
  })

  it("keeps focus on the final field after a single final digit", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")
    act(() => {
      inputs[5]!.focus()
    })

    fireEvent.change(inputs[5]!, { target: { value: "6" } })

    expect(inputs[5]).toHaveValue("6")
    expect(document.activeElement).toBe(inputs[5])
  })

  it("truncates multi-digit changes at the six-field boundary", () => {
    const onSubmit = vi.fn()
    render(<OtpEntry onSubmit={onSubmit} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[5]!, { target: { value: "9876" } })

    expect(inputs.map((input) => (input as HTMLInputElement).value)).toEqual([
      "",
      "",
      "",
      "",
      "",
      "9",
    ])
    expect(document.activeElement).toBe(inputs[5])
  })

  it("handles backspace and arrow navigation at interior and boundary fields", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    act(() => {
      inputs[2]!.focus()
    })
    fireEvent.keyDown(inputs[2]!, { key: "Backspace" })
    expect(document.activeElement).toBe(inputs[1])

    act(() => {
      inputs[2]!.focus()
    })
    fireEvent.keyDown(inputs[2]!, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(inputs[1])

    fireEvent.keyDown(inputs[1]!, { key: "ArrowRight" })
    expect(document.activeElement).toBe(inputs[2])

    act(() => {
      inputs[0]!.focus()
    })
    fireEvent.keyDown(inputs[0]!, { key: "Backspace" })
    fireEvent.keyDown(inputs[5]!, { key: "ArrowRight" })
    expect(document.activeElement).toBe(inputs[0])

    fireEvent.change(inputs[3]!, { target: { value: "7" } })
    fireEvent.keyDown(inputs[3]!, { key: "Backspace" })
    expect(inputs[3]).toHaveValue("7")
  })

  it("ignores a change containing no digits", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const first = screen.getAllByRole("textbox")[0]!

    fireEvent.change(first, { target: { value: "letters-only" } })

    expect(first).toHaveValue("")
  })

  it("handles sanitized paste and ignores an empty paste", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")
    const clipboardData = { getData: () => "a12-3" }

    fireEvent.paste(inputs[0]!, { clipboardData })
    expect(inputs.slice(0, 4).map((input) => (input as HTMLInputElement).value)).toEqual([
      "1",
      "2",
      "3",
      "",
    ])
    expect(screen.getAllByRole("textbox")).toHaveLength(6)
    expect(document.activeElement).toBe(inputs[2])

    fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "---" } })
    expect(inputs[0]).toHaveValue("1")
  })

  it("fills exactly six fields for an oversized paste and focuses the last field", () => {
    const onSubmit = vi.fn()
    render(<OtpEntry onSubmit={onSubmit} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "1a2-3 4 5 6 7" } })

    expect(inputs.map((input) => (input as HTMLInputElement).value)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ])
    expect(document.activeElement).toBe(inputs[5])
    expect(onSubmit).toHaveBeenCalledWith("123456")
  })

  it("renders helper/error accessibility states and loading affordance", () => {
    const { rerender } = render(
      <OtpEntry onSubmit={vi.fn()} helperText="Use the code from your app" />
    )
    const group = screen.getByRole("group")
    expect(screen.getByText("Use the code from your app")).toBeInTheDocument()
    expect(group).toHaveAttribute("aria-describedby")
    expect(screen.getAllByRole("textbox")[0]).toHaveAttribute("aria-invalid", "false")

    rerender(<OtpEntry onSubmit={vi.fn()} error="Invalid code" />)
    expect(screen.getByText("Invalid code")).toBeInTheDocument()
    expect(screen.getAllByRole("textbox")[0]).toHaveAttribute("aria-invalid", "true")

    rerender(<OtpEntry onSubmit={vi.fn()} loading />)
    expect(document.querySelector(".animate-spin")).toBeInTheDocument()
    expect(screen.getAllByRole("textbox").every((input) => input.hasAttribute("disabled"))).toBe(
      true
    )
    expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toHaveAttribute(
      "data-disabled",
      "true"
    )
    expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toHaveAttribute(
      "data-loading",
      "true"
    )
  })

  it("exposes deterministic focus, filled, and error classes for digit states", async () => {
    const { rerender } = render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    expect(inputs[1]).toHaveClass("border-(--input-border)")
    // Focus is a static CSS state (border + glow), not a re-render.
    expect(inputs[0]).toHaveClass("focus:border-border-focus", "input-focus-glow")
    fireEvent.change(inputs[0]!, { target: { value: "4" } })
    expect(inputs[0]).toHaveClass("border-(--input-border-hover)")

    rerender(<OtpEntry onSubmit={vi.fn()} error="Invalid code" />)
    await waitFor(() => expect(inputs[0]).toHaveClass("border-error-text"))
    expect(inputs[0]).toHaveAttribute("aria-invalid", "true")
  })

  it("clears a partially entered code and restores focus when an error arrives", async () => {
    const { rerender } = render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[0]!, { target: { value: "1" } })
    fireEvent.change(inputs[1]!, { target: { value: "2" } })
    expect(inputs.slice(0, 2).map((input) => (input as HTMLInputElement).value)).toEqual(["1", "2"])

    rerender(<OtpEntry onSubmit={vi.fn()} error="Invalid code" />)

    await waitFor(() => {
      expect(inputs.map((input) => (input as HTMLInputElement).value)).toEqual([
        "",
        "",
        "",
        "",
        "",
        "",
      ])
      expect(document.activeElement).toBe(inputs[0])
    })
  })

  it("preserves newly entered digits when the server error is cleared", async () => {
    const onSubmit = vi.fn()
    const { rerender } = render(<OtpEntry onSubmit={onSubmit} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[0]!, { target: { value: "1" } })
    rerender(<OtpEntry onSubmit={onSubmit} error="Invalid code" />)
    await waitFor(() => expect(inputs[0]).toHaveValue(""))

    fireEvent.change(inputs[0]!, { target: { value: "7" } })
    rerender(<OtpEntry onSubmit={onSubmit} error={null} />)

    await waitFor(() => expect(inputs[0]).toHaveValue("7"))
  })

  it("returns focus to the first digit after the code is cleared", async () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[0]!, { target: { value: "1" } })
    act(() => {
      inputs[5]!.focus()
    })
    fireEvent.change(inputs[0]!, { target: { value: "" } })

    await waitFor(() => expect(document.activeElement).toBe(inputs[0]))
  })

  it("supports the explicit submit button after a complete code", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<OtpEntry onSubmit={onSubmit} />)

    await user.paste("654321")
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("654321"))
    await user.click(screen.getByRole("button", { name: "mfa.otp.submit" }))

    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it("keeps a complete code blocked by server errors until they are cleared", async () => {
    const onSubmit = vi.fn()
    const { rerender } = render(<OtpEntry onSubmit={onSubmit} error="Invalid code" />)
    const inputs = screen.getAllByRole("textbox")
    fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "123456" } })

    await Promise.resolve()
    expect(onSubmit).not.toHaveBeenCalled()

    rerender(<OtpEntry onSubmit={onSubmit} error={null} />)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("123456"))
  })

  it("reports the required validation when an incomplete code is submitted", async () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const submit = screen.getByRole("button", { name: "mfa.otp.submit" })
    submit.removeAttribute("disabled")

    fireEvent.click(submit)

    await waitFor(() => expect(screen.getByText("mfa.otp.validation.required")).toBeInTheDocument())
  })

  it("clears the local validation error once a complete code is submitted", async () => {
    const onSubmit = vi.fn()
    render(<OtpEntry onSubmit={onSubmit} />)
    const inputs = screen.getAllByRole("textbox")
    const submit = screen.getByRole("button", { name: "mfa.otp.submit" })

    fireEvent.click(submit)
    expect(await screen.findByText("mfa.otp.validation.required")).toBeInTheDocument()

    fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "123456" } })
    await Promise.resolve()
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.click(submit)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("123456"))
    expect(screen.queryByText("mfa.otp.validation.required")).not.toBeInTheDocument()
    expect(inputs[0]).toHaveAttribute("aria-invalid", "false")
  })

  it("does not move focus when the last field receives a single digit", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")
    act(() => {
      inputs[2]!.focus()
    })

    fireEvent.change(inputs[5]!, { target: { value: "6" } })

    expect(inputs[5]).toHaveValue("6")
    expect(document.activeElement).toBe(inputs[2])
  })

  it("cancels the native key action only when it moves focus between digits", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    expect(fireEvent.keyDown(inputs[3]!, { key: "ArrowLeft" })).toBe(false)
    expect(fireEvent.keyDown(inputs[3]!, { key: "ArrowRight" })).toBe(false)
    expect(fireEvent.keyDown(inputs[3]!, { key: "Backspace" })).toBe(false)
    expect(fireEvent.keyDown(inputs[0]!, { key: "ArrowLeft" })).toBe(true)
    expect(fireEvent.keyDown(inputs[3]!, { key: "Enter" })).toBe(true)
  })

  it("fills the whole row from a code pasted into any digit and cancels the native paste", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")
    const values = () => inputs.map((input) => (input as HTMLInputElement).value)

    // A truncated native paste would keep only one digit of the code.
    expect(fireEvent.paste(inputs[3]!, { clipboardData: { getData: () => "123456" } })).toBe(false)
    expect(values()).toEqual(["1", "2", "3", "4", "5", "6"])

    expect(fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "12" } })).toBe(false)
    expect(values()).toEqual(["1", "2", "", "", "", ""])
  })

  it("deletes the previous digit when Backspace is pressed in an empty digit", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")
    const values = () => inputs.map((input) => (input as HTMLInputElement).value)

    fireEvent.change(inputs[0]!, { target: { value: "1" } })
    fireEvent.change(inputs[1]!, { target: { value: "2" } })
    expect(document.activeElement).toBe(inputs[2])

    fireEvent.keyDown(inputs[2]!, { key: "Backspace" })
    expect(values()).toEqual(["1", "", "", "", "", ""])
    expect(document.activeElement).toBe(inputs[1])

    // Moving with the arrows keeps every digit.
    fireEvent.keyDown(inputs[1]!, { key: "ArrowLeft" })
    expect(values()).toEqual(["1", "", "", "", "", ""])
  })

  it("selects a focused digit so the next key press replaces it", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[]

    fireEvent.change(inputs[0]!, { target: { value: "1" } })
    fireEvent.change(inputs[1]!, { target: { value: "2" } })
    fireEvent.keyDown(inputs[2]!, { key: "ArrowLeft" })

    expect(document.activeElement).toBe(inputs[1])
    expect(inputs[1]!.selectionStart).toBe(0)
    expect(inputs[1]!.selectionEnd).toBe(1)
  })

  it("offers one-time-code autofill on the first digit only", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    expect(inputs[0]).toHaveAttribute("autocomplete", "one-time-code")
    expect(inputs.slice(1).every((input) => input.getAttribute("autocomplete") === "off")).toBe(
      true
    )
  })

  it("announces a verification error as an alert", () => {
    const { rerender } = render(<OtpEntry onSubmit={vi.fn()} helperText="Helper" />)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    rerender(<OtpEntry onSubmit={vi.fn()} error="Invalid code" />)

    expect(screen.getByRole("alert")).toHaveTextContent("Invalid code")
  })

  it("moves focus only to the first digit when it mounts", () => {
    const focusedTargets: EventTarget[] = []
    render(
      <div onFocus={(event) => focusedTargets.push(event.target)}>
        <OtpEntry onSubmit={vi.fn()} />
      </div>
    )
    const inputs = screen.getAllByRole("textbox")

    expect(document.activeElement).toBe(inputs[0])
    expect(focusedTargets.length).toBeGreaterThan(0)
    expect(focusedTargets.every((target) => target === inputs[0])).toBe(true)
  })

  it("does not clear a server error on non-digit input or when clearing a digit", () => {
    const onErrorClear = vi.fn()
    render(<OtpEntry onSubmit={vi.fn()} onErrorClear={onErrorClear} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[0]!, { target: { value: "letters-only" } })
    expect(onErrorClear).not.toHaveBeenCalled()

    fireEvent.change(inputs[0]!, { target: { value: "5" } })
    expect(onErrorClear).toHaveBeenCalledOnce()
    onErrorClear.mockClear()

    fireEvent.change(inputs[0]!, { target: { value: "" } })
    expect(onErrorClear).not.toHaveBeenCalled()
  })

  it("preserves all six fields and earlier digits when Backspace removes the previous digit", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const initialInputs = screen.getAllByRole("textbox")

    fireEvent.change(initialInputs[0]!, { target: { value: "1" } })
    fireEvent.change(initialInputs[1]!, { target: { value: "2" } })
    fireEvent.change(initialInputs[2]!, { target: { value: "3" } })
    expect(document.activeElement).toBe(initialInputs[3])

    fireEvent.keyDown(initialInputs[3]!, { key: "Backspace" })

    const updatedInputs = screen.getAllByRole("textbox")
    expect(updatedInputs).toHaveLength(6)
    expect(updatedInputs.map((input) => (input as HTMLInputElement).value)).toEqual([
      "1",
      "2",
      "",
      "",
      "",
      "",
    ])
    expect(document.activeElement).toBe(updatedInputs[2])
  })

  it("returns focus to the first digit on a server error even when initialFocus is disabled", async () => {
    const { rerender } = render(<OtpEntry initialFocus={false} onSubmit={vi.fn()} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.change(inputs[0]!, { target: { value: "1" } })
    fireEvent.change(inputs[1]!, { target: { value: "2" } })
    expect(document.activeElement).toBe(inputs[2])

    rerender(<OtpEntry initialFocus={false} error="Invalid code" onSubmit={vi.fn()} />)

    await waitFor(() => {
      expect(inputs.map((input) => (input as HTMLInputElement).value)).toEqual([
        "",
        "",
        "",
        "",
        "",
        "",
      ])
      expect(document.activeElement).toBe(inputs[0])
    })
  })

  it("marks only the first digit with autofocus in server HTML when initialFocus is enabled", () => {
    const parseInputs = (html: string) =>
      Array.from(new DOMParser().parseFromString(html, "text/html").querySelectorAll("input"))

    const defaultInputs = parseInputs(renderToString(<OtpEntry onSubmit={vi.fn()} />))
    expect(defaultInputs).toHaveLength(6)
    expect(defaultInputs[0]!.hasAttribute("autofocus")).toBe(true)
    expect(defaultInputs.slice(1).every((input) => !input.hasAttribute("autofocus"))).toBe(true)

    const deferredInputs = parseInputs(
      renderToString(<OtpEntry initialFocus={false} onSubmit={vi.fn()} />)
    )
    expect(deferredInputs).toHaveLength(6)
    expect(deferredInputs.every((input) => !input.hasAttribute("autofocus"))).toBe(true)
  })

  it("does not auto-submit the same code again when onSubmit identity changes without a loading render", () => {
    const firstSubmit = vi.fn()
    const secondSubmit = vi.fn()
    const { rerender } = render(<OtpEntry onSubmit={firstSubmit} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "123456" } })
    expect(firstSubmit).toHaveBeenCalledTimes(1)
    expect(firstSubmit).toHaveBeenCalledWith("123456")

    rerender(<OtpEntry onSubmit={secondSubmit} />)
    expect(secondSubmit).not.toHaveBeenCalled()

    fireEvent.change(inputs[5]!, { target: { value: "7" } })
    expect(secondSubmit).toHaveBeenCalledTimes(1)
    expect(secondSubmit).toHaveBeenCalledWith("123457")
  })

  it("keeps a complete code until it can be sent and then sends it once", async () => {
    const onSubmit = vi.fn()
    const { rerender } = render(<OtpEntry />)
    fireEvent.paste(screen.getAllByRole("textbox")[0]!, {
      clipboardData: { getData: () => "123456" },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "mfa.otp.submit" }))
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    rerender(<OtpEntry onSubmit={onSubmit} />)
    rerender(<OtpEntry onSubmit={(code) => onSubmit(code)} />)
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("123456")
  })
})
