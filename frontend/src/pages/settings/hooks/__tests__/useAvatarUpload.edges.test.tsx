import { createLazyI18n, createSyncI18n } from "@/tests/helpers/lazyI18n"
import { createHookWrapper, deferred } from "@/tests/helpers/testHarness"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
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

function makeUser(id: string, avatarUrl: string | null = `/media/${id}.png`): User {
  return {
    id,
    email: `${id}@example.test`,
    is_active: true,
    avatar_url: avatarUrl,
  }
}

function createSettingsI18n() {
  return createSyncI18n(
    { en: { settings: enSettings, common: enCommon } },
    { ns: ["settings", "common"], defaultNS: "settings" }
  )
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
])
const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

const imageFile = (name = "photo.png") => new File([PNG_BYTES], name, { type: "image/png" })
const emptyJpeg = () => new File([], "empty.jpg", { type: "image/jpeg" })

function makeDeferredHeaderFile(name: string, bytes: Uint8Array<ArrayBuffer>, type: string) {
  const pending = deferred<ArrayBuffer>()
  const file = new File([bytes], name, { type })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending.promise } as Blob)
  return { file, pending }
}

function expectUploadedFile(callIndex: number, expectedFile: File) {
  const body = mocks.post.mock.calls[callIndex]?.[1]
  if (!(body instanceof FormData)) throw new Error("Expected multipart FormData payload")
  expect(body.get("file")).toBe(expectedFile)
}

describe("useAvatarUpload edge gaps", () => {
  let previewSequence = 0

  beforeEach(() => {
    previewSequence = 0
    rotateBrowserSession()
    mocks.user = makeUser("user-1")
    mocks.loading = false
    mocks.setUser.mockReset()
    mocks.post.mockReset().mockResolvedValue({ data: {} })
    mocks.delete.mockReset().mockResolvedValue({ data: {} })
    mocks.fetchCurrentUser.mockReset().mockImplementation(async () => mocks.user)
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:preview-${++previewSequence}`)
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads the common namespace lazily without defaultNS for empty-file errors", async () => {
    const setSnackbar = vi.fn()
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      {
        loading: "microtask",
        suspense: true,
        fallbackLanguage: "en",
        defaultNS: false,
        failedNamespaces,
      }
    )
    const { wrapper } = createHookWrapper(lazyI18n)
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    await waitFor(() => expect(result.current).not.toBeNull())
    expect(failedNamespaces).toEqual([])

    await act(async () => {
      await result.current.upload(emptyJpeg())
    })

    expect(mocks.post).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: enCommon.errors.emptyFile,
      severity: "error",
    })
  })

  it("clears the upload lock on session change even if the generation returns", async () => {
    const stalePost = deferred<{ data: object }>()
    mocks.post.mockReturnValueOnce(stalePost.promise).mockResolvedValueOnce({ data: {} })
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    let staleOp!: Promise<void>
    act(() => {
      staleOp = result.current.upload(imageFile("stale.png"))
    })
    await waitFor(() => expect(result.current.busy).toBe(true))

    const originalGeneration = localStorage.getItem(SESSION_GENERATION_KEY)
    try {
      await act(async () => {
        localStorage.setItem(
          SESSION_GENERATION_KEY,
          JSON.stringify({ nonce: "other-tab", hash: null })
        )
        window.dispatchEvent(new StorageEvent("storage", { key: SESSION_GENERATION_KEY }))
        await Promise.resolve()
      })
      expect(result.current.busy).toBe(false)

      await act(async () => {
        if (originalGeneration === null) localStorage.removeItem(SESSION_GENERATION_KEY)
        else localStorage.setItem(SESSION_GENERATION_KEY, originalGeneration)
        window.dispatchEvent(new StorageEvent("storage", { key: SESSION_GENERATION_KEY }))
        await Promise.resolve()
      })

      const nextFile = imageFile("next.png")
      await act(async () => {
        await result.current.upload(nextFile)
      })

      expect(mocks.post).toHaveBeenCalledTimes(2)
      expectUploadedFile(1, nextFile)
      expect(setSnackbar).toHaveBeenCalledWith({
        text: enSettings.media.avatar.updated,
        severity: "success",
      })
    } finally {
      if (originalGeneration === null) localStorage.removeItem(SESSION_GENERATION_KEY)
      else localStorage.setItem(SESSION_GENERATION_KEY, originalGeneration)
      await act(async () => {
        rotateBrowserSession()
        stalePost.resolve({ data: {} })
        await staleOp
      })
    }
  })

  it("suppresses validation feedback when a bad header check settles post-switch", async () => {
    const stale = makeDeferredHeaderFile("bad.jpg", HEIC_BYTES, "image/jpeg")
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(createSettingsI18n())
    const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    let staleOp!: Promise<void>
    act(() => {
      staleOp = result.current.upload(stale.file)
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-2")
    rerender()

    await act(async () => {
      stale.pending.resolve(HEIC_BYTES.buffer.slice(0))
      await staleOp
    })

    expect(setSnackbar).not.toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)
  })

  it("catches preview creation failures, reports uploadFailed, and allows retrying", async () => {
    vi.spyOn(URL, "createObjectURL").mockImplementationOnce(() => {
      throw new Error("preview unavailable")
    })
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    await act(async () => {
      await result.current.upload(imageFile("first.png"))
    })

    expect(mocks.post).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: enSettings.media.avatar.uploadFailed,
      severity: "error",
    })

    const retryFile = imageFile("retry.png")
    await act(async () => {
      await result.current.upload(retryFile)
    })

    expect(mocks.post).toHaveBeenCalledOnce()
    expectUploadedFile(0, retryFile)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.media.avatar.updated,
      severity: "success",
    })
  })

  it("keeps the next account upload lock when an obsolete upload settles", async () => {
    const stale = makeDeferredHeaderFile("stale.png", PNG_BYTES, "image/png")
    const next = makeDeferredHeaderFile("next.png", PNG_BYTES, "image/png")
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(createSettingsI18n())
    const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    let staleOp!: Promise<void>
    act(() => {
      staleOp = result.current.upload(stale.file)
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-2")
    rerender()

    let nextOp!: Promise<void>
    act(() => {
      nextOp = result.current.upload(next.file)
    })

    await act(async () => {
      stale.pending.resolve(PNG_BYTES.buffer.slice(0))
      await staleOp
    })

    let thirdOp!: Promise<void>
    act(() => {
      thirdOp = result.current.upload(imageFile("third.png"))
    })

    await act(async () => {
      next.pending.resolve(PNG_BYTES.buffer.slice(0))
      await Promise.all([nextOp, thirdOp])
    })

    expect(mocks.post).toHaveBeenCalledTimes(1)
    expectUploadedFile(0, next.file)
    expect(result.current.busy).toBe(false)
    expect(setSnackbar).toHaveBeenCalledTimes(1)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: enSettings.media.avatar.updated,
      severity: "success",
    })
  })
})
