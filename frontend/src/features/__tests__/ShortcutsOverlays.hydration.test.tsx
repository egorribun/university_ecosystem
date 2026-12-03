import { act, fireEvent } from "@testing-library/react"
import type { ComponentType } from "react"
import { renderToString } from "react-dom/server"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { EventsShortcutsOverlay } from "@/features/events/components/EventsShortcutsOverlay"
import { NewsShortcutsOverlay } from "@/features/news/components/NewsShortcutsOverlay"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

// The Events and News shortcut overlays open on "?" and start closed, so the
// server renders nothing for them (ShortcutsOverlays.ssr.test.tsx). Hydrating that
// markup must not report a mismatch, and opening afterwards must portal the dialog
// to <body>, outside MainLayout's <main> stacking context.
describe("feature shortcut overlay portals during hydration", () => {
  it.each([
    ["EventsShortcutsOverlay", EventsShortcutsOverlay],
    ["NewsShortcutsOverlay", NewsShortcutsOverlay],
  ] as Array<[string, ComponentType]>)(
    "%s hydrates the closed server markup and portals when opened",
    (_name, Overlay) => {
      const onRecoverableError = vi.fn()
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
      const markup = renderToString(<Overlay />)
      expect(markup).toBe("")
      container = document.createElement("div")
      container.innerHTML = markup
      document.body.appendChild(container)

      act(() => {
        root = hydrateRoot(container!, <Overlay />, { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(consoleError).not.toHaveBeenCalled()
      expect(document.querySelector("[role='dialog']")).toBeNull()

      fireEvent.keyDown(document.body, { key: "?" })
      const dialog = document.querySelector("[role='dialog']")!
      expect(dialog.parentElement).toBe(document.body)
      expect(container.contains(dialog)).toBe(false)
    }
  )
})
