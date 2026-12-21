import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const translationMode = vi.hoisted(() => ({ emptyCopyLabel: false }))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { label?: string }) => {
      if (translationMode.emptyCopyLabel && key === "mfa.totp.copySecret") return null
      return options?.label ? `${key}:${options.label}` : key
    },
  }),
}))

vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({
    value,
    size,
    includeMargin,
    bgColor,
    fgColor,
  }: {
    value: string
    size: number
    includeMargin?: boolean
    bgColor?: string
    fgColor?: string
  }) => (
    <svg
      data-testid="qr-code"
      data-value={value}
      data-size={size}
      data-margin={includeMargin ? "true" : "false"}
      data-bg={bgColor}
      data-fg={fgColor}
    />
  ),
}))

import { TotpQrDisplay } from "../TotpQrDisplay"

afterEach(async () => {
  try {
    await act(async () => {
      await vi.dynamicImportSettled()
    })
  } finally {
    try {
      cleanup()
    } finally {
      vi.unstubAllGlobals()
      if (vi.isFakeTimers()) vi.clearAllTimers()
      vi.useRealTimers()
      translationMode.emptyCopyLabel = false
    }
  }
})

describe("TotpQrDisplay", () => {
  it("normalizes the secret, renders the label, and copies it with feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })

    render(
      <TotpQrDisplay
        otpauthUrl="otpauth://totp/Campus"
        secret=" ab cd 12 "
        label="student@example.com"
      />
    )

    expect(screen.getByText("mfa.totp.accountLabel:student@example.com")).toBeInTheDocument()
    expect(screen.getByLabelText("mfa.totp.qrAriaLabel")).toBeInTheDocument()
    expect(screen.getByDisplayValue("ABCD12")).toBeInTheDocument()
    expect(screen.getByLabelText("mfa.totp.qrAriaLabel")).toHaveClass("min-h-56")

    const qr = await screen.findByTestId("qr-code")
    expect(qr).toHaveAttribute("data-value", "otpauth://totp/Campus")
    expect(qr).toHaveAttribute("data-size", "192")
    expect(qr).toHaveAttribute("data-margin", "true")
    expect(qr).toHaveAttribute("data-bg", "#FFFFFF")
    expect(qr).toHaveAttribute("data-fg", "#0F172A")

    vi.useFakeTimers()
    const button = screen.getByRole("button", { name: "mfa.totp.copySecret" })
    fireEvent.mouseEnter(button)
    expect(screen.getByText("mfa.totp.copySecret")).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith("ABCD12")
    expect(button).toHaveClass("text-success-text")
    expect(screen.getByText("mfa.totp.copied")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(button).not.toHaveClass("text-success-text")
    fireEvent.mouseLeave(button)
    expect(screen.queryByText("mfa.totp.copySecret")).not.toBeInTheDocument()
  })

  it("clears copied state when the clipboard rejects and supports an absent label", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"))
    vi.stubGlobal("navigator", { clipboard: { writeText } })

    render(<TotpQrDisplay otpauthUrl="otpauth://totp/NoLabel" secret="xy z" label={null} />)

    expect(screen.queryByText(/mfa\.totp\.accountLabel/)).not.toBeInTheDocument()
    const button = screen.getByRole("button", { name: "mfa.totp.copySecret" })
    fireEvent.click(button)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("XYZ"))
    expect(button).not.toHaveClass("text-success-text")
  })

  it("removes consecutive whitespace and refreshes the copy callback when the secret changes", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const { rerender } = render(
      <TotpQrDisplay otpauthUrl="otpauth://totp/First" secret={"a  \n\t b"} label="" />
    )

    expect(screen.getByDisplayValue("AB")).toBeInTheDocument()
    expect(screen.queryByText(/mfa\.totp\.accountLabel/)).not.toBeInTheDocument()
    rerender(
      <TotpQrDisplay
        otpauthUrl="otpauth://totp/Second"
        secret={"x y" /* pragma: allowlist secret */}
      />
    )
    expect(screen.getByDisplayValue("XY")).toBeInTheDocument()

    vi.useFakeTimers()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith("XY")
  })

  it("recovers from a clipboard failure after a successful copy", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard denied"))
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    render(<TotpQrDisplay otpauthUrl="otpauth://totp/Retry" secret="secret" />)
    vi.useFakeTimers()
    const button = screen.getByRole("button", { name: "mfa.totp.copySecret" })

    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })
    expect(button).toHaveClass("text-success-text")

    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })
    expect(button).not.toHaveClass("text-success-text")
  })

  it("keeps the copy button usable when the translation is missing", () => {
    translationMode.emptyCopyLabel = true
    render(<TotpQrDisplay otpauthUrl="otpauth://totp/Missing" secret="secret" />)

    expect(document.querySelector("button")).toHaveAttribute("aria-label", "")
  })

  it("does not show the copied tooltip before the first interaction", () => {
    render(<TotpQrDisplay otpauthUrl="otpauth://totp/Initial" secret="secret" />)

    expect(screen.queryByText("mfa.totp.copySecret")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "mfa.totp.copySecret" })).toHaveClass("text-brand")
  })

  it("shows and hides the copy tooltip on keyboard focus and blur", () => {
    render(<TotpQrDisplay otpauthUrl="otpauth://totp/Focus" secret="secret" />)

    const button = screen.getByRole("button", { name: "mfa.totp.copySecret" })
    fireEvent.focus(button)
    expect(screen.getByText("mfa.totp.copySecret")).toBeInTheDocument()

    fireEvent.blur(button)
    expect(screen.queryByText("mfa.totp.copySecret")).not.toBeInTheDocument()
  })

  it("renders the translated scan heading and manual instructions", () => {
    render(
      <TotpQrDisplay
        otpauthUrl="otpauth://totp/Accessible"
        secret="secret"
        label="student@example.com"
      />
    )

    expect(screen.getByRole("heading", { name: "mfa.totp.scanHeading" })).toBeInTheDocument()
    expect(screen.getByText("mfa.totp.instructions")).toBeInTheDocument()
    expect(screen.getByLabelText("mfa.totp.manualHeading")).toHaveValue("SECRET")
  })
})

