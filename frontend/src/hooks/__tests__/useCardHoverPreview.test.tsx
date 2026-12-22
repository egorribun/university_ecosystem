import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const media = vi.hoisted(() => ({ matches: true, queries: [] as string[] }))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    media.queries.push(query)
    return media.matches
  },
}))

import { CardHoverPreview } from "@/components/ui/CardHoverPreview"
import {
  CARD_PREVIEW_DELAY,
  CARD_PREVIEW_HOVER_QUERY,
  readClippedCardFields,
  useCardHoverPreview,
  type CardClipField,
} from "@/hooks/useCardHoverPreview"

const alwaysContent = () => true

function PreviewCard({
  disabled = false,
  hasContent = alwaysContent,
}: {
  disabled?: boolean
  hasContent?: (clipped: readonly CardClipField[]) => boolean
}) {
  const preview = useCardHoverPreview({ disabled, hasContent })
  return (
    <>
      <article {...preview.cardProps} data-testid="card">
        <a href="/news/1" {...preview.triggerProps}>
          Card title
        </a>
        <p data-card-clip="excerpt">Excerpt</p>
        <button type="button">Like</button>
      </article>
      <CardHoverPreview preview={preview}>
        <span data-testid="clipped">{preview.clipped.join(",")}</span>
      </CardHoverPreview>
    </>
  )
}

const link = () => screen.getByRole("link", { name: "Card title" })
// The panel stays visibility:hidden until Floating UI has placed it.
const preview = () => screen.queryByTestId("card-hover-preview")

beforeEach(() => {
  media.matches = true
  media.queries.length = 0
})

afterEach(() => {
  vi.useRealTimers()
  for (const dialog of document.querySelectorAll("[data-test-modal]")) dialog.remove()
})

// Any modal dialog of the page, as Dialog, ConfirmDialog or the story viewer mount it.
function mountModal(ariaModal = "true") {
  const dialog = document.createElement("div")
  dialog.dataset.testModal = ""
  dialog.setAttribute("role", "dialog")
  dialog.setAttribute("aria-modal", ariaModal)
  document.body.append(dialog)
  return dialog
}

describe("useCardHoverPreview — open and close", () => {
  it("opens on hover only after the intent delay and closes after leaving", () => {
    vi.useFakeTimers()
    render(<PreviewCard />)

    fireEvent.mouseEnter(link())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open - 1)
    })
    expect(preview()).toBeNull()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(preview()).toBeInTheDocument()

    fireEvent.mouseLeave(link(), { clientX: 0, clientY: 0 })
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.close)
    })
    expect(preview()).toBeNull()
  })

  it("stays open while the pointer moves onto the preview (hoverable content)", () => {
    vi.useFakeTimers()
    render(<PreviewCard />)
    fireEvent.mouseEnter(link())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open)
    })
    const panel = preview()!

    fireEvent.mouseLeave(link(), { clientX: 10, clientY: 10, relatedTarget: panel })
    fireEvent.mouseMove(panel, { clientX: 10, clientY: 5 })
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.close * 3)
    })
    expect(preview()).toBeInTheDocument()
  })

  it("does not open when the pointer leaves before the intent delay", () => {
    vi.useFakeTimers()
    render(<PreviewCard />)

    fireEvent.mouseEnter(link())
    fireEvent.mouseLeave(link(), { clientX: 0, clientY: 0 })
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open * 2)
    })
    expect(preview()).toBeNull()
  })

  it("opens at once on keyboard focus, describes the link and closes on Escape", () => {
    render(<PreviewCard />)

    act(() => {
      link().focus()
    })
    const tooltip = screen.getByRole("tooltip", { hidden: true })
    expect(tooltip).toBe(preview())
    expect(link()).toHaveAttribute("aria-describedby", tooltip.id)
    expect(tooltip.id).not.toBe("")

    fireEvent.keyDown(document, { key: "Escape" })
    expect(preview()).toBeNull()
    expect(link()).not.toHaveAttribute("aria-describedby")
  })

  it("closes when focus leaves the link", async () => {
    render(<PreviewCard />)

    act(() => {
      link().focus()
    })
    expect(preview()).toBeInTheDocument()

    act(() => {
      screen.getByRole("button", { name: "Like" }).focus()
    })
    await waitFor(() => expect(preview()).toBeNull())
  })

  it("closes when the card is pressed", () => {
    render(<PreviewCard />)
    act(() => {
      link().focus()
    })

    fireEvent.pointerDown(link())
    expect(preview()).toBeNull()
  })

  it("never opens without a hovering fine pointer (touch devices)", () => {
    vi.useFakeTimers()
    media.matches = false
    render(<PreviewCard />)

    fireEvent.mouseEnter(link())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open * 2)
    })
    act(() => {
      link().focus()
    })

    expect(media.queries).toContain(CARD_PREVIEW_HOVER_QUERY)
    expect(preview()).toBeNull()
  })

  it("drops an open preview when the card becomes disabled and keeps it closed afterwards", () => {
    const { rerender } = render(<PreviewCard />)
    act(() => {
      link().focus()
    })
    expect(preview()).toBeInTheDocument()

    rerender(<PreviewCard disabled />)
    expect(preview()).toBeNull()

    rerender(<PreviewCard />)
    expect(preview()).toBeNull()
  })
})

