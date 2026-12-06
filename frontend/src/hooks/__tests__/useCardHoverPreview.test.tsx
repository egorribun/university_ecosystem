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
} from "@/hooks/useCardHoverPreview"

function PreviewCard({ disabled = false }: { disabled?: boolean }) {
  const preview = useCardHoverPreview({ disabled })
  return (
    <>
      <article ref={preview.setCard} data-testid="card">
        <a href="/news/1" ref={preview.trigger.ref} {...preview.trigger.props}>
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
})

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

describe("CardHoverPreview — placement", () => {
  it("renders in a body portal on the tooltip layer, visible once positioned", async () => {
    render(<PreviewCard />)
    act(() => {
      link().focus()
    })

    const tooltip = screen.getByRole("tooltip", { hidden: true })
    expect(screen.getByTestId("card")).not.toContainElement(tooltip)
    expect(document.body).toContainElement(tooltip)
    expect(tooltip).toHaveClass("z-tooltip", "css-scale-in")
    expect(tooltip.style.position).toBe("fixed")
    // top/left positioning keeps the entrance transform free for the motion class.
    expect(tooltip.style.transform).toBe("")
    await waitFor(() => expect(tooltip.style.visibility).toBe(""))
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
