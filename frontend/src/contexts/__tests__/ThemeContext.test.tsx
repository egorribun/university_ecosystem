import { act, fireEvent, render, screen } from "@testing-library/react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ThemeProvider, useTheme } from "../ThemeContext"

class MockMediaQueryList extends EventTarget implements MediaQueryList {
  matches: boolean
  readonly media: string
  onchange: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null
  readonly addedListeners: Array<EventListenerOrEventListenerObject | null> = []
  readonly removedListeners: Array<EventListenerOrEventListenerObject | null> = []

  constructor(media: string, initialMatches: boolean) {
    super()
    this.media = media
    this.matches = initialMatches
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (type === "change") this.addedListeners.push(listener)
    super.addEventListener(type, listener, options)
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (type === "change") this.removedListeners.push(listener)
    super.removeEventListener(type, listener, options)
  }

  addListener(): void {}
  removeListener(): void {}

  emitChange(nextMatches: boolean): void {
    this.matches = nextMatches
    this.dispatchEvent(new Event("change"))
  }
}

function ThemeControls() {
  const { theme, resolvedTheme, setTheme } = useTheme()
  return (
    <div>
      <output aria-label="Selected theme">{theme}</output>
      <output aria-label="Resolved theme">{resolvedTheme}</output>
      <button type="button" onClick={() => setTheme("light")}>
        Light
      </button>
      <button type="button" onClick={() => setTheme("dark")}>
        Dark
      </button>
      <button type="button" onClick={() => setTheme("system")}>
        System
      </button>
    </div>
  )
}

const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia")
let hydratedRoot: Root | undefined
let hydrationContainer: HTMLDivElement | undefined

function stubDocumentCookie(
  cookieValue: string,
  onSet: (value: string) => void = () => {}
): () => void {
  const originalOwnDescriptor = Object.getOwnPropertyDescriptor(document, "cookie")
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => cookieValue,
    set: onSet,
  })
  return () => {
    if (originalOwnDescriptor) {
      Object.defineProperty(document, "cookie", originalOwnDescriptor)
    } else {
      Reflect.deleteProperty(document, "cookie")
    }
  }
}

let restoreCookieStub: (() => void) | undefined

beforeEach(() => {
  localStorage.clear()
  document.cookie = "ue-mode=; Max-Age=0; Path=/"
  document.documentElement.removeAttribute("class")
  document.body.removeAttribute("class")
  delete document.documentElement.dataset.colorScheme
  delete document.body.dataset.colorScheme
})

afterEach(async () => {
  if (hydratedRoot) {
    await act(async () => hydratedRoot?.unmount())
    hydratedRoot = undefined
  }
  hydrationContainer?.remove()
  hydrationContainer = undefined
  restoreCookieStub?.()
  restoreCookieStub = undefined
  if (originalMatchMediaDescriptor) {
    Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor)
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute("class")
  document.body.removeAttribute("class")
  delete document.documentElement.dataset.colorScheme
  delete document.body.dataset.colorScheme
})

describe("ThemeContext cookie backfill and parsing", () => {
  it("backfills the theme cookie on client mount when no theme cookie exists", () => {
    localStorage.setItem("ue-mode", "dark")
    const cookieWrites: string[] = []
    restoreCookieStub = stubDocumentCookie("", (value) => cookieWrites.push(value))

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    expect(screen.getByLabelText("Selected theme")).toHaveTextContent("dark")
    expect(screen.getByLabelText("Resolved theme")).toHaveTextContent("dark")
    expect(cookieWrites).toEqual(["ue-mode=dark; Path=/; Max-Age=31536000; SameSite=Lax"])
  })

  it.each([
    ["standalone cookie", "ue-mode=light"],
    ["space-separated second cookie", "session=abc; ue-mode=light"],
    ["compact semicolon-separated cookie without whitespace", "session=abc;ue-mode=light"],
  ])("does not overwrite an existing theme cookie (%s)", (_label, cookieHeader) => {
    localStorage.setItem("ue-mode", "dark")
    const cookieWrites: string[] = []
    restoreCookieStub = stubDocumentCookie(cookieHeader, (value) => cookieWrites.push(value))

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    expect(screen.getByLabelText("Resolved theme")).toHaveTextContent("dark")
    expect(cookieWrites).toEqual([])
  })

  it("backfills when another cookie value only ends with the theme cookie prefix", () => {
    localStorage.setItem("ue-mode", "dark")
    const cookieWrites: string[] = []
    restoreCookieStub = stubDocumentCookie("other=ue-mode=", (value) => cookieWrites.push(value))

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    expect(cookieWrites).toEqual(["ue-mode=dark; Path=/; Max-Age=31536000; SameSite=Lax"])
  })

  it("stops scanning and backfills immediately when the first matching cookie cannot be decoded", () => {
    localStorage.setItem("ue-mode", "dark")
    const cookieWrites: string[] = []
    restoreCookieStub = stubDocumentCookie("ue-mode=%E0%A4%A; ue-mode=light", (value) =>
      cookieWrites.push(value)
    )

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    expect(cookieWrites).toEqual(["ue-mode=dark; Path=/; Max-Age=31536000; SameSite=Lax"])
  })

  it("writes a non-Secure cookie safely when global location is unavailable", () => {
    const cookieWrites: string[] = []
    restoreCookieStub = stubDocumentCookie("", (value) => cookieWrites.push(value))
    vi.stubGlobal("location", undefined)

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Dark" }))

    expect(screen.getByLabelText("Resolved theme")).toHaveTextContent("dark")
    expect(cookieWrites.at(-1)).toBe("ue-mode=dark; Path=/; Max-Age=31536000; SameSite=Lax")
  })
})