describe("useCardHoverPreview — nothing to show", () => {
  it("does not open an empty preview on focus or hover and never describes the link", () => {
    vi.useFakeTimers()
    const hasContent = vi.fn(() => false)
    render(<PreviewCard hasContent={hasContent} />)

    act(() => {
      link().focus()
    })
    fireEvent.mouseEnter(link())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open * 2)
    })

    // Asked with what the card clips at that moment (JSDOM lays nothing out).
    expect(hasContent).toHaveBeenCalledWith(["excerpt"])
    expect(preview()).toBeNull()
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull()
    expect(link()).not.toHaveAttribute("aria-describedby")
  })

  it("opens once the card has something to add", () => {
    const { rerender } = render(<PreviewCard hasContent={() => false} />)
    act(() => {
      link().focus()
    })
    expect(preview()).toBeNull()

    rerender(<PreviewCard hasContent={(clipped) => clipped.includes("excerpt")} />)
    act(() => {
      link().blur()
    })
    act(() => {
      link().focus()
    })
    expect(preview()).toBeInTheDocument()
    expect(link()).toHaveAttribute("aria-describedby", preview()!.id)
  })
})

describe("useCardHoverPreview — modal dialogs", () => {
  it("does not open while a modal dialog is open", () => {
    mountModal()
    render(<PreviewCard />)

    act(() => {
      link().focus()
    })

    expect(preview()).toBeNull()
    expect(link()).not.toHaveAttribute("aria-describedby")
  })

  it("closes an open preview when a modal dialog is mounted", async () => {
    render(<PreviewCard />)
    act(() => {
      link().focus()
    })
    expect(preview()).toBeInTheDocument()

    act(() => {
      mountModal()
    })

    await waitFor(() => expect(preview()).toBeNull())
    expect(link()).not.toHaveAttribute("aria-describedby")
  })

  it("closes an open preview when a mounted dialog becomes modal", async () => {
    const dialog = mountModal("false")
    render(<PreviewCard />)
    act(() => {
      link().focus()
    })
    expect(preview()).toBeInTheDocument()

    act(() => {
      dialog.setAttribute("aria-modal", "true")
    })

    await waitFor(() => expect(preview()).toBeNull())
  })

  it("stays open through page updates that open no modal and stops watching once closed", async () => {
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect")
    try {
      render(<PreviewCard />)
      act(() => {
        link().focus()
      })

      act(() => {
        mountModal("false")
        document.body.append(document.createElement("p"))
      })
      // Let the observer deliver its records before checking.
      await act(async () => undefined)
      expect(preview()).toBeInTheDocument()

      fireEvent.keyDown(document, { key: "Escape" })
      expect(preview()).toBeNull()
      expect(disconnect).toHaveBeenCalled()
    } finally {
      disconnect.mockRestore()
      for (const extra of document.body.querySelectorAll(":scope > p")) extra.remove()
    }
  })

  it("does not observe document.body for modal dialogs while the preview is closed", () => {
    const NativeMutationObserver = globalThis.MutationObserver
    const observations: Array<{ target: Node; options?: MutationObserverInit }> = []
    class RecordingMutationObserver extends NativeMutationObserver {
      observe(target: Node, options?: MutationObserverInit) {
        observations.push({ target, options })
        super.observe(target, options)
      }
    }
    vi.stubGlobal("MutationObserver", RecordingMutationObserver)
    const modalBodyObservations = () =>
      observations.filter(
        (entry) =>
          entry.target === document.body && entry.options?.attributeFilter?.includes("aria-modal")
      )
    try {
      render(<PreviewCard />)
      expect(preview()).toBeNull()
      expect(modalBodyObservations()).toHaveLength(0)

      act(() => {
        link().focus()
      })
      expect(preview()).toBeInTheDocument()
      expect(modalBodyObservations()).toHaveLength(1)

      fireEvent.keyDown(document, { key: "Escape" })
      expect(preview()).toBeNull()
      expect(modalBodyObservations()).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("CardHoverPreview — placement", () => {
  it("renders in a body portal on the popover layer, visible once positioned", async () => {
    render(<PreviewCard />)
    act(() => {
      link().focus()
    })

    const tooltip = screen.getByRole("tooltip", { hidden: true })
    expect(screen.getByTestId("card")).not.toContainElement(tooltip)
    expect(document.body).toContainElement(tooltip)
    // Below modals (z-modal) and toasts (z-toast), above the sticky page chrome.
    expect(tooltip).toHaveClass("z-popover", "css-scale-in")
    expect(tooltip).not.toHaveClass("z-tooltip")
    expect(tooltip.style.position).toBe("fixed")
    // top/left positioning keeps the entrance transform free for the motion class.
    expect(tooltip.style.transform).toBe("")
    await waitFor(() => expect(tooltip.style.visibility).toBe(""))
  })
})

describe("CardHoverPreview — collision padding", () => {
  it("keeps 8px between the panel and the viewport edge by flipping and shifting", async () => {
    const viewport = { width: 1200, height: 800 }
    const widthDescriptor = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth")
    const heightDescriptor = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "clientHeight"
    )
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: viewport.width,
    })
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: viewport.height,
    })
    // Layout does not exist in jsdom: the panel measures 300 x 80.
    const panelWidth = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300)
    const panelHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(80)
    try {
      render(<PreviewCard />)
      // The card hugs the left edge and leaves 2px above the panel's top-side spot
      // (90 - 8 offset - 80 = 2): a flush spot unless the 8px padding is kept.
      screen.getByTestId("card").getBoundingClientRect = () => new DOMRect(0, 90, 300, 240)
      act(() => {
        link().focus()
      })

      const panel = await screen.findByRole("tooltip", { hidden: true })
      await waitFor(() => expect(panel.style.visibility).toBe(""))
      // Flipped below the card (90 + 240 + 8 offset) and shifted off the left edge.
      expect(panel.style.top).toBe("338px")
      expect(panel.style.left).toBe("8px")
    } finally {
      panelWidth.mockRestore()
      panelHeight.mockRestore()
      if (widthDescriptor) {
        Object.defineProperty(document.documentElement, "clientWidth", widthDescriptor)
      } else {
        Reflect.deleteProperty(document.documentElement, "clientWidth")
      }
      if (heightDescriptor) {
        Object.defineProperty(document.documentElement, "clientHeight", heightDescriptor)
      } else {
        Reflect.deleteProperty(document.documentElement, "clientHeight")
      }
    }
  })
})

