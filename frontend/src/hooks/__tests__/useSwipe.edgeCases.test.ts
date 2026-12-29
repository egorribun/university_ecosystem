import { createElement } from "react"
import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useSwipe } from "../useSwipe"

type SurfaceProps = Parameters<typeof useSwipe>[0]

function SwipeSurface(props: SurfaceProps) {
  const handlers = useSwipe(props)
  return createElement("div", { ...handlers, "data-testid": "swipe-surface" })
}

function dispatchPointer(
  element: HTMLElement,
  type: "pointerDown" | "pointerUp",
  clientX: number,
  clientY: number,
  pointerId = 1
) {
  const event = createEvent[type](element, { clientX, clientY })
  Object.defineProperty(event, "pointerId", { value: pointerId, configurable: true })
  fireEvent(element, event)
}

describe("useSwipe boundary and update behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-15T00:00:00Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("subtracts start y from end y so a horizontal swipe starting at non-zero y succeeds", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight }))
    const surface = screen.getByTestId("swipe-surface")

    dispatchPointer(surface, "pointerDown", 20, 100)
    vi.advanceTimersByTime(50)
    dispatchPointer(surface, "pointerUp", 140, 105)

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("rejects an exact 45-degree diagonal movement where horizontal and vertical deltas are equal", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight }))
    const surface = screen.getByTestId("swipe-surface")

    dispatchPointer(surface, "pointerDown", 10, 10)
    vi.advanceTimersByTime(50)
    dispatchPointer(surface, "pointerUp", 110, 110)

    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it("rejects a swipe whose duration equals the timeout and accepts one millisecond shorter", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight, timeout: 200 }))
    const surface = screen.getByTestId("swipe-surface")

    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(200)
    dispatchPointer(surface, "pointerUp", 120, 20)
    expect(onSwipeRight).not.toHaveBeenCalled()

    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(199)
    dispatchPointer(surface, "pointerUp", 120, 20)
    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("accepts a slow swipe whose horizontal distance exactly equals the threshold", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight, threshold: 50, timeout: 500 }))
    const surface = screen.getByTestId("swipe-surface")

    // 50px in 250ms => velocity 0.2 px/ms (< 0.3), distance === threshold
    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(250)
    dispatchPointer(surface, "pointerUp", 50, 20)

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("accepts a short swipe whose velocity exactly equals the minimum velocity", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight, threshold: 100, timeout: 500 }))
    const surface = screen.getByTestId("swipe-surface")

    // 30px in 100ms => velocity 0.3 px/ms === MIN_VELOCITY, distance < threshold
    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(100)
    dispatchPointer(surface, "pointerUp", 30, 20)

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("uses updated callbacks and thresholds after rerender", () => {
    const firstRight = vi.fn()
    const secondRight = vi.fn()
    const { rerender } = render(
      createElement(SwipeSurface, {
        onSwipeRight: firstRight,
        threshold: 100,
        timeout: 500,
      })
    )
    const surface = screen.getByTestId("swipe-surface")

    rerender(
      createElement(SwipeSurface, {
        onSwipeRight: secondRight,
        threshold: 40,
        timeout: 500,
      })
    )

    // 50px in 200ms => velocity 0.25 px/ms (< 0.3), so only the updated threshold accepts it.
    dispatchPointer(surface, "pointerDown", 0, 10)
    vi.advanceTimersByTime(200)
    dispatchPointer(surface, "pointerUp", 50, 10)

    expect(firstRight).not.toHaveBeenCalled()
    expect(secondRight).toHaveBeenCalledOnce()
  })
})

