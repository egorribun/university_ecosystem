import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count === undefined ? key : `${key}:${options.count}`,
  }),
}))

import { RecoveryCodesSection } from "../RecoveryCodesSection"

const CODES = ["AAAA-BBBB-CCCC-DDDD", "1111-2222-3333-4444"]

const baseProps = {
  setSnackbar: vi.fn(),
  codes: null as string[] | null,
  codesLeft: 0,
  busy: false,
  identityPending: false,
  error: null as string | null,
  onGenerate: vi.fn(),
  onDismiss: vi.fn(),
}

const open = async () => {
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "settings:security.recovery.title" }))
}

beforeEach(() => {
  baseProps.setSnackbar.mockReset()
  baseProps.onGenerate.mockReset()
  baseProps.onDismiss.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("RecoveryCodesSection", () => {
  it("offers to generate the first set when none is left", async () => {
    render(<RecoveryCodesSection {...baseProps} />)
    await open()

    expect(screen.getByTestId("recovery-codes-left")).toHaveTextContent(
      "settings:security.recovery.left:0"
    )
    expect(screen.getByText("settings:security.recovery.replacesOld")).toBeInTheDocument()
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "settings:security.recovery.generate" }))
    expect(baseProps.onGenerate).toHaveBeenCalledTimes(1)
  })

  it("offers to replace the set while unused codes are left", async () => {
    render(<RecoveryCodesSection {...baseProps} codesLeft={7} />)
    await open()

    expect(screen.getByTestId("recovery-codes-left")).toHaveTextContent(
      "settings:security.recovery.left:7"
    )
    expect(
      screen.getByRole("button", { name: "settings:security.recovery.regenerate" })
    ).toBeEnabled()
  })

  it.each([
    ["a request is running", { busy: true }],
    ["the account identity is not confirmed", { identityPending: true }],
  ])("blocks generating while %s", (_label, overrides) => {
    render(<RecoveryCodesSection {...baseProps} {...overrides} />)

    // The collapsed panel keeps its content in the document.
    expect(
      screen.getByRole("button", { name: "settings:security.recovery.generate", hidden: true })
    ).toBeDisabled()
  })

  it("shows a failed request", async () => {
    render(<RecoveryCodesSection {...baseProps} error="Too many requests" />)
    await open()

    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests")
  })

  it("shows the new codes once, with a warning, and hides the request error", async () => {
    render(<RecoveryCodesSection {...baseProps} codes={CODES} error="old error" />)
    await open()

    expect(screen.getByRole("list", { name: "settings:security.recovery.title" })).toBeVisible()
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(CODES)
    expect(screen.getByRole("status")).toHaveTextContent("settings:security.recovery.saveNow")
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByText("old error")).toBeNull()
    expect(screen.queryByTestId("recovery-codes-left")).toBeNull()
  })

  it("moves focus to the new codes when they replace the generate button", async () => {
    const { rerender } = render(<RecoveryCodesSection {...baseProps} />)
    await open()
    expect(
      screen.getByRole("button", { name: "settings:security.recovery.generate" })
    ).toBeVisible()

    rerender(<RecoveryCodesSection {...baseProps} codes={CODES} />)

    expect(screen.getByRole("group", { name: "settings:security.recovery.title" })).toHaveFocus()
  })

  it("copies the codes, one per line", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    render(<RecoveryCodesSection {...baseProps} codes={CODES} />)
    await open()
    // user-event installs its own clipboard on setup, so the stub comes after.
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })

    fireEvent.click(screen.getByRole("button", { name: "settings:security.recovery.copy" }))

    await waitFor(() =>
      expect(baseProps.setSnackbar).toHaveBeenCalledWith({
        text: "settings:security.recovery.snackbar.copied",
        severity: "success",
      })
    )
    expect(writeText).toHaveBeenCalledWith(CODES.join("\n"))
  })

  it("reports a clipboard that refuses the codes", async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"))
    render(<RecoveryCodesSection {...baseProps} codes={CODES} />)
    await open()
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })

    fireEvent.click(screen.getByRole("button", { name: "settings:security.recovery.copy" }))

    await waitFor(() =>
      expect(baseProps.setSnackbar).toHaveBeenCalledWith({
        text: "settings:security.recovery.snackbar.copyFailed",
        severity: "error",
      })
    )
  })

  it("downloads the codes as a text file and releases the temporary URL", async () => {
    const createObjectURL = vi.fn(() => "blob:codes")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }))
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    render(<RecoveryCodesSection {...baseProps} codes={CODES} />)
    await open()

    fireEvent.click(screen.getByRole("button", { name: "settings:security.recovery.download" }))

    const blob = (createObjectURL.mock.calls[0] as unknown as [Blob])[0]
    expect(await blob.text()).toBe(`${CODES.join("\n")}\n`)
    expect(click).toHaveBeenCalledTimes(1)
    expect(click.mock.contexts[0]).toMatchObject({ download: "recovery-codes.txt" })
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:codes")
  })

  it("lets the user confirm the codes are saved", async () => {
    render(<RecoveryCodesSection {...baseProps} codes={CODES} />)
    await open()

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.done" }))

    expect(baseProps.onDismiss).toHaveBeenCalledTimes(1)
  })
})