describe("readClippedCardFields", () => {
  const field = (
    name: string,
    box: { rects: number; scrollHeight?: number; clientHeight?: number; scrollWidth?: number }
  ) => {
    const element = document.createElement("span")
    element.dataset.cardClip = name
    element.getClientRects = () =>
      Array.from({ length: box.rects }, () => new DOMRect()) as unknown as DOMRectList
    for (const [key, value] of Object.entries({
      scrollHeight: box.scrollHeight ?? 20,
      clientHeight: box.clientHeight ?? 20,
      scrollWidth: box.scrollWidth ?? 100,
      clientWidth: 100,
    })) {
      Object.defineProperty(element, key, { configurable: true, value })
    }
    return element
  }

  it("lists hidden, clamped and truncated texts but not texts the card shows in full", () => {
    const card = document.createElement("article")
    card.append(
      field("excerpt", { rects: 0 }),
      field("description", { rects: 1, scrollHeight: 60, clientHeight: 40 }),
      field("location", { rects: 1, scrollWidth: 180 }),
      field("speaker", { rects: 1 })
    )

    expect(readClippedCardFields(card)).toEqual(["excerpt", "description", "location"])
  })

  it("ignores one-pixel rounding differences and a missing card", () => {
    const card = document.createElement("article")
    card.append(
      field("description", { rects: 1, scrollHeight: 41, clientHeight: 40 }),
      field("location", { rects: 1, scrollWidth: 101 })
    )

    expect(readClippedCardFields(card)).toEqual([])
    expect(readClippedCardFields(null)).toEqual([])
  })

  it("measures the card when the preview opens", () => {
    render(<PreviewCard />)
    act(() => {
      link().focus()
    })

    // JSDOM lays nothing out, so the excerpt counts as hidden.
    expect(screen.getByTestId("clipped")).toHaveTextContent("excerpt")
  })
})