describe("TotpQrDisplay live announcements", () => {
  it("announces localized copy feedback without exposing the secret", async () => {
    const { LiveRegionProvider } = await import("@/components/ui/LiveRegionProvider")
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard denied"))
      .mockResolvedValueOnce(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const { unmount } = render(
      <LiveRegionProvider>
        <TotpQrDisplay otpauthUrl="otpauth://totp/Announcement" secret="xy z" />
      </LiveRegionProvider>
    )
    try {
      await screen.findByTestId("qr-code")
      const status = screen.getByRole("status")
      const manualCode = screen.getByLabelText("mfa.totp.manualHeading") as HTMLInputElement
      expect(status).toHaveAttribute("aria-live", "polite")
      expect(status).toHaveAttribute("aria-atomic", "true")
      expect(status.textContent).toBe("")
      vi.useFakeTimers()
      const button = screen.getByRole("button", { name: "mfa.totp.copySecret" })
      await act(async () => {
        fireEvent.click(button)
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledWith(manualCode.value)
      expect(status.textContent).toBe("mfa.totp.copied")
      expect(status.textContent).not.toContain(manualCode.value)
      expect(screen.getByRole("alert").textContent).not.toContain(manualCode.value)

      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(status.textContent).toBe("")
      await act(async () => {
        fireEvent.click(button)
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledTimes(2)
      expect(status.textContent).toBe("mfa.totp.copyFailed")
      expect(status.textContent).not.toContain(manualCode.value)
      expect(screen.getByRole("alert").textContent).not.toContain(manualCode.value)

      await act(async () => {
        fireEvent.click(button)
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledTimes(3)
      expect(status.textContent).toBe("mfa.totp.copied")
      expect(screen.queryByText("mfa.totp.copyFailed")).not.toBeInTheDocument()
    } finally {
      if (vi.isFakeTimers()) {
        act(() => {
          vi.advanceTimersByTime(3000)
        })
      }
      unmount()
    }
  })
})

describe("TotpQrDisplay copy feedback lifecycle", () => {
  it("keeps feedback for the full interval after the latest successful copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const { unmount } = render(
      <TotpQrDisplay otpauthUrl="otpauth://totp/Feedback" secret={String(123)} />
    )
    try {
      await screen.findByTestId("qr-code")
      vi.useFakeTimers()
      const button = screen.getByRole("button", { name: "mfa.totp.copySecret" })
      const copy = async () => {
        await act(async () => {
          fireEvent.click(button)
          await Promise.resolve()
        })
      }
      await copy()
      act(() => vi.advanceTimersByTime(2000))
      await copy()
      expect(writeText).toHaveBeenCalledTimes(2)
      expect(button).toHaveClass("text-success-text")

      act(() => vi.advanceTimersByTime(500))
      expect(button).toHaveClass("text-success-text")
      act(() => vi.advanceTimersByTime(1999))
      expect(button).toHaveClass("text-success-text")
      act(() => vi.advanceTimersByTime(1))
      expect(button).not.toHaveClass("text-success-text")
    } finally {
      unmount()
    }
  })

  it("releases its pending feedback timer on unmount", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const { unmount } = render(
      <TotpQrDisplay otpauthUrl="otpauth://totp/Cleanup" secret={String(123)} />
    )
    try {
      await screen.findByTestId("qr-code")
      vi.useFakeTimers()
      const beforeCopy = vi.getTimerCount()
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(beforeCopy + 1)

      unmount()

      expect(vi.getTimerCount()).toBe(beforeCopy)
    } finally {
      unmount()
    }
  })
})

it("does not start copy feedback after an unmounted clipboard request completes", async () => {
  let finishCopy!: () => void
  const writeText = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishCopy = resolve
      })
  )
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const { unmount } = render(
    <TotpQrDisplay otpauthUrl="otpauth://totp/Pending" secret={String(123)} />
  )
  try {
    await screen.findByTestId("qr-code")
    vi.useFakeTimers()
    const beforeCopy = vi.getTimerCount()
    fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
    expect(writeText).toHaveBeenCalledOnce()
    unmount()

    await act(async () => {
      finishCopy()
      await Promise.resolve()
    })

    expect(vi.getTimerCount()).toBe(beforeCopy)
  } finally {
    unmount()
  }
})

it("ignores a clipboard rejection that settles after unmount", async () => {
  let failCopy!: (error: Error) => void
  const writeText = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        failCopy = reject
      })
  )
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
  const { unmount } = render(
    <TotpQrDisplay otpauthUrl="otpauth://totp/Rejected" secret={String(123)} />
  )
  try {
    await screen.findByTestId("qr-code")
    fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
    expect(writeText).toHaveBeenCalledOnce()
    unmount()
    clearTimeoutSpy.mockClear()

    await act(async () => {
      failCopy(new Error("clipboard denied"))
      await Promise.resolve()
    })

    expect(clearTimeoutSpy).not.toHaveBeenCalled()
  } finally {
    unmount()
  }
})

