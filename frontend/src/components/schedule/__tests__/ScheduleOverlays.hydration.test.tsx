import { act } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"
import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

// Both overlays start closed on the Schedule page, and the server renders nothing
// for them even when open (ScheduleOverlays.ssr.test.tsx). Hydrating that markup
// must not report a mismatch, and opening afterwards must portal the dialog to
// <body>, outside MainLayout's <main> stacking context.
describe("schedule overlay portals during hydration", () => {
  it.each([
    [
      "ScheduleSettingsPanel",
      (open: boolean) => (
        <ScheduleSettingsPanel
          open={open}
          onClose={() => {}}
          weekdayLabels={["Monday", "Tuesday"]}
          currentParity="odd"
          setCurrentParity={() => {}}
        />
      ),
    ],
    [
      "ScheduleShortcutsOverlay",
      (open: boolean) => <ScheduleShortcutsOverlay open={open} onClose={() => {}} />,
    ],
  ])("%s hydrates the closed server markup and portals when opened", (_name, tree) => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const markup = renderToString(tree(false))
    expect(markup).toBe("")
    container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, tree(false), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    expect(document.querySelector("[role='dialog']")).toBeNull()

    act(() => root!.render(tree(true)))
    const dialog = document.querySelector("[role='dialog']")!
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(container.contains(dialog)).toBe(false)
  })
})
