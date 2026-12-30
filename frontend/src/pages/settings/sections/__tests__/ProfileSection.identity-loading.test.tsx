import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LazyMotion, domAnimation } from "framer-motion"
import { beforeEach, describe, expect, it, vi } from "vitest"

const profileState = vi.hoisted(() => ({
  avatarInputRef: { current: null as HTMLInputElement | null },
  identityLoading: false,
  userId: "8b1f0c3e-5d2a-4e7b-9c41-2f6a8d0e1b35",
  avatarBusy: false,
  triggerAvatarPick: vi.fn(),
  removeAvatar: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ru" } }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: {
      id: profileState.userId,
      full_name: "Test User",
      email: "test.user@example.test",
      avatar_url: "/media/avatar.png",
    },
    loading: profileState.identityLoading,
    setUser: vi.fn(),
  }),
}))

vi.mock("@/pages/settings/hooks/useAvatarUpload", () => ({
  useAvatarUpload: () => ({
    avatarSrc: "https://example.test/avatar.png",
    handleError: vi.fn(),
    triggerPick: profileState.triggerAvatarPick,
    busy: profileState.avatarBusy,
    remove: profileState.removeAvatar,
    inputRef: profileState.avatarInputRef,
    upload: vi.fn(),
  }),
}))

import { ProfileSection } from "../ProfileSection"

const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
let queryClient = createQueryClient()

const view = (editRequested = false) => (
  <QueryClientProvider client={queryClient}>
    <LazyMotion features={domAnimation}>
      <ProfileSection setSnackbar={vi.fn()} editRequested={editRequested} />
    </LazyMotion>
  </QueryClientProvider>
)

beforeEach(() => {
  queryClient = createQueryClient()
  vi.clearAllMocks()
  profileState.identityLoading = false
  profileState.userId = "8b1f0c3e-5d2a-4e7b-9c41-2f6a8d0e1b35"
  profileState.avatarBusy = false
  profileState.avatarInputRef.current = null
})

describe("ProfileSection identity readiness", () => {
  it("blocks avatar actions until identity is ready, including repeated loading", async () => {
    const user = userEvent.setup()
    profileState.identityLoading = true
    const { rerender } = render(view())
    const change = screen.getByRole("button", { name: "settings:media.avatar.change" })
    const remove = screen.getByRole("button", { name: "settings:media.avatar.delete" })

    expect(change).toBeDisabled()
    expect(remove).toBeDisabled()
    await user.click(change)
    await user.click(remove)
    expect(profileState.triggerAvatarPick).not.toHaveBeenCalled()
    expect(profileState.removeAvatar).not.toHaveBeenCalled()

    profileState.identityLoading = false
    rerender(view())
    expect(change).toBeEnabled()
    expect(remove).toBeEnabled()
    await user.click(change)
    await user.click(remove)
    expect(profileState.triggerAvatarPick).toHaveBeenCalledTimes(1)
    expect(profileState.removeAvatar).toHaveBeenCalledTimes(1)

    profileState.identityLoading = true
    rerender(view())
    expect(change).toBeDisabled()
    expect(remove).toBeDisabled()

    profileState.identityLoading = false
    profileState.avatarBusy = true
    rerender(view())
    expect(change).toBeDisabled()
    expect(remove).toBeDisabled()
  })

  it.each([
    ["the server-render role stub", "ssr-stub"],
    ["the encrypted-cache placeholder", "-1"],
  ])("keeps profile actions disabled for %s until the confirmed account arrives", async (_, id) => {
    const user = userEvent.setup()
    profileState.userId = id
    const { rerender } = render(view())
    const change = screen.getByRole("button", { name: "settings:media.avatar.change" })
    const remove = screen.getByRole("button", { name: "settings:media.avatar.delete" })
    const copyEmail = screen.getByRole("button", { name: "test.user@example.test" })

    // Loading has finished, but the click would be dropped by the session guard.
    expect(change).toBeDisabled()
    expect(remove).toBeDisabled()
    expect(copyEmail).toBeDisabled()
    await user.click(remove)
    expect(profileState.removeAvatar).not.toHaveBeenCalled()

    profileState.userId = "8b1f0c3e-5d2a-4e7b-9c41-2f6a8d0e1b35"
    rerender(view())
    expect(change).toBeEnabled()
    expect(remove).toBeEnabled()
    expect(copyEmail).toBeEnabled()
    await user.click(remove)
    expect(profileState.removeAvatar).toHaveBeenCalledTimes(1)
  })

  it("keeps the editor save disabled while the identity is still loading", () => {
    profileState.identityLoading = true
    const { rerender } = render(view(true))
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "profile:form.cancel" })).toBeEnabled()

    profileState.identityLoading = false
    rerender(view(true))
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeEnabled()
  })
})
