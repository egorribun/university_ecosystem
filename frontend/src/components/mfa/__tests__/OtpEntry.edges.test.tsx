import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { OtpEntry } from "../OtpEntry"

describe("OtpEntry auto-submit attempt tracking", () => {
  it("skips re-submitting after loading ends until the code changes", async () => {
    const onSubmit = vi.fn()
    const { rerender } = render(<OtpEntry onSubmit={onSubmit} loading={false} />)
    const inputs = screen.getAllByRole("textbox")

    fireEvent.paste(inputs[0]!, { clipboardData: { getData: () => "123456" } })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith("123456"))

    // An attempt finishes with no error and the digits still in place.
    rerender(<OtpEntry onSubmit={onSubmit} loading />)
    rerender(<OtpEntry onSubmit={onSubmit} loading={false} />)
    await Promise.resolve()
    expect(inputs[5]).toHaveValue("6")
    expect(onSubmit).toHaveBeenCalledOnce()

    // Editing a digit starts a fresh attempt for the new code.
    fireEvent.change(inputs[5]!, { target: { value: "7" } })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith("123457")
  })
})
