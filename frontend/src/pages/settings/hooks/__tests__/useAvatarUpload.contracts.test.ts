import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import { createHookWrapper } from "@/tests/helpers/testHarness"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  loading: false,
  setUser: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
  fetchCurrentUser: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: { post: mocks.post, delete: mocks.delete },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: mocks.loading, setUser: mocks.setUser }),
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: mocks.fetchCurrentUser,
}))

import { useAvatarUpload } from "../useAvatarUpload"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const makeUser = (id: string): User => ({
  id,
  email: `${id}@example.test`,
  is_active: true,
  avatar_url: `/media/${id}.png`,
})

function makeDeferredImageFile(name: string) {
  let resolveBuffer!: (buffer: ArrayBuffer) => void
  const pending = new Promise<ArrayBuffer>((resolve) => {
    resolveBuffer = resolve
  })
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
  return { file, resolveBuffer }
}

describe("useAvatarUpload contracts", () => {
  beforeEach(() => {
    rotateBrowserSession()
    mocks.user = makeUser("user-1")
    mocks.loading = false
    mocks.setUser.mockReset()
    mocks.post.mockReset().mockResolvedValue({ data: {} })
    mocks.delete.mockReset().mockResolvedValue({ data: {} })
    mocks.fetchCurrentUser.mockReset().mockImplementation(async () => mocks.user)
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:avatar-contract")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("keeps the new account upload lock when an older account upload settles during header validation", async () => {
    const syncI18n = await createSyncI18n(
      { en: { settings: enSettings, common: enCommon } },
      { ns: ["settings", "common"], defaultNS: "settings" }
    )
    const { wrapper } = createHookWrapper(syncI18n)
    const { result, rerender } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

    const stale = makeDeferredImageFile("stale.png")
    const firstNext = makeDeferredImageFile("first-next.png")
    const duplicateNext = new File([PNG_BYTES], "duplicate-next.png", { type: "image/png" })

    let staleOp!: Promise<void>
    let firstNextOp!: Promise<void>
    let duplicateNextOp!: Promise<void>

    act(() => {
      staleOp = result.current.upload(stale.file)
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-2")
    rerender()

    act(() => {
      firstNextOp = result.current.upload(firstNext.file)
    })

    await act(async () => {
      stale.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await staleOp
    })

    act(() => {
      duplicateNextOp = result.current.upload(duplicateNext)
    })

    await act(async () => {
      firstNext.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await Promise.all([firstNextOp, duplicateNextOp])
    })

    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect((mocks.post.mock.calls[0]?.[1] as FormData).get("file")).toBe(firstNext.file)
  })
})
