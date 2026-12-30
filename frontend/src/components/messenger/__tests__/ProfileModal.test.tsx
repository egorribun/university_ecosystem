import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, it, expect, vi } from "vitest"

import { ProfileModal } from "@/components/messenger/ProfileModal"
import { Dialog } from "@/components/ui/Dialog"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"
import type { User } from "@/types/User"

/**
 * ProfileModal unit tests.
 *
 * Covers a11y batch regression guards + ProfileModal contract:
 *  - Renders nothing when user is null.
 *  - Renders dialog with role=dialog + aria-modal + aria-labelledby.
 *  Close button has aria-label + min 44x44 touch (WCAG 2.5.8).
 *  - Escape key triggers onClose.
 *  - Backdrop click triggers onClose.
 *  - User state renders name + email + status badge.
 *
 * Mocking strategy:
 *  - Use the real focus trap to exercise Escape ownership and restoration.
 *  - react-i18next passes keys through verbatim.
 *  - SmartImage mocked as <img>.
 */

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, className, srcRaw }: { alt?: string; className?: string; srcRaw?: string }) => (
    <img alt={alt} className={className} src={srcRaw} />
  ),
}))

const mockUseMediaQuery = vi.hoisted(() => vi.fn(() => false))
vi.mock("@/hooks/useMediaQuery", () => ({ default: mockUseMediaQuery }))

const testUser: User = {
  id: "user-1",
  email: "test@example.com",
  full_name: "Test User",
  avatar_url: "/avatar.png",
  is_active: true,
  role: "student",
} as User

afterEach(async () => {
  mockUseMediaQuery.mockReturnValue(false)
  cleanup()
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
})

