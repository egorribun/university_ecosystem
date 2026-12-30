import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { buildVCardString } from "@/components/profile/profileUtils"
import enCommon from "@/i18n/locales/en/common.json"
import enProfile from "@/i18n/locales/en/profile.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { testUser } from "@/tests/mocks/handlers"
import type { User } from "@/types/User"

const studentUser: User = {
  ...testUser,
  id: "user-1",
  full_name: "Ada Lovelace",
  email: "ada@example.test",
  role: "student",
  avatar_url: "/media/avatar.png",
  profile_detail: { about: "Analyst", status: "Studying", telegram: "@ada" },
  education_path: { course: "2", institute: "Engines" },
}

const profileMocks = vi.hoisted(() => ({
  avatarInputRef: { current: null as HTMLInputElement | null },
  handleAvatarError: vi.fn(),
  triggerAvatarPick: vi.fn(),
  removeAvatar: vi.fn(),
  uploadAvatar: vi.fn(),
  setUser: vi.fn(),
  put: vi.fn(),
  user: null as User | null,
  loading: false,
}))

vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({
    value,
    "aria-hidden": ariaHidden,
    className,
  }: {
    value: string
    "aria-hidden"?: boolean | "true" | "false"
    className?: string
  }) => <svg role="img" aria-label={value} aria-hidden={ariaHidden} className={className} />,
}))

vi.mock("@/api/client", () => ({
  default: { put: profileMocks.put },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: profileMocks.user,
    loading: profileMocks.loading,
    setUser: profileMocks.setUser,
  }),
}))

vi.mock("@/pages/settings/hooks/useAvatarUpload", () => ({
  useAvatarUpload: () => ({
    avatarSrc: "https://example.test/avatar.png",
    handleError: profileMocks.handleAvatarError,
    triggerPick: profileMocks.triggerAvatarPick,
    busy: false,
    remove: profileMocks.removeAvatar,
    inputRef: profileMocks.avatarInputRef,
    upload: profileMocks.uploadAvatar,
  }),
}))

import { ProfileSection } from "../ProfileSection"

async function renderLazyProfile(props: { editRequested?: boolean; onEditEnd?: () => void } = {}) {
  const failedNamespaces: string[] = []
  const instance = createLazyI18n(
    {
      settings: enSettings,
      profile: enProfile,
      common: enCommon,
    },
    { ...SUSPENDING_LAZY_I18N, failedNamespaces }
  )
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (nextProps: { editRequested?: boolean; onEditEnd?: () => void } = {}) => (
    <QueryClientProvider client={queryClient}>
      <LazyMotion features={domAnimation}>
        <I18nextProvider i18n={instance}>
          <ProfileSection setSnackbar={vi.fn()} {...nextProps} />
        </I18nextProvider>
      </LazyMotion>
    </QueryClientProvider>
  )
  const view = render(wrap(props))
  await screen.findByRole("button", { name: enSettings.media.avatar.change })
  return {
    ...view,
    failedNamespaces,
    rerenderProfile: (nextProps: { editRequested?: boolean; onEditEnd?: () => void } = {}) =>
      view.rerender(wrap(nextProps)),
  }
}

describe("ProfileSection edge cases", () => {
  beforeEach(() => {
    rotateBrowserSession()
    vi.clearAllMocks()
    profileMocks.avatarInputRef.current = null
    profileMocks.user = studentUser
    profileMocks.loading = false
    profileMocks.put.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads translations lazily, renders avatar upload limits and image props, and keeps focus off Edit on initial mount", async () => {
    const { failedNamespaces } = await renderLazyProfile()

    expect(screen.getByText(enSettings.media.avatar.subtitle)).toBeInTheDocument()
    const editButton = screen.getByRole("button", { name: enProfile.buttons.edit })
    expect(editButton).not.toHaveFocus()
    expect(document.body).toHaveFocus()

    const avatarImg = screen.getByAltText("Ada Lovelace")
    expect(avatarImg).toHaveAttribute("referrerpolicy", "no-referrer")
    fireEvent.error(avatarImg)
    expect(profileMocks.handleAvatarError).toHaveBeenCalledOnce()
    expect(failedNamespaces).toEqual([])
  })

  it("does not steal focus on a later deep-link edit request after closing a user-started edit session", async () => {
    const user = userEvent.setup()
    const { rerenderProfile, failedNamespaces } = await renderLazyProfile({
      editRequested: false,
    })

    await user.click(screen.getByRole("button", { name: enProfile.buttons.edit }))
    expect(screen.getByRole("textbox", { name: enProfile.form.name })).toHaveFocus()

    await user.click(screen.getByRole("button", { name: enProfile.form.cancel }))
    const editButton = screen.getByRole("button", { name: enProfile.buttons.edit })
    expect(editButton).toHaveFocus()
    editButton.blur()
    expect(document.body).toHaveFocus()

    rerenderProfile({ editRequested: true })

    const nameInput = screen.getByRole("textbox", { name: enProfile.form.name })
    expect(nameInput).toBeInTheDocument()
    expect(nameInput).not.toHaveFocus()
    expect(failedNamespaces).toEqual([])
  })

  it("clears the QR vCard payload to an empty code if the signed-in user disappears while the dialog is open", async () => {
    const user = userEvent.setup()
    const { rerenderProfile, failedNamespaces } = await renderLazyProfile()

    await user.click(screen.getByRole("button", { name: enProfile.buttons.viewQR }))
    const dialog = screen.getByRole("dialog", { name: enProfile.dialog.qr.title })
    const qrSvg = within(dialog).getByRole("img", { hidden: true })
    expect(qrSvg).toHaveAttribute("aria-label", buildVCardString(studentUser))
    expect(qrSvg).toHaveAttribute("aria-hidden", "true")

    profileMocks.user = null
    rerenderProfile()

    expect(qrSvg).toHaveAttribute("aria-label", "")
    expect(failedNamespaces).toEqual([])
  })

  it("sizes the contact QR code and its wrapper to fit narrow dialogs", async () => {
    const user = userEvent.setup()
    await renderLazyProfile()

    await user.click(screen.getByRole("button", { name: enProfile.buttons.viewQR }))
    const dialog = screen.getByRole("dialog", { name: enProfile.dialog.qr.title })
    const qrSvg = within(dialog).getByRole("img", { hidden: true })
    expect(qrSvg.parentElement).toHaveClass("max-w-full")
    expect(qrSvg).toHaveClass("block", "h-auto", "max-w-full")
  })
})
