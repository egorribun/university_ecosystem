import type { ReactNode } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}|${JSON.stringify(options)}` : key,
  }),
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
      disabled={disabled}
      className={className}
      data-loading={loading ? "true" : "false"}
    >
      {children}
    </button>
  ),
}))

import {
  OtpEntry,
  createEmptyOtpDigits,
  distributeOtpDigits,
  focusOtpInput,
  getOtpDistributionFocusIndex,
  getOtpKeyboardFocusIndex,
  getOtpSingleDigitFocusIndex,
  sanitizeOtpDigits,
  shouldAutoFocusOtp,
  shouldAutoSubmitOtp,
  shouldResetOtpForError,
} from "../OtpEntry"

const inputs = () => screen.getAllByRole("textbox") as HTMLInputElement[]

afterEach(() => vi.restoreAllMocks())

describe("OtpEntry mutation contracts", () => {
  it("keeps OTP sanitizing, distribution and focus boundaries explicit", () => {
    expect(createEmptyOtpDigits()).toEqual(["", "", "", "", "", ""])
    expect(sanitizeOtpDigits("a12-3 4")).toBe("1234")
    expect(sanitizeOtpDigits("---")).toBe("")
    expect(getOtpSingleDigitFocusIndex(0)).toBe(1)
    expect(getOtpSingleDigitFocusIndex(5)).toBeNull()
    expect(getOtpDistributionFocusIndex(0, 6)).toBe(5)
    expect(getOtpDistributionFocusIndex(4, 2)).toBe(5)
    expect(getOtpDistributionFocusIndex(5, 8)).toBe(5)
    expect(distributeOtpDigits(["", "", "", "", "", ""], 0, "123456")).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ])
    expect(distributeOtpDigits(["1", "2", "", "", "", ""], 2, "98")).toEqual([
      "1",
      "2",
      "9",
      "8",
      "",
      "",
    ])
  })

  it("keeps keyboard navigation and effect guards bounded", () => {
    expect(getOtpKeyboardFocusIndex(0, "Backspace", "")).toBeNull()
    expect(getOtpKeyboardFocusIndex(2, "Backspace", "")).toBe(1)
    expect(getOtpKeyboardFocusIndex(2, "Backspace", "7")).toBeNull()
    expect(getOtpKeyboardFocusIndex(0, "ArrowLeft", "")).toBeNull()
    expect(getOtpKeyboardFocusIndex(2, "ArrowLeft", "")).toBe(1)
    expect(getOtpKeyboardFocusIndex(5, "ArrowRight", "")).toBeNull()
    expect(getOtpKeyboardFocusIndex(2, "ArrowRight", "")).toBe(3)
    expect(getOtpKeyboardFocusIndex(2, "Enter", "")).toBeNull()

    expect(shouldResetOtpForError(undefined)).toBe(false)
    expect(shouldResetOtpForError(null)).toBe(false)
    expect(shouldResetOtpForError("invalid")).toBe(true)
    expect(shouldAutoSubmitOtp("12345", false, null, null)).toBe(false)
    expect(shouldAutoSubmitOtp("123456", true, null, null)).toBe(false)
    expect(shouldAutoSubmitOtp("123456", false, "local", null)).toBe(false)
    expect(shouldAutoSubmitOtp("123456", false, null, "server")).toBe(false)
    expect(shouldAutoSubmitOtp("123456", false, null, null)).toBe(true)
    expect(shouldAutoFocusOtp(["", "", "", "", "", ""])).toBe(true)
    expect(shouldAutoFocusOtp(["", "", "", "", "", ""], false)).toBe(false)
    expect(shouldAutoFocusOtp(["1", "", "", "", "", ""])).toBe(false)
  })

  it("fails closed for invalid and not-yet-mounted focus targets", () => {
    const refs: { current: (HTMLInputElement | null)[] } = {
      current: [null, null, null, null, null, null],
    }
    const invalidFocus = vi.fn()

    focusOtpInput(refs, -1)
    focusOtpInput(refs, 6)
    focusOtpInput(refs, 0)
    expect(invalidFocus).not.toHaveBeenCalled()

    refs.current[2] = { focus: invalidFocus } as unknown as HTMLInputElement
    focusOtpInput(refs, 2)
    expect(invalidFocus).toHaveBeenCalledOnce()
  })

  it("never focuses a stray ref outside the six OTP slots", () => {
    const strayFocus = vi.fn()
    const stray = { focus: strayFocus } as unknown as HTMLInputElement
    const refs: { current: (HTMLInputElement | null)[] } = {
      current: [null, null, null, null, null, null, stray, stray],
    }
    refs.current[-1] = stray

    focusOtpInput(refs, -1)
    focusOtpInput(refs, 6)
    focusOtpInput(refs, 7)

    expect(strayFocus).not.toHaveBeenCalled()
  })

  it("never distributes digits past the last OTP slot", () => {
    const distributed = distributeOtpDigits(createEmptyOtpDigits(), 4, "1234")

    expect(distributed).toEqual(["", "", "", "", "1", "2"])
    expect(distributed).toHaveLength(6)
  })

  it("keeps the six indexed fields and their stable keys/labels", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const fields = inputs()

    expect(fields).toHaveLength(6)
    fields.forEach((field, index) => {
      expect(field).toHaveAttribute(
        "aria-label",
        `mfa.otp.digitLabel|${JSON.stringify({
          method: "mfa.otp.methods.totp",
          digit: index + 1,
        })}`
      )
      expect(field).toHaveAttribute("type", "text")
      expect(field).toHaveAttribute("inputmode", "numeric")
      expect(field).toHaveAttribute("maxlength", "1")
      expect(field).toHaveAttribute("aria-invalid", "false")
    })
  })

  it("distributes a multi-digit change from the first field and clamps at the end", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const fields = inputs()

    fireEvent.change(fields[0]!, { target: { value: "12x345678" } })
    expect(fields.map((field) => field.value)).toEqual(["1", "2", "3", "4", "5", "6"])
    expect(document.activeElement).toBe(fields[5])

    fireEvent.change(fields[5]!, { target: { value: "98" } })
    expect(fields.map((field) => field.value)).toEqual(["1", "2", "3", "4", "5", "9"])
    expect(document.activeElement).toBe(fields[5])
  })

  it("keeps keyboard navigation within the six-field bounds", () => {
    render(<OtpEntry onSubmit={vi.fn()} />)
    const fields = inputs()

    act(() => {
      fields[0]!.focus()
    })
    fireEvent.keyDown(fields[0]!, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(fields[0])
    fireEvent.keyDown(fields[0]!, { key: "Backspace" })
    expect(document.activeElement).toBe(fields[0])

    act(() => {
      fields[5]!.focus()
    })
    fireEvent.keyDown(fields[5]!, { key: "ArrowRight" })
    expect(document.activeElement).toBe(fields[5])

    act(() => {
      fields[3]!.focus()
    })
    const left = new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    act(() => {
      fields[3]!.dispatchEvent(left)
    })
    expect(document.activeElement).toBe(fields[2])
    act(() => {
      fields[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    })
    expect(document.activeElement).toBe(fields[3])
  })

  it("distinguishes incomplete, loading, and server-error submit states", async () => {
    const onSubmit = vi.fn()
    const { rerender } = render(<OtpEntry onSubmit={onSubmit} />)
    const fields = inputs()
    const submit = screen.getByRole("button", { name: "mfa.otp.submit" })

    expect(submit).toBeDisabled()
    fireEvent.change(fields[0]!, { target: { value: "1" } })
    expect(submit).toBeDisabled()

    rerender(<OtpEntry onSubmit={onSubmit} loading />)
    expect(inputs().every((field) => field.disabled)).toBe(true)
    const loadingStatus = screen.getByRole("status", { name: "mfa.otp.submitting" })
    expect(loadingStatus.querySelector(".animate-spin")).toHaveClass("motion-reduce:animate-none")
    expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toHaveAttribute(
      "data-loading",
      "true"
    )

    const onErrorClear = vi.fn()
    rerender(
      <OtpEntry
        onSubmit={onSubmit}
        error="invalid"
        initialFocus={false}
        onErrorClear={onErrorClear}
      />
    )
    expect(screen.getByRole("group")).toHaveAttribute("aria-describedby")
    expect(inputs()[0]).toHaveAttribute("aria-invalid", "true")
    expect(screen.getByText("invalid")).toBeInTheDocument()

    fireEvent.paste(inputs()[0]!, { clipboardData: { getData: () => "123456" } })
    expect(onErrorClear).toHaveBeenCalledOnce()
    await Promise.resolve()
    expect(onSubmit).not.toHaveBeenCalled()

    onErrorClear.mockClear()
    fireEvent.change(inputs()[0]!, { target: { value: "9" } })
    expect(onErrorClear).toHaveBeenCalledOnce()
  })

  it("uses exact visual state classes for empty, focused, filled and error digits", async () => {
    const { rerender } = render(<OtpEntry onSubmit={vi.fn()} helperText="hint" />)
    const fields = inputs()

    // Digits use the auth-card field: flat surface, auth radius, 500 weight.
    expect(fields[1]).toHaveClass(
      "w-11",
      "h-12",
      "rounded-xs",
      "border",
      "bg-surface",
      "font-medium",
      "border-(--input-border)",
      "hover:border-(--input-border-hover)",
      "focus:border-border-focus",
      "input-focus-glow",
      "disabled:cursor-not-allowed"
    )
    // One weight utility only: the shared 500 control weight.
    expect(fields[1]!.className.match(/\bfont-[a-z]+/gu)).toEqual(["font-medium"])
    expect(fields[1]!.className).not.toMatch(/blur|scale-|shadow|border-border-subtle/u)
    fireEvent.focus(fields[1]!)
    fireEvent.change(fields[1]!, { target: { value: "7" } })
    fireEvent.focusOut(fields[1]!)
    expect(fields[1]).toHaveClass("border-(--input-border-hover)")
    expect(fields[1]).not.toHaveClass("border-(--input-border)")
    expect(screen.getByText("hint")).toHaveClass("text-xs", "text-text-secondary")
    // The hint keeps the regular weight at full opacity.
    expect(screen.getByText("hint").className).not.toMatch(/\bfont-|opacity-/u)
    // The submit button is the auth card's full-width solid button.
    expect(screen.getByRole("button", { name: "mfa.otp.submit" })).toHaveClass("rounded-xs")

    rerender(<OtpEntry onSubmit={vi.fn()} error="invalid" />)
    await waitFor(() => {
      expect(inputs()[0]).toHaveClass("border-error-text", "focus:border-error-text")
    })
    expect(screen.getByText("invalid")).toHaveClass("text-xs", "font-medium", "text-error-text")
    expect(screen.getByText("invalid").parentElement).not.toHaveClass("animate-bounce")
  })
})