describe("ProfileModal", () => {
  it("renders nothing when user is null", () => {
    const { container } = render(<ProfileModal user={null} onClose={() => {}} />)
    // AnimatePresence renders nothing when its child returns false-ish.
    expect(container.firstChild).toBeNull()
  })

  it("renders dialog with proper ARIA when user is provided", () => {
    render(<ProfileModal user={testUser} onClose={() => {}} />)

    const dialog = screen.getByRole("dialog")
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy()

    // Heading id matches aria-labelledby
    const headingId = dialog.getAttribute("aria-labelledby")!
    const heading = document.getElementById(headingId)
    expect(heading?.textContent).toBe(testUser.full_name)
  })

  it("renders a flat dialog with a round avatar and no cover, blur or glass", () => {
    render(<ProfileModal user={testUser} onClose={() => {}} />)

    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveClass("rounded-xl", "border", "border-border-subtle", "bg-surface")
    expect(screen.getByAltText("Test User")).toHaveClass("rounded-full")
    const markup = document.body.innerHTML
    expect(markup).not.toMatch(/backdrop-blur|glass|gradient|shadow-xl|font-bold|sf-pro/u)
  })

  it("places the backdrop at modal layer and scrolls the body inside a capped dialog", () => {
    render(<ProfileModal user={testUser} onClose={() => {}} />)

    const dialog = screen.getByRole("dialog")
    const backdrop = dialog.parentElement!
    const heading = screen.getByRole("heading", { name: "Test User", level: 3 })
    const header = heading.parentElement!
    const body = header.nextElementSibling as HTMLElement

    expect(backdrop).toHaveAttribute("role", "presentation")
    expect(body).toBeInstanceOf(HTMLElement)
    expectBaseUtility(backdrop, "z-index", "var(--z-modal)")
    expectBaseUtility(dialog, "max-height", "calc(100dvh - 2rem)")
    expectBaseUtility(dialog, "display", "flex")
    expectBaseUtility(dialog, "flex-direction", "column")
    expectBaseUtility(header, "flex-shrink", "0")
    expectBaseUtility(body, "min-height", "0")
    expectBaseUtility(body, "overflow-y", "auto")
  })

  it("makes the scrollable body keyboard-focusable when the user has no avatar", () => {
    render(<ProfileModal user={{ ...testUser, avatar_url: null }} onClose={() => {}} />)

    const dialog = screen.getByRole("dialog")
    const titleId = dialog.getAttribute("aria-labelledby")!
    const heading = screen.getByRole("heading", { name: "Test User", level: 3 })
    const header = heading.parentElement!
    const body = header.nextElementSibling as HTMLElement

    expect(body).toHaveClass("min-h-0", "overflow-y-auto")
    expectBaseUtility(body, "min-height", "0")
    expectBaseUtility(body, "overflow-y", "auto")
    expect(body).toHaveAttribute("tabindex", "0")
    expect(body).toHaveAttribute("role", "region")
    expect(body).toHaveAttribute("aria-labelledby", titleId)
    expect(screen.getByRole("region", { name: "Test User" })).toBe(body)
    expect(body.className).toMatch(/focus-visible:ring/)
  })

  it("omits tabindex from the scrollable body when a valid avatar link is present", () => {
    render(
      <ProfileModal
        user={{ ...testUser, avatar_url: "https://example.com/avatar.jpg" }}
        onClose={() => {}}
      />
    )

    const heading = screen.getByRole("heading", { name: "Test User", level: 3 })
    const body = heading.parentElement!.nextElementSibling as HTMLElement

    expect(body).not.toHaveAttribute("tabindex")
  })

  it("close button has proper aria-label + 44x44 touch target", () => {
    render(<ProfileModal user={testUser} onClose={() => {}} />)

    const closeButton = screen.getByRole("button", { name: "common:buttons.close" })
    expect(closeButton).toBeTruthy()
    expect(closeButton.className).toContain("min-h-[44px]")
    expect(closeButton.className).toContain("min-w-[44px]")
  })

  it("calls onClose once for Escape", () => {
    const onClose = vi.fn()
    render(<ProfileModal user={testUser} onClose={onClose} />)

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("leaves Escape to the top dialog when a second modal is open", () => {
    const onCloseProfile = vi.fn()
    const onCloseTop = vi.fn()
    const content = (topOpen: boolean) => (
      <>
        <ProfileModal user={testUser} onClose={onCloseProfile} />
        <Dialog open={topOpen} onClose={onCloseTop} title="Another modal">
          Other content
        </Dialog>
      </>
    )
    const view = render(content(false))
    view.rerender(content(true))

    fireEvent.keyDown(screen.getByRole("dialog", { name: "Another modal" }), { key: "Escape" })
    expect(onCloseTop).toHaveBeenCalledOnce()
    expect(onCloseProfile).not.toHaveBeenCalled()
  })

  it("does not handle Escape after the profile is closed", () => {
    const onClose = vi.fn()
    const view = render(<ProfileModal user={testUser} onClose={onClose} />)
    view.rerender(<ProfileModal user={null} onClose={onClose} />)

    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("ignores non-Escape keys and closes from the close button", () => {
    const onClose = vi.fn()
    render(<ProfileModal user={testUser} onClose={onClose} />)

    fireEvent.keyDown(document, { key: "Enter" })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.close" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("backdrop click triggers onClose", () => {
    const onClose = vi.fn()
    render(<ProfileModal user={testUser} onClose={onClose} />)

    // role="presentation" backdrop
    const backdrop = document.querySelector('[role="presentation"]')
    expect(backdrop).toBeTruthy()
    fireEvent.click(backdrop!)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("dialog click does NOT propagate to backdrop (stopPropagation)", () => {
    const onClose = vi.fn()
    render(<ProfileModal user={testUser} onClose={onClose} />)

    const dialog = screen.getByRole("dialog")
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("user state renders email + status badge with data-status=online", () => {
    render(<ProfileModal user={testUser} onClose={() => {}} />)

    expect(screen.getByText(testUser.email)).toBeTruthy()
    const statusBadge = document.querySelector('[data-status="online"]')
    expect(statusBadge).toBeTruthy()
  })

  it("omits the email line when the public profile carries no email", () => {
    const publicUser = {
      id: testUser.id,
      full_name: testUser.full_name,
      avatar_url: testUser.avatar_url,
      is_active: testUser.is_active,
    }
    const { baseElement } = render(<ProfileModal user={publicUser} onClose={() => {}} />)

    expect(baseElement.querySelector("h4")?.textContent).toBe(testUser.full_name)
    expect(screen.queryByText(testUser.email)).toBeNull()
    // No empty email paragraph follows the name heading.
    expect(baseElement.querySelector("h4 + p")).toBeNull()
  })

  it("omits the email line when the email is empty", () => {
    const { baseElement } = render(
      <ProfileModal user={{ ...testUser, email: "" }} onClose={() => {}} />
    )

    expect(baseElement.querySelector("h4 + p")).toBeNull()
  })

  it("user state renders status badge with data-status=offline when inactive", () => {
    const inactiveUser = { ...testUser, is_active: false }
    render(<ProfileModal user={inactiveUser} onClose={() => {}} />)

    const statusBadge = document.querySelector('[data-status="offline"]')
    expect(statusBadge).toBeTruthy()
  })

  it("uses safe title/avatar fallbacks and reduced-motion animation branches", () => {
    mockUseMediaQuery.mockReturnValue(true)
    const user = { ...testUser, full_name: "", avatar_url: undefined, is_active: false }
    render(<ProfileModal user={user} onClose={vi.fn()} />)

    expect(screen.getByRole("heading", { name: "messenger:profile" })).toBeInTheDocument()
    expect(screen.getByAltText("")).toHaveAttribute("src", "/fallbacks/default_avatar.png")
    expect(screen.queryByText("messenger:viewAvatar")).not.toBeInTheDocument()
  })

  it("uses an empty image alt for a null profile name", () => {
    render(<ProfileModal user={{ ...testUser, full_name: null }} onClose={vi.fn()} />)

    expect(screen.getByAltText("")).toBeInTheDocument()
  })

  it("exposes the avatar link only when an avatar exists and preserves status semantics", () => {
    const onClose = vi.fn()
    const { rerender } = render(<ProfileModal user={testUser} onClose={onClose} />)

    const avatarLink = screen.getByRole("link", { name: /messenger:viewAvatar/ })
    expect(avatarLink).toHaveAttribute("href", "/avatar.png")
    expect(avatarLink).toHaveAttribute("target", "_blank")
    expect(avatarLink).toHaveAttribute("rel", "noopener noreferrer")
    expect(document.querySelector('[data-status="online"]')).toBeInTheDocument()
    expect(document.querySelector(".messenger-online-indicator")).toBeInTheDocument()

    const inactive = { ...testUser, avatar_url: null, is_active: false }
    rerender(<ProfileModal user={inactive} onClose={onClose} />)
    expect(screen.queryByRole("link", { name: /messenger:viewAvatar/ })).toBeNull()
    expect(document.querySelector('[data-status="offline"]')).toBeInTheDocument()
    expect(document.querySelector(".messenger-online-indicator")).toBeNull()
  })

  it("consumes the Escape key it handles", () => {
    render(<ProfileModal user={testUser} onClose={vi.fn()} />)
    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false)
  })

  it("labels the status and avatar tiles and colours the presence dot by state", () => {
    const { rerender } = render(<ProfileModal user={testUser} onClose={vi.fn()} />)
    const online = document.querySelector('[data-status="online"]')!

    expect(screen.getByText("messenger:status")).toBeInTheDocument()
    expect(screen.getByText("messenger:avatar")).toBeInTheDocument()
    expect(online).toHaveTextContent("common:active")
    expect((online.querySelector('[aria-hidden="true"]') as HTMLElement).style.background).toBe(
      "var(--messenger-status-online-text)"
    )

    rerender(<ProfileModal user={{ ...testUser, is_active: false }} onClose={vi.fn()} />)
    const offline = document.querySelector('[data-status="offline"]')!
    expect(offline).toHaveTextContent("common:inactive")
    expect((offline.querySelector('[aria-hidden="true"]') as HTMLElement).style.background).toBe(
      "var(--messenger-status-offline-text)"
    )
  })

  it.each([
    "javascript:alert(1)",
    "java\tscript:alert(1)",
    "\u0001javascript:alert(1)",
    "java\u007fscript:alert(1)",
    "vbscript:msgbox(1)",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data\t:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "//evil.example/avatar.png",
    ["https://user", "pass@example.com/avatar.png"].join(":"),
  ])("blocks unsafe avatar_url links (%s)", (unsafeUrl) => {
    render(<ProfileModal user={{ ...testUser, avatar_url: unsafeUrl }} onClose={vi.fn()} />)
    expect(screen.queryByRole("link", { name: /messenger:viewAvatar/ })).toBeNull()
  })

  it.each([
    ["https://cdn.example.com/avatar.png", "https://cdn.example.com/avatar.png"],
    ["http://cdn.example.com/avatar.png", "http://cdn.example.com/avatar.png"],
    ["data:image/png;base64,iVBORw0KGgo=", "data:image/png;base64,iVBORw0KGgo="],
  ])("preserves safe avatar_url links (%s)", (avatarUrl, expectedHref) => {
    render(<ProfileModal user={{ ...testUser, avatar_url: avatarUrl }} onClose={vi.fn()} />)
    expect(screen.getByRole("link", { name: /messenger:viewAvatar/ })).toHaveAttribute(
      "href",
      expectedHref
    )
  })
})
