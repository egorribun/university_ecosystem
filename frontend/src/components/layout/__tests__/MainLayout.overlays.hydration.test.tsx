import { act } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@/hooks/useRouteType", () => ({
  useRouteType: () => ({ isCompactPage: false, hideFooter: false, isMessenger: false }),
}))
vi.mock("@/components/navbar", () => ({ default: () => <header data-testid="navbar" /> }))
vi.mock("@/components/layout/Footer", () => ({ default: () => <footer /> }))
vi.mock("@/components/motion/BackToTop", () => ({ default: () => null }))
vi.mock("@/components/layout/MobileBottomNav", () => ({
  default: () => <nav data-testid="mobile-bottom-nav" />,
}))
vi.mock("@/push/pushMessageBus", () => ({ ensurePushMessageBridge: () => {} }))
vi.mock("@/components/search/SearchDialog", () => ({
  SearchDialog: () => <div role="dialog" aria-label="search" data-testid="search-overlay" />,
}))
vi.mock("@/components/feedback/LivePushToasts", () => ({ default: () => null }))
vi.mock("@/components/pwa/InstallPrompt", () => ({ default: () => null }))
vi.mock("@/components/feedback/OfflineIndicator", () => ({ OfflineIndicator: () => null }))

import { DeferredGlobalOverlays } from "../DeferredGlobalOverlays"
import { MainLayout } from "../MainLayout"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

function Shell() {
  return (
    <MainLayout overlays={<DeferredGlobalOverlays />}>
      <p>page content</p>
    </MainLayout>
  )
}

// __root passes the deferred overlays (search, toasts, install prompt) through the
// overlays slot in both its server and client trees. They render nothing on the
// server, so hydration is unchanged; once promoted they mount beside the chrome,
// outside <main> and its view-transition stacking context.
describe("MainLayout shell overlays during hydration", () => {
  it("hydrates the server shell and mounts the deferred search outside <main>", async () => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    container = document.createElement("div")
    container.innerHTML = renderToString(<Shell />)
    document.body.appendChild(container)
    expect(container.querySelector("[data-testid='search-overlay']")).toBeNull()

    act(() => {
      root = hydrateRoot(container!, <Shell />, { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()

    // A first interaction promotes the deferred overlays at once.
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"))
      await vi.dynamicImportSettled()
    })
    const search = container.querySelector("[data-testid='search-overlay']")!
    const main = container.querySelector("main")!
    expect(search).not.toBeNull()
    expect(main.contains(search)).toBe(false)
    expect(search.parentElement).toBe(main.parentElement)
  })
})