it("does not announce a clipboard failure that settles after the display is gone", async () => {
  const { LiveRegionProvider } = await import("@/components/ui/LiveRegionProvider")
  let failCopy!: (error: Error) => void
  const writeText = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        failCopy = reject
      })
  )
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const Host = ({ show }: { show: boolean }) => (
    <LiveRegionProvider>
      {show ? <TotpQrDisplay otpauthUrl="otpauth://totp/Gone" secret={String(123)} /> : null}
    </LiveRegionProvider>
  )
  const { rerender } = render(<Host show />)
  await screen.findByTestId("qr-code")
  fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
  expect(writeText).toHaveBeenCalledOnce()
  rerender(<Host show={false} />)

  await act(async () => {
    failCopy(new Error("clipboard denied"))
    await Promise.resolve()
  })

  expect(screen.getByRole("status").textContent).toBe("")
})

it("shows no copy failure before the first copy attempt", async () => {
  render(<TotpQrDisplay otpauthUrl="otpauth://totp/Fresh" secret={String(123)} />)
  await screen.findByTestId("qr-code")

  expect(screen.queryByText("mfa.totp.copyFailed")).not.toBeInTheDocument()
})

it("shows a manual-copy fallback when the clipboard is unavailable", async () => {
  vi.stubGlobal("navigator", {})
  render(<TotpQrDisplay otpauthUrl="otpauth://totp/Fallback" secret={String(123)} />)

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
  })

  expect(screen.getByText("mfa.totp.copyFailed")).toBeVisible()
  expect(screen.getByLabelText("mfa.totp.manualHeading")).toHaveValue(String(123))
})

it("does not show a copy failure message before a copy attempt", async () => {
  render(<TotpQrDisplay otpauthUrl="otpauth://totp/Initial" secret={String(123)} />)
  await screen.findByTestId("qr-code")

  expect(screen.queryByText("mfa.totp.copyFailed")).not.toBeInTheDocument()
})

it("does not announce a copy failure to the live region after unmount", async () => {
  const { LiveRegionProvider } = await import("@/components/ui/LiveRegionProvider")
  let failCopy!: (error: Error) => void
  const writeText = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        failCopy = reject
      })
  )
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const { rerender } = render(
    <LiveRegionProvider>
      <TotpQrDisplay otpauthUrl="otpauth://totp/AnnounceGuard" secret={String(123)} />
    </LiveRegionProvider>
  )
  await screen.findByTestId("qr-code")
  fireEvent.click(screen.getByRole("button", { name: "mfa.totp.copySecret" }))
  expect(writeText).toHaveBeenCalledOnce()

  rerender(<LiveRegionProvider>{null}</LiveRegionProvider>)

  await act(async () => {
    failCopy(new Error("clipboard denied"))
    await Promise.resolve()
  })

  expect(screen.getByRole("status").textContent).toBe("")
  expect(screen.queryByText("mfa.totp.copyFailed")).not.toBeInTheDocument()
})
