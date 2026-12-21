import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { RefObject } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ActivityExportButton } from "../ActivityExportButton"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

const { exportMock } = vi.hoisted(() => ({ exportMock: { pdf: vi.fn(), png: vi.fn() } }))

vi.mock("@/utils/activityExport", () => ({
  exportActivityAsPdf: (...args: unknown[]) => exportMock.pdf(...args),
  exportActivityAsPng: (...args: unknown[]) => exportMock.png(...args),
}))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

type ContentRef = RefObject<HTMLDivElement | null>

function renderButton(
  contentRef: ContentRef = { current: document.createElement("div") },
  requestedNamespaces?: string[]
) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const wrap = (ref: ContentRef) => (
    <I18nextProvider i18n={i18n}>
      <ActivityExportButton contentRef={ref} />
    </I18nextProvider>
  )
  const view = render(wrap(contentRef))
  return { ...view, rerenderWith: (ref: ContentRef) => view.rerender(wrap(ref)) }
}

const iconOf = (button: HTMLElement) => button.querySelector("svg")!

beforeEach(() => {
  exportMock.pdf.mockResolvedValue({ success: true })
  exportMock.png.mockResolvedValue({ success: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  exportMock.pdf.mockReset()
  exportMock.png.mockReset()
})

describe("ActivityExportButton texts and icons", () => {
  it("loads the activity namespace and names the trigger and the menu", async () => {
    const requested: string[] = []
    const user = userEvent.setup()
    renderButton(undefined, requested)

    const trigger = screen.getByRole("button", { name: "Export" })
    expect(requested).toContain("activity")
    expect(iconOf(trigger)).toHaveClass("lucide-download")

    await user.click(trigger)
    const menu = screen.getByRole("menu", { name: "Export" })
    expect(menu).toHaveAttribute("tabindex", "-1")
    expect(screen.getByRole("menuitem", { name: "Export as PDF" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: "Export as PNG" })).toBeVisible()
  })

  it("shows a spinner while exporting, then the result with its own icon", async () => {
    let finish: (value: { success: boolean }) => void = () => {}
    exportMock.pdf.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    renderButton()

    await user.click(screen.getByRole("button", { name: "Export" }))
    await user.click(screen.getByRole("menuitem", { name: "Export as PDF" }))
    expect(exportMock.pdf).toHaveBeenCalledWith(expect.any(HTMLDivElement), "Activity")
    const busy = screen.getByRole("button", { name: /^Exporting/ })
    expect(busy).toBeDisabled()
    expect(iconOf(busy)).toHaveClass("lucide-loader-circle", "animate-spin")

    await act(async () => finish({ success: true }))
    const done = await screen.findByRole("button", { name: "Exported!" })
    expect(done).toBeEnabled()
    expect(iconOf(done)).toHaveClass("lucide-check", "text-success-text")
  })

  it("shows the failure with a warning icon", async () => {
    exportMock.png.mockResolvedValueOnce({ success: false })
    const user = userEvent.setup()
    renderButton()

    await user.click(screen.getByRole("button", { name: "Export" }))
    await user.click(screen.getByRole("menuitem", { name: "Export as PNG" }))

    const failed = await screen.findByRole("button", { name: "Export failed" })
    expect(iconOf(failed)).toHaveClass("lucide-circle-alert", "text-error-text")
    expect(screen.getByRole("status")).toHaveTextContent("Export failed")
  })
})

describe("ActivityExportButton behaviour", () => {
  it("can export again once an export has finished", async () => {
    const user = userEvent.setup()
    renderButton()

    for (const expectedCalls of [1, 2]) {
      await user.click(screen.getByRole("button", { name: /^(Export|Exported!)$/ }))
      await user.click(screen.getByRole("menuitem", { name: "Export as PDF" }))
      await waitFor(() => expect(exportMock.pdf).toHaveBeenCalledTimes(expectedCalls))
      await screen.findByRole("button", { name: "Exported!" })
    }
  })

  it("can export again after a failed export", async () => {
    exportMock.pdf.mockRejectedValueOnce(new Error("boom"))
    const user = userEvent.setup()
    renderButton()

    await user.click(screen.getByRole("button", { name: "Export" }))
    await user.click(screen.getByRole("menuitem", { name: "Export as PDF" }))
    await screen.findByRole("button", { name: "Export failed" })

    await user.click(screen.getByRole("button", { name: "Export failed" }))
    await user.click(screen.getByRole("menuitem", { name: "Export as PNG" }))
    await waitFor(() => expect(exportMock.png).toHaveBeenCalledTimes(1))
  })

  it("exports whichever element the content reference points to at that moment", async () => {
    const first = document.createElement("div")
    const second = document.createElement("div")
    const user = userEvent.setup()
    const { rerenderWith } = renderButton({ current: first })

    rerenderWith({ current: second })
    await user.click(screen.getByRole("button", { name: "Export" }))
    await user.click(screen.getByRole("menuitem", { name: "Export as PNG" }))

    // identity, not structural equality: two empty divs are "equal" to the matcher
    expect(exportMock.png.mock.calls[0]![0]).toBe(second)
  })

  it("does nothing when there is no content to export", async () => {
    const user = userEvent.setup()
    renderButton({ current: null })

    await user.click(screen.getByRole("button", { name: "Export" }))
    await user.click(screen.getByRole("menuitem", { name: "Export as PDF" }))

    expect(exportMock.pdf).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Export" })).toBeEnabled()
  })

  it("keeps a newer result for its full time when an older result expires", async () => {
    vi.useFakeTimers()
    exportMock.png.mockResolvedValueOnce({ success: false })
    renderButton()

    fireEvent.click(screen.getByRole("button", { name: "Export" }))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Export as PDF" }))
    })
    expect(screen.getByRole("status")).toHaveTextContent("Exported!")

    act(() => vi.advanceTimersByTime(2000))
    fireEvent.click(screen.getByRole("button", { name: "Exported!" }))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Export as PNG" }))
    })
    expect(screen.getByRole("status")).toHaveTextContent("Export failed")

    // the first result's three seconds are over, the second one's are not
    act(() => vi.advanceTimersByTime(1500))
    expect(screen.getByRole("status")).toHaveTextContent("Export failed")

    act(() => vi.advanceTimersByTime(1500))
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })

  it("listens for outside clicks only while the menu is open", async () => {
    const live = new Set<EventListenerOrEventListenerObject>()
    const add = document.addEventListener.bind(document)
    const remove = document.removeEventListener.bind(document)
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "mousedown") live.add(listener)
      add(type, listener, options)
    })
    vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
      if (type === "mousedown") live.delete(listener)
      remove(type, listener, options)
    })
    const user = userEvent.setup()
    renderButton()
    expect(live.size).toBe(0)

    await user.click(screen.getByRole("button", { name: "Export" }))
    expect(live.size).toBe(1)

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).toBeNull()
    expect(live.size).toBe(0)
  })

  it("stops listening for outside clicks when it unmounts with the menu open", async () => {
    const live = new Set<EventListenerOrEventListenerObject>()
    const add = document.addEventListener.bind(document)
    const remove = document.removeEventListener.bind(document)
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "mousedown") live.add(listener)
      add(type, listener, options)
    })
    vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
      if (type === "mousedown") live.delete(listener)
      remove(type, listener, options)
    })
    const user = userEvent.setup()
    const { unmount } = renderButton()

    await user.click(screen.getByRole("button", { name: "Export" }))
    expect(live.size).toBe(1)
    unmount()
    expect(live.size).toBe(0)
  })
})

