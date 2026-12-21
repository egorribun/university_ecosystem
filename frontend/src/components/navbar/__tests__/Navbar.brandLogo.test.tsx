import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import Navbar from "@/components/navbar/Navbar"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: testUser,
    isAuth: true,
    loading: false,
    logout: vi.fn(async () => true),
  }),
}))

vi.mock("@/components/feedback/NotificationsBell", () => ({
  default: () => <div />,
}))

vi.mock("@/components/layout/MessengerButton", () => ({
  default: () => <button type="button">Messenger</button>,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt }: { alt?: string }) => <img alt={alt ?? ""} />,
}))

describe("Navbar brand logo navigation guard", () => {
  let originalScrollToDescriptor: PropertyDescriptor | undefined

  beforeEach(() => {
    originalScrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo")
  })

  afterEach(() => {
    if (originalScrollToDescriptor) {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollToDescriptor)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
    }
    vi.restoreAllMocks()
  })

  it("scrolls smoothly to top (reduced motion not requested) without re-navigating or stripping query params when clicking the logo on dashboard", async () => {
    const user = userEvent.setup()
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    })

    const { router } = await renderWithRouter({
      ui: Navbar,
      path: "/dashboard",
      initialPath: "/dashboard?view=compact",
      extraRoutes: [{ path: "/news", Component: () => <div>News</div> }],
      authProvider: false,
    })

    const onBeforeNavigate = vi.fn()
    const unsubscribe = router.subscribe("onBeforeNavigate", onBeforeNavigate)
    try {
      await user.click(screen.getByRole("link", { name: "GUU Ecosystem — home page" }))

      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" })
      expect(onBeforeNavigate).not.toHaveBeenCalled()
      expect(router.state.location.href).toBe("/dashboard?view=compact")
    } finally {
      unsubscribe()
    }
  })
})