describe("useCardHoverPreview — pointer filtering and focus-visible gating", () => {
  it("queries the exact fine-pointer hover media feature", () => {
    render(<PreviewCard />)
    expect(media.queries).toContain("(hover: hover) and (pointer: fine)")
  })

  it("ignores emulated mouse hover after a touch pointer entry on hybrid devices", () => {
    vi.useFakeTimers()
    render(<PreviewCard />)

    const touchOver = new MouseEvent("pointerover", { bubbles: true })
    Object.defineProperty(touchOver, "pointerType", { value: "touch" })
    fireEvent(link(), touchOver)
    fireEvent.mouseEnter(link())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open * 2)
    })
    expect(preview()).toBeNull()

    const mouseOver = new MouseEvent("pointerover", { bubbles: true })
    Object.defineProperty(mouseOver, "pointerType", { value: "mouse" })
    fireEvent(link(), mouseOver)
    fireEvent.mouseEnter(link())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open)
    })
    expect(preview()).toBeInTheDocument()
  })

  it("does not evaluate hasContent on focus when disabled or without a fine pointer", () => {
    const disabledHasContent = vi.fn(() => true)
    const disabledView = render(<PreviewCard disabled hasContent={disabledHasContent} />)
    act(() => {
      link().focus()
    })
    expect(disabledHasContent).not.toHaveBeenCalled()
    expect(preview()).toBeNull()
    disabledView.unmount()

    media.matches = false
    const touchHasContent = vi.fn(() => true)
    render(<PreviewCard hasContent={touchHasContent} />)
    act(() => {
      link().focus()
    })
    expect(touchHasContent).not.toHaveBeenCalled()
    expect(preview()).toBeNull()
  })

  it("opens on focus only when focus-visible matches in browser user agents", () => {
    const uaSpy = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0")
    try {
      render(<PreviewCard />)
      const target = link()
      let focusVisible = false
      const originalMatches = target.matches.bind(target)
      Object.defineProperty(target, "matches", {
        configurable: true,
        value: (selector: string) =>
          selector === ":focus-visible" ? focusVisible : originalMatches(selector),
      })

      act(() => {
        target.focus()
      })
      expect(preview()).toBeNull()

      focusVisible = true
      act(() => {
        target.blur()
      })
      act(() => {
        target.focus()
      })
      expect(preview()).toBeInTheDocument()
    } finally {
      uaSpy.mockRestore()
    }
  })
})

describe("useCardHoverPreview — settled modal attribute transitions", () => {
  it("closes an open preview when a settled dialog switches aria-modal to true", async () => {
    const dialog = mountModal("false")
    render(<PreviewCard />)

    await act(async () => {
      link().focus()
    })
    await act(async () => undefined)
    expect(preview()).toBeInTheDocument()

    await act(async () => {
      dialog.setAttribute("aria-modal", "true")
    })
    await act(async () => undefined)
    expect(preview()).toBeNull()
    expect(link()).not.toHaveAttribute("aria-describedby")
  })
})

describe("useCardHoverPreview — card-anchored hover corridor", () => {
  it("keeps the preview open when moving downward from a low link inside a top-edge card", async () => {
    vi.useFakeTimers()
    const widthDescriptor = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth")
    const heightDescriptor = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "clientHeight"
    )
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 1200,
    })
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: 800,
    })
    try {
      render(<PreviewCard />)
      const card = screen.getByTestId("card")
      const trigger = link()
      card.getBoundingClientRect = () => new DOMRect(100, 4, 300, 240)
      trigger.getBoundingClientRect = () => new DOMRect(100, 200, 200, 30)

      fireEvent.mouseEnter(trigger)
      await act(async () => {
        vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open)
      })
      const panel = preview()!
      expect(panel).toBeInTheDocument()
      panel.getBoundingClientRect = () => new DOMRect(100, 252, 300, 80)
      await act(async () => undefined)

      fireEvent.mouseLeave(trigger, { clientX: 200, clientY: 235 })
      fireEvent.mouseMove(document, { clientX: 200, clientY: 245 })
      await act(async () => {
        vi.advanceTimersByTime(CARD_PREVIEW_DELAY.close * 3)
      })
      expect(preview()).toBeInTheDocument()

      fireEvent.mouseMove(document, { clientX: 200, clientY: 180 })
      await act(async () => {
        vi.advanceTimersByTime(CARD_PREVIEW_DELAY.close * 3)
      })
      expect(preview()).toBeNull()
    } finally {
      if (widthDescriptor) {
        Object.defineProperty(document.documentElement, "clientWidth", widthDescriptor)
      } else {
        Reflect.deleteProperty(document.documentElement, "clientWidth")
      }
      if (heightDescriptor) {
        Object.defineProperty(document.documentElement, "clientHeight", heightDescriptor)
      } else {
        Reflect.deleteProperty(document.documentElement, "clientHeight")
      }
    }
  })
})
