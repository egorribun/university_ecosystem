/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => ({ setOverlayState: vi.fn() }),
}))
vi.mock("@/hooks/useSwipeGesture", () => ({
  useSwipeGesture: () => ({ dragOffset: 0, handlers: {} }),
}))

import { MobileMenu } from "@/components/navbar/MobileMenu"

describe("MobileMenu SSR", () => {
  it("keeps the closed drawer placeholder during server rendering even when open", () => {
    const html = renderToString(
      <MobileMenu
        isOpen
        onClose={vi.fn()}
        menuLinks={[]}
        isActive={() => false}
        go={vi.fn()}
        user={null}
        isAuth={false}
        prefersReducedMotion={false}
        drawerTrapRef={{ current: null }}
      />
    )
    expect(html).toBe('<div id="mobile-drawer" hidden=""></div>')
  })
})
