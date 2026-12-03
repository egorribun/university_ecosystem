import { act, render } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { BodyPortal } from "@/components/ui/BodyPortal"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

describe("BodyPortal", () => {
  it("portals its children to the end of <body> on a client render", () => {
    const { container: host, unmount } = render(
      <BodyPortal>
        <div data-testid="overlay" />
      </BodyPortal>
    )
    const overlay = document.querySelector("[data-testid='overlay']")!
    expect(overlay.parentElement).toBe(document.body)
    expect(document.body.lastElementChild).toBe(overlay)
    expect(host).toBeEmptyDOMElement()

    unmount()
    expect(document.querySelector("[data-testid='overlay']")).toBeNull()
  })

  it("wraps the children in an element carrying the given page theme class", () => {
    render(
      <BodyPortal className="map-theme">
        <div data-testid="overlay" />
      </BodyPortal>
    )
    const wrapper = document.querySelector("[data-testid='overlay']")!.parentElement!
    expect(wrapper.tagName).toBe("DIV")
    expect(wrapper).toHaveAttribute("class", "map-theme")
    expect(wrapper.parentElement).toBe(document.body)
  })

  // Rendered on the server even where a document exists (as in jsdom), the portal
  // is nothing. Mounted during hydration it stays nothing, so the client's first
  // render matches that markup, and it portals right after hydration.
  it("renders nothing on the server or during hydration, then portals", () => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const tree = (
      <BodyPortal className="messenger-theme">
        <div role="dialog" aria-label="Overlay" />
      </BodyPortal>
    )
    const markup = renderToString(tree)
    expect(markup).toBe("")
    container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, tree, { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    expect(container).toBeEmptyDOMElement()
    const dialog = document.querySelector("[role='dialog']")!
    expect(dialog.parentElement).toHaveClass("messenger-theme")
    expect(dialog.parentElement?.parentElement).toBe(document.body)
  })
})
