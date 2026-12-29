import userEvent from "@testing-library/user-event"
import { renderHook, act } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useLayoutEffect } from "react"

// ---------------------------------------------------------------------------
// Mock TanStack Router BEFORE importing the hook.
// useNewsKeyboardNav depends on useNavigate from @tanstack/react-router.
// ---------------------------------------------------------------------------
const mockNavigateFn = vi.fn()
const mockNavigate = vi.fn(() => mockNavigateFn)

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mockNavigate(),
}))

// Import AFTER the mock is registered
import { useNewsKeyboardNav } from "../useNewsKeyboardNav"

type NewsItem = { id: string }

const ITEMS: NewsItem[] = [{ id: "a" }, { id: "b" }, { id: "c" }]

// Default dispatch goes through a real <body>-attached element so the event
// bubbles to the document listener with a proper HTMLElement target (the source
// calls e.target.closest / e.target.tagName, which Document lacks in jsdom).
function dispatchKey(key: string, target?: EventTarget): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
  act(() => {
    const emitter = (target as Element | undefined) ?? document.body
    emitter.dispatchEvent(event)
  })
  return event
}

describe("useNewsKeyboardNav", () => {
  beforeEach(() => {
    mockNavigate.mockReturnValue(mockNavigateFn)
    mockNavigateFn.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ""
  })

  // -------------------------------------------------------------------------
  // registerRef + scrollToCard (lines 18-29) — get/set/delete + scrollIntoView
  // -------------------------------------------------------------------------
  it("registerRef stores an element then scrolls into view on 'j' (lines 20-29)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    const el = document.createElement("div")
    const scrollSpy = vi.fn()
    el.scrollIntoView = scrollSpy as unknown as typeof el.scrollIntoView

    act(() => {
      result.current.registerRef(0, el)
    })

    dispatchKey("j")

    expect(result.current.activeIndex).toBe(0)
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "center" })
  })

  it("honors reduced motion for J and K and updates when the preference changes", () => {
    const query = "(prefers-reduced-motion: reduce)"
    const media = Object.assign(new EventTarget(), {
      media: query,
      matches: true,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })
    const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue(media)

    try {
      const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))
      const first = document.createElement("div")
      const second = document.createElement("div")
      first.scrollIntoView = vi.fn()
      second.scrollIntoView = vi.fn()
      act(() => {
        result.current.registerRef(0, first)
        result.current.registerRef(1, second)
      })

      dispatchKey("j")
      dispatchKey("j")
      expect(second.scrollIntoView).toHaveBeenLastCalledWith({
        behavior: "instant",
        block: "center",
      })
      dispatchKey("k")
      expect(first.scrollIntoView).toHaveBeenLastCalledWith({
        behavior: "instant",
        block: "center",
      })

      act(() => {
        media.matches = false
        media.dispatchEvent(Object.assign(new Event("change"), { matches: false }))
      })
      dispatchKey("j")
      expect(second.scrollIntoView).toHaveBeenLastCalledWith({
        behavior: "smooth",
        block: "center",
      })
      expect(matchMedia).toHaveBeenCalledWith(query)
    } finally {
      matchMedia.mockRestore()
    }
  })

  it("registerRef(null) removes the element; scrollToCard then no-ops (lines 21-28)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    const el = document.createElement("div")
    const scrollSpy = vi.fn()
    el.scrollIntoView = scrollSpy as unknown as typeof el.scrollIntoView

    act(() => {
      result.current.registerRef(0, el)
    })
    act(() => {
      result.current.registerRef(0, null)
    })

    dispatchKey("j")

    expect(result.current.activeIndex).toBe(0)
    expect(scrollSpy).not.toHaveBeenCalled()
  })

  it.each([
    { name: "Ctrl", init: { ctrlKey: true } },
    { name: "Meta", init: { metaKey: true } },
    { name: "Alt", init: { altKey: true } },
    { name: "IME composition", init: { isComposing: true } },
    { name: "an event already handled by a descendant", init: {}, consumed: true },
  ])("leaves J to $name without moving the active news card", ({ init, consumed }) => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))
    const card = document.body.appendChild(document.createElement("div"))
    const scroll = vi.fn()
    card.scrollIntoView = scroll
    act(() => result.current.registerRef(0, card))

    if (consumed) card.addEventListener("keydown", (event) => event.preventDefault())
    const event = new KeyboardEvent("keydown", {
      key: "j",
      bubbles: true,
      cancelable: true,
      ...init,
    })
    act(() => {
      card.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(Boolean(consumed))
    expect(result.current.activeIndex).toBe(-1)
    expect(scroll).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // typing-guard (lines 36-39)
  // -------------------------------------------------------------------------
  it("ignores keydown when target is an <input> (line 37)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    const input = document.createElement("input")
    document.body.appendChild(input)

    dispatchKey("j", input)

    expect(result.current.activeIndex).toBe(-1)
  })

  it("ignores keydown when target is a <textarea> (line 37)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    const textarea = document.createElement("textarea")
    document.body.appendChild(textarea)

    dispatchKey("k", textarea)

    expect(result.current.activeIndex).toBe(-1)
  })

  it("ignores keydown when target is a <select> (line 37)", () => {
    renderHook(() => useNewsKeyboardNav(ITEMS))

    const select = document.createElement("select")
    document.body.appendChild(select)

    dispatchKey("Enter", select)

    expect(mockNavigateFn).not.toHaveBeenCalled()
  })

  it.each([
    ["div", "dialog"],
    ["div", "alertdialog"],
    ["dialog", null],
  ])("ignores keydown inside an open <%s> with the role %s", (tag, role) => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    const dialog = document.createElement(tag)
    if (role) dialog.setAttribute("role", role)
    const child = document.createElement("button")
    dialog.appendChild(child)
    document.body.appendChild(dialog)

    dispatchKey("j", child)

    expect(result.current.activeIndex).toBe(-1)
  })

  it("ignores keydown when target is contenteditable (line 39)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    const div = document.createElement("div")
    Object.defineProperty(div, "isContentEditable", { value: true, configurable: true })
    document.body.appendChild(div)

    dispatchKey("j", div)

    expect(result.current.activeIndex).toBe(-1)
  })

  // -------------------------------------------------------------------------
  // switch — j/J/k/K (lines 41-61)
  // -------------------------------------------------------------------------
  it("'j' advances index, clamped at items.length - 1 (lines 42-50)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("j") // 0
    expect(result.current.activeIndex).toBe(0)
    dispatchKey("j") // 1
    dispatchKey("j") // 2
    dispatchKey("j") // clamp at 2
    expect(result.current.activeIndex).toBe(2)
  })

  it("uppercase 'J' also advances (line 43)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("J")
    expect(result.current.activeIndex).toBe(0)
  })

  it("'k' decrements index, clamped at 0 (lines 52-60)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("j") // 0
    dispatchKey("j") // 1
    dispatchKey("k") // 0
    expect(result.current.activeIndex).toBe(0)
    dispatchKey("k") // clamp at 0
    expect(result.current.activeIndex).toBe(0)
  })

  it("uppercase 'K' also decrements (line 53)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("j") // 0
    dispatchKey("j") // 1
    dispatchKey("K") // 0
    expect(result.current.activeIndex).toBe(0)
  })

  // -------------------------------------------------------------------------
  // Enter (lines 62-71)
  // -------------------------------------------------------------------------
  it("'Enter' navigates to the active article (lines 63-68)", () => {
    renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("j") // activeIndex 0 → item "a"
    dispatchKey("Enter")

    expect(mockNavigateFn).toHaveBeenCalledWith({
      to: "/news/$id",
      params: { id: "a" },
    })
  })

  it("preserves native button activation after selecting an article", async () => {
    const user = userEvent.setup()
    renderHook(() => useNewsKeyboardNav(ITEMS))
    dispatchKey("j")
    const button = document.createElement("button")
    button.textContent = "Create news"
    const click = vi.fn()
    button.addEventListener("click", click)
    document.body.appendChild(button)
    button.focus()

    await user.keyboard("{Enter}")

    expect(click).toHaveBeenCalledOnce()
    expect(mockNavigateFn).not.toHaveBeenCalled()
  })

  it.each(["button", "a", "role-button", "role-link"])(
    "does not hijack Enter from a child of %s",
    (kind) => {
      renderHook(() => useNewsKeyboardNav(ITEMS))
      dispatchKey("j")
      const control = document.createElement(kind === "button" || kind === "a" ? kind : "div")
      if (kind === "a") control.setAttribute("href", "/profile")
      if (kind.startsWith("role-")) control.setAttribute("role", kind.slice(5))
      const child = document.createElement("span")
      control.appendChild(child)
      document.body.appendChild(control)
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      })

      act(() => {
        child.dispatchEvent(event)
      })

      expect(event.defaultPrevented).toBe(false)
      expect(mockNavigateFn).not.toHaveBeenCalled()
    }
  )

  it("'Enter' does nothing when no card is active (line 63 guard false)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("Enter")

    expect(mockNavigateFn).not.toHaveBeenCalled()
    expect(result.current.activeIndex).toBe(-1)
  })

  it("ignores a sparse-array hole even when its index is active", () => {
    const sparse = new Array<NewsItem>(1)
    const { result } = renderHook(() => useNewsKeyboardNav(sparse))

    dispatchKey("j")
    expect(result.current.activeIndex).toBe(0)
    dispatchKey("Enter")

    expect(mockNavigateFn).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // Escape (lines 72-75)
  // -------------------------------------------------------------------------
  it("'Escape' resets activeIndex to -1 (lines 73-74)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))

    dispatchKey("j") // 0
    expect(result.current.activeIndex).toBe(0)
    dispatchKey("Escape")
    expect(result.current.activeIndex).toBe(-1)
  })

  // -------------------------------------------------------------------------
  // empty items short-circuit (line 32)
  // -------------------------------------------------------------------------
  it("does not register a listener when items is empty (line 32)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav([]))

    dispatchKey("j")

    expect(result.current.activeIndex).toBe(-1)
  })

  // -------------------------------------------------------------------------
  // listener cleanup on unmount (line 80 removeEventListener)
  // -------------------------------------------------------------------------
  it("removes the keydown listener on unmount (line 80)", () => {
    const { result, unmount } = renderHook(() => useNewsKeyboardNav(ITEMS))
    const first = document.createElement("div")
    const second = document.createElement("div")
    const scrollSpy = vi.fn()
    first.scrollIntoView = scrollSpy
    second.scrollIntoView = scrollSpy

    act(() => {
      result.current.registerRef(0, first)
      result.current.registerRef(1, second)
    })

    dispatchKey("j")
    expect(result.current.activeIndex).toBe(0)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    scrollSpy.mockClear()

    unmount()

    const downEvent = dispatchKey("j")
    const enterEvent = dispatchKey("Enter")
    expect(downEvent.defaultPrevented).toBe(false)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(scrollSpy).not.toHaveBeenCalled()
    expect(mockNavigateFn).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // reset-on-items-change effect (lines 84-86)
  // -------------------------------------------------------------------------
  it("resets activeIndex to -1 when items change (lines 84-86)", () => {
    const { result, rerender } = renderHook(({ items }) => useNewsKeyboardNav(items), {
      initialProps: { items: ITEMS },
    })

    dispatchKey("j") // 0
    expect(result.current.activeIndex).toBe(0)

    rerender({ items: [{ id: "x" }] })

    expect(result.current.activeIndex).toBe(-1)
  })

  it("ignores keydown events whose target is not an Element (e.g. document)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))
    expect(() => dispatchKey("j", document)).not.toThrow()
    expect(result.current.activeIndex).toBe(-1)
  })

  it("handles keydown events dispatched from a non-HTMLElement Element (e.g. SVGElement)", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    document.body.appendChild(svg)

    dispatchKey("j", svg)
    expect(result.current.activeIndex).toBe(0)
  })
})

