import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { IMAGE_UPLOAD_ACCEPT } from "@/constants/uploads"

const profileState = vi.hoisted(() => ({
  avatarInputRef: { current: null as HTMLInputElement | null },
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-1", full_name: "Ada Lovelace", email: "ada@example.test" },
    loading: false,
    setUser: vi.fn(),
  }),
}))
vi.mock("@/pages/settings/hooks/useAvatarUpload", () => ({
  useAvatarUpload: () => ({
    avatarSrc: "https://example.test/avatar.png",
    handleError: vi.fn(),
    triggerPick: vi.fn(),
    busy: false,
    remove: vi.fn(),
    inputRef: profileState.avatarInputRef,
    upload: vi.fn(),
  }),
}))

import { ProfileSection } from "../ProfileSection"

const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
let queryClient = createQueryClient()

beforeEach(() => {
  queryClient = createQueryClient()
  profileState.avatarInputRef.current = null
})

describe("ProfileSection contracts", () => {
  it("restricts the avatar file input to supported image MIME types", () => {
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <LazyMotion features={domAnimation}>
          <ProfileSection setSnackbar={vi.fn()} />
        </LazyMotion>
      </QueryClientProvider>
    )

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')
    expect(input).toHaveAttribute("accept", IMAGE_UPLOAD_ACCEPT)
    expect(input).toHaveAttribute("accept", "image/jpeg,image/png,image/webp")
  })
})