describe("ThemeContext media query resolution", () => {
  it("resolves system preference using the dark prefers-color-scheme query", () => {
    localStorage.setItem("ue-mode", "system")
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => new MockMediaQueryList(query, query === "(prefers-color-scheme: dark)")
    )

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    expect(screen.getByLabelText("Resolved theme")).toHaveTextContent("dark")
    expect(document.documentElement.dataset.colorScheme).toBe("dark")
    expect(document.body.dataset.colorScheme).toBe("dark")
  })

  it("falls back to light when window.matchMedia is completely absent", () => {
    localStorage.setItem("ue-mode", "dark")
    Object.defineProperty(window, "matchMedia", {
      value: undefined,
      writable: true,
      configurable: true,
    })

    render(
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    expect(screen.getByLabelText("Resolved theme")).toHaveTextContent("dark")
    expect(document.documentElement.dataset.colorScheme).toBe("dark")

    fireEvent.click(screen.getByRole("button", { name: "System" }))

    expect(screen.getByLabelText("Selected theme")).toHaveTextContent("system")
    expect(screen.getByLabelText("Resolved theme")).toHaveTextContent("light")
    expect(document.documentElement.dataset.colorScheme).toBe("light")
    expect(document.body.dataset.colorScheme).toBe("light")
  })
})

describe("ThemeContext hydration effect gating", () => {
  function renderServerHtml(element: React.ReactElement): string {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")!
    Object.defineProperty(globalThis, "window", { configurable: true, value: undefined })
    try {
      return renderToString(element)
    } finally {
      Object.defineProperty(globalThis, "window", originalWindow)
    }
  }

  it("waits until hydration finishes before applying color scheme or backfilling cookies", async () => {
    const snapshots: Array<{
      theme: string
      resolvedTheme: string
      domScheme: string | undefined
      cookie: string
    }> = []

    function HydrationObserver() {
      const { theme, resolvedTheme } = useTheme()
      if (typeof document !== "undefined") {
        snapshots.push({
          theme,
          resolvedTheme,
          domScheme: document.documentElement.dataset.colorScheme,
          cookie: document.cookie,
        })
      }
      return <output aria-label="Hydrated theme">{`${theme}/${resolvedTheme}`}</output>
    }

    const tree = (
      <ThemeProvider>
        <HydrationObserver />
      </ThemeProvider>
    )

    const html = renderServerHtml(tree)
    expect(html).toContain("system/light")

    localStorage.setItem("ue-mode", "dark")
    hydrationContainer = document.createElement("div")
    hydrationContainer.innerHTML = html
    document.body.append(hydrationContainer)

    await act(async () => {
      hydratedRoot = hydrateRoot(hydrationContainer!, tree)
    })

    const firstClientSnapshot = snapshots.find((entry) => entry.theme === "dark")
    expect(firstClientSnapshot).toEqual({
      theme: "dark",
      resolvedTheme: "light",
      domScheme: undefined,
      cookie: "",
    })
    expect(document.documentElement.dataset.colorScheme).toBe("dark")
    expect(document.cookie).toContain("ue-mode=dark")
  })

  it("attaches the system media listener and backfills the cookie once after hydration", async () => {
    const mediaQuery = new MockMediaQueryList("(prefers-color-scheme: dark)", true)
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockReturnValue(mediaQuery)
    const cookieWrites: string[] = []

    const tree = (
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    )

    const html = renderServerHtml(tree)
    localStorage.setItem("ue-mode", "system")
    restoreCookieStub = stubDocumentCookie("", (value) => cookieWrites.push(value))
    hydrationContainer = document.createElement("div")
    hydrationContainer.innerHTML = html
    document.body.append(hydrationContainer)

    await act(async () => {
      hydratedRoot = hydrateRoot(hydrationContainer!, tree)
    })

    expect(matchMediaSpy).toHaveBeenCalledTimes(1)
    expect(mediaQuery.addedListeners).toHaveLength(1)
    expect(mediaQuery.removedListeners).toHaveLength(0)
    expect(cookieWrites).toEqual(["ue-mode=system; Path=/; Max-Age=31536000; SameSite=Lax"])
    expect(document.documentElement.dataset.colorScheme).toBe("dark")
  })
})