function FieldSurface(props: SurfaceProps) {
  const handlers = useSwipe(props)
  return createElement(
    "div",
    handlers,
    createElement("input", { "data-testid": "input" }),
    createElement("textarea", { "data-testid": "textarea" }),
    createElement("select", { "data-testid": "select" }),
    createElement(
      "div",
      { contentEditable: true, suppressContentEditableWarning: true },
      createElement("p", null, createElement("b", { "data-testid": "rich-editor-word" }, "word")),
      createElement("span", { contentEditable: false, "data-testid": "rich-editor-chip" }, "chip")
    ),
    createElement("div", { "data-testid": "bare-attribute", contentEditable: "" as never }),
    createElement("div", { "data-testid": "plaintext", contentEditable: "plaintext-only" }),
    createElement("div", { "data-testid": "not-editable", contentEditable: false }, "read only"),
    createElement("p", { "data-testid": "text" }, "page text"),
    createElement("div", { "data-testid": "shadow-host" })
  )
}

describe("useSwipe and text fields", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-15T00:00:00Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const drag = (element: HTMLElement) => {
    dispatchPointer(element, "pointerDown", 200, 20)
    vi.advanceTimersByTime(50)
    dispatchPointer(element, "pointerUp", 320, 22)
  }

  const insideShadowRoot = (tag: "textarea" | "p") => {
    const root = screen.getByTestId("shadow-host").attachShadow({ mode: "open" })
    const element = document.createElement(tag)
    root.append(element)
    return element
  }

  it.each([
    ["an input", () => screen.getByTestId("input")],
    ["a textarea", () => screen.getByTestId("textarea")],
    ["a select", () => screen.getByTestId("select")],
    ["an element nested in a rich editor", () => screen.getByTestId("rich-editor-word")],
    ["a locked element inside a rich editor", () => screen.getByTestId("rich-editor-chip")],
    ["an element with a bare contenteditable", () => screen.getByTestId("bare-attribute")],
    ["a plain text editor", () => screen.getByTestId("plaintext")],
    ["a textarea inside a shadow root", () => insideShadowRoot("textarea")],
  ])("ignores a drag that starts in %s", (_, target) => {
    const onSwipeRight = vi.fn()
    render(createElement(FieldSurface, { onSwipeRight }))

    drag(target())

    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it.each([
    ["page text", () => screen.getByTestId("text")],
    ["an element that is not editable", () => screen.getByTestId("not-editable")],
    ["text inside a shadow root", () => insideShadowRoot("p")],
  ])("still swipes from %s", (_, target) => {
    const onSwipeRight = vi.fn()
    render(createElement(FieldSurface, { onSwipeRight }))

    drag(target())

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("swipes again after a drag that started in a field", () => {
    const onSwipeRight = vi.fn()
    render(createElement(FieldSurface, { onSwipeRight }))

    drag(screen.getByTestId("textarea"))
    drag(screen.getByTestId("text"))

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })
})

type SelectionSnapshot = {
  anchorNode: Node | null
  anchorOffset: number
  focusNode: Node | null
  focusOffset: number
}

type RangeSpec = readonly [Node, number, Node, number]

const SELECTION_FIELDS = ["anchorNode", "anchorOffset", "focusNode", "focusOffset"] as const

function SelectionSurface(props: SurfaceProps) {
  const handlers = useSwipe(props)
  return createElement(
    "div",
    { ...handlers, "data-testid": "selection-surface" },
    createElement("p", { "data-testid": "first" }, "alpha beta"),
    createElement("p", { "data-testid": "second" }, "gamma delta")
  )
}

function getTextNode(testId: string): Text {
  const node = screen.getByTestId(testId).firstChild
  if (!(node instanceof Text)) {
    throw new Error(`Expected text node in ${testId}`)
  }
  return node
}

function selectRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number) {
  const selection = window.getSelection()
  if (!selection) {
    throw new Error("Expected window.getSelection() to return a Selection")
  }
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  selection.removeAllRanges()
  selection.addRange(range)
  return selection
}

function getSelectionSnapshot(selection: Selection): SelectionSnapshot {
  return {
    anchorNode: selection.anchorNode,
    anchorOffset: selection.anchorOffset,
    focusNode: selection.focusNode,
    focusOffset: selection.focusOffset,
  }
}

const selectionChangeCases: ReadonlyArray<{
  label: string
  changedField: keyof SelectionSnapshot
  setup: () => { initial: RangeSpec; next: RangeSpec }
}> = [
  {
    label: "anchorNode (selection moved to the second paragraph)",
    changedField: "anchorNode",
    setup: () => {
      const first = getTextNode("first")
      const second = getTextNode("second")
      return { initial: [first, 0, second, 5], next: [second, 0, second, 5] }
    },
  },
  {
    label: "anchorOffset (selection moved within the same text node)",
    changedField: "anchorOffset",
    setup: () => {
      const first = getTextNode("first")
      return { initial: [first, 0, first, 5], next: [first, 2, first, 5] }
    },
  },
  {
    label: "focusNode (selection extended into the second paragraph)",
    changedField: "focusNode",
    setup: () => {
      const first = getTextNode("first")
      const second = getTextNode("second")
      return { initial: [first, 0, first, 5], next: [first, 0, second, 5] }
    },
  },
  {
    label: "focusOffset (selection extended within the same text node)",
    changedField: "focusOffset",
    setup: () => {
      const first = getTextNode("first")
      return { initial: [first, 0, first, 5], next: [first, 0, first, 8] }
    },
  },
]

describe("useSwipe and text selection", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-15T00:00:00Z"))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.getSelection()?.removeAllRanges()
    vi.useRealTimers()
  })

  const drag = (element: HTMLElement, onDuringDrag?: () => void) => {
    dispatchPointer(element, "pointerDown", 20, 20)
    vi.advanceTimersByTime(50)
    onDuringDrag?.()
    dispatchPointer(element, "pointerUp", 140, 22)
  }

  it("ignores a drag that creates a new text selection", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SelectionSurface, { onSwipeRight }))
    const first = getTextNode("first")

    drag(screen.getByTestId("first"), () => {
      const selection = selectRange(first, 0, first, 5)
      expect(selection.toString()).not.toBe("")
    })

    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it("still swipes when a pre-existing text selection is unchanged", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SelectionSurface, { onSwipeRight }))
    const first = getTextNode("first")
    const selection = selectRange(first, 0, first, 5)
    expect(selection.toString()).not.toBe("")

    drag(screen.getByTestId("first"))

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it.each([
    [
      "cleared",
      () => {
        window.getSelection()?.removeAllRanges()
      },
    ],
    [
      "collapsed",
      () => {
        const first = getTextNode("first")
        selectRange(first, 0, first, 0)
      },
    ],
  ])("still swipes when a pre-existing text selection is %s", (_, updateSelection) => {
    const onSwipeRight = vi.fn()
    render(createElement(SelectionSurface, { onSwipeRight }))
    const first = getTextNode("first")
    const selection = selectRange(first, 0, first, 5)
    expect(selection.toString()).not.toBe("")

    drag(screen.getByTestId("first"), () => {
      updateSelection()
      expect(window.getSelection()?.toString()).toBe("")
      expect(window.getSelection()?.isCollapsed).toBe(true)
    })

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it.each(selectionChangeCases)(
    "ignores a drag when a pre-existing selection changes $label",
    ({ changedField, setup }) => {
      const onSwipeRight = vi.fn()
      render(createElement(SelectionSurface, { onSwipeRight }))
      const { initial, next } = setup()

      const initialSelection = selectRange(...initial)
      expect(initialSelection.toString()).not.toBe("")
      const before = getSelectionSnapshot(initialSelection)

      drag(screen.getByTestId("first"), () => {
        const updatedSelection = selectRange(...next)
        expect(updatedSelection.toString()).not.toBe("")
        const after = getSelectionSnapshot(updatedSelection)
        expect(SELECTION_FIELDS.filter((field) => before[field] !== after[field])).toEqual([
          changedField,
        ])
      })

      expect(onSwipeRight).not.toHaveBeenCalled()
    }
  )

  it("still swipes when window.getSelection returns null", () => {
    vi.spyOn(window, "getSelection").mockReturnValue(null)
    const onSwipeRight = vi.fn()
    render(createElement(SelectionSurface, { onSwipeRight }))

    drag(screen.getByTestId("first"))

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })
})
