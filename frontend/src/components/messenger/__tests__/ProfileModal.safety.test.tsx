import { render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import type { UserPublicOut } from "@/api/generated"
import { ProfileModal } from "@/components/messenger/ProfileModal"
import { createI18nInstance } from "@/i18n/config"

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => (
    <img alt={alt ?? ""} src={srcRaw} />
  ),
}))

const baseUser: UserPublicOut = {
  id: "u-1",
  full_name: "Ada Lovelace",
  avatar_url: "/avatar.png",
  is_active: true,
}

function renderProfileModal(props: Parameters<typeof ProfileModal>[0]) {
  const i18n = createI18nInstance("en")
  return render(
    <I18nextProvider i18n={i18n}>
      <LazyMotion features={domAnimation}>
        <ProfileModal {...props} />
      </LazyMotion>
    </I18nextProvider>
  )
}

describe("ProfileModal defaults, accessibility, and avatar URL safety", () => {
  it("defaults loading to false when omitted", () => {
    const onClose = vi.fn()
    const i18n = createI18nInstance("en")
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <LazyMotion features={domAnimation}>
          <ProfileModal user={null} onClose={onClose} />
        </LazyMotion>
      </I18nextProvider>
    )

    expect(screen.queryByRole("dialog")).toBeNull()

    rerender(
      <I18nextProvider i18n={i18n}>
        <LazyMotion features={domAnimation}>
          <ProfileModal user={baseUser} onClose={onClose} />
        </LazyMotion>
      </I18nextProvider>
    )

    expect(screen.getByRole("dialog", { name: "Ada Lovelace" })).toBeInTheDocument()
    expect(screen.queryByText("Loading profile...")).toBeNull()
  })

  it("exposes the translated profile description on the dialog", () => {
    renderProfileModal({ user: baseUser, onClose: vi.fn() })

    const dialog = screen.getByRole("dialog", { name: "Ada Lovelace" })
    expect(dialog).toHaveAccessibleDescription("Profile")
  })

  it("trims surrounding whitespace on safe relative avatar URLs", () => {
    renderProfileModal({
      user: { ...baseUser, avatar_url: "  /avatar.png  " },
      onClose: vi.fn(),
    })

    expect(screen.getByRole("link", { name: "Avatar Open full size" })).toHaveAttribute(
      "href",
      "/avatar.png"
    )
  })

  it.each([
    ["NUL byte", `/avatar${String.fromCharCode(0x00)}.png`],
    ["unit separator 0x1f", `/avatar${String.fromCharCode(0x1f)}.png`],
    ["DEL character 0x7f", `/avatar${String.fromCharCode(0x7f)}.png`],
    ["embedded newline in HTTP URL", "https://cdn.example.test/\navatar.png"],
  ])("blocks avatar links containing %s", (_label, unsafeUrl) => {
    renderProfileModal({
      user: { ...baseUser, avatar_url: unsafeUrl },
      onClose: vi.fn(),
    })

    expect(screen.queryByRole("link", { name: "Avatar Open full size" })).toBeNull()
  })

  it("allows printable ASCII space (0x20) in relative avatar URLs", () => {
    renderProfileModal({
      user: { ...baseUser, avatar_url: "/avatar .png" },
      onClose: vi.fn(),
    })

    expect(screen.getByRole("link", { name: "Avatar Open full size" })).toHaveAttribute(
      "href",
      "/avatar .png"
    )
  })

  it.each([
    ["embedded http scheme", "proxy/https://cdn.example.test/avatar.png"],
    ["embedded data image path", "assets/data:image/png"],
    ["mailto query containing data image", "mailto:user@example.test?body=data:image/png"],
  ])("rejects unanchored avatar URLs (%s)", (_label, unsafeUrl) => {
    renderProfileModal({
      user: { ...baseUser, avatar_url: unsafeUrl },
      onClose: vi.fn(),
    })

    expect(screen.queryByRole("link", { name: "Avatar Open full size" })).toBeNull()
  })
})