describe("ActivityExportButton keyboard", () => {
  // A dialog around the button listens for keys on the document; Escape on the menu must not reach it.
  const documentKeyDown = vi.fn()

  beforeEach(() => {
    documentKeyDown.mockClear()
    document.addEventListener("keydown", documentKeyDown)
  })

  afterEach(() => {
    document.removeEventListener("keydown", documentKeyDown)
  })

  async function openMenu() {
    const user = userEvent.setup()
    render(
      <I18nextProvider i18n={createLazyI18n({ activity: enActivity }, { language: "en" })}>
        <ActivityExportButton contentRef={{ current: document.createElement("div") }} />
      </I18nextProvider>
    )
    await user.click(screen.getByRole("button", { name: "Export" }))
    return { menu: screen.getByRole("menu"), parentKeyDown: documentKeyDown }
  }

  it("keeps Escape to itself so an enclosing dialog stays open", async () => {
    const { menu, parentKeyDown } = await openMenu()
    parentKeyDown.mockClear()

    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    act(() => {
      menu.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it.each(["ArrowDown", "ArrowUp"])("stops the page from scrolling on %s", async (key) => {
    const { menu } = await openMenu()

    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    act(() => {
      menu.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
  })

  it("leaves other keys to the browser", async () => {
    const { menu } = await openMenu()

    const event = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true })
    act(() => {
      menu.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(false)
    expect(screen.getByRole("menu")).toBeVisible()
  })
})