describe("useNewsKeyboardNav — interaction contracts", () => {
  beforeEach(() => {
    mockNavigate.mockReturnValue(mockNavigateFn)
    mockNavigateFn.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ""
  })

  function dispatchCancelableKey(key: string, target: EventTarget = document.body): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    act(() => {
      target.dispatchEvent(event)
    })
    return event
  }

  it("initializes activeIndex to -1 on the very first commit before effects run", () => {
    const observed: number[] = []
    renderHook(() => {
      const nav = useNewsKeyboardNav(ITEMS)
      useLayoutEffect(() => {
        observed.push(nav.activeIndex)
      }, [nav.activeIndex])
      return nav
    })

    expect(observed).toEqual([-1])
  })

  it("leaves j and k events untouched and keeps activeIndex at -1 when items is empty", () => {
    const { result } = renderHook(() => useNewsKeyboardNav([]))

    const jEvent = dispatchCancelableKey("j")
    const kEvent = dispatchCancelableKey("k")

    expect(jEvent.defaultPrevented).toBe(false)
    expect(kEvent.defaultPrevented).toBe(false)
    expect(result.current.activeIndex).toBe(-1)
  })

  it("ignores j navigation keys when focus is on a <select> element", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))
    const select = document.createElement("select")
    document.body.appendChild(select)

    const event = dispatchCancelableKey("j", select)

    expect(event.defaultPrevented).toBe(false)
    expect(result.current.activeIndex).toBe(-1)
  })

  it("prevents default browser handling when pressing j, k, and Enter on an active card", () => {
    const { result } = renderHook(() => useNewsKeyboardNav(ITEMS))
    const first = document.createElement("div")
    const second = document.createElement("div")
    const firstScroll = vi.fn()
    const secondScroll = vi.fn()
    first.scrollIntoView = firstScroll
    second.scrollIntoView = secondScroll

    act(() => {
      result.current.registerRef(0, first)
      result.current.registerRef(1, second)
    })

    const firstJ = dispatchCancelableKey("j")
    expect(firstJ.defaultPrevented).toBe(true)
    expect(result.current.activeIndex).toBe(0)

    const secondJ = dispatchCancelableKey("j")
    expect(secondJ.defaultPrevented).toBe(true)
    expect(result.current.activeIndex).toBe(1)

    firstScroll.mockClear()
    const moveUp = dispatchCancelableKey("k")
    expect(moveUp.defaultPrevented).toBe(true)
    expect(result.current.activeIndex).toBe(0)
    expect(firstScroll).toHaveBeenCalledOnce()
    expect(firstScroll).toHaveBeenCalledWith({ behavior: "smooth", block: "center" })

    const openEvent = dispatchCancelableKey("Enter")
    expect(openEvent.defaultPrevented).toBe(true)
    expect(mockNavigateFn).toHaveBeenCalledWith({
      to: "/news/$id",
      params: { id: "a" },
    })
  })
})
