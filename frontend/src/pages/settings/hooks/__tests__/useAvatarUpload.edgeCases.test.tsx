import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createLazyI18n, createSyncI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { createHookWrapper, deferred } from "@/tests/helpers/testHarness"
import { I18nextProvider } from "react-i18next"
import { renderToStaticMarkup } from "react-dom/server"
import { act, cleanup, renderHook, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { MAX_IMAGE_UPLOAD_BYTES } from "@/constants/uploads"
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

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const bytesForMime = (type: string) => {
  const lower = type.toLowerCase()
  if (lower === "image/jpeg") return JPEG_BYTES
  if (lower === "image/webp") return WEBP_BYTES
  return PNG_BYTES
}

const emptyJpeg = () => new File([], "empty.jpg", { type: "image/jpeg" })
const fakeHeicAsJpeg = () =>
  new File(
    [new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])],
    "photo.jpg",
    { type: "image/jpeg" }
  )

const imageFile = (name = "photo.png") => new File([PNG_BYTES], name, { type: "image/png" })

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

function makeImageWithSize(size: number, type = "image/png", name = "photo.png") {
  const file = new File([bytesForMime(type)], name, { type })
  // Spec-compliant File constructors lowercase type, so set the raw value directly.
  Object.defineProperty(file, "type", { value: type })
  Object.defineProperty(file, "size", { value: size })
  return file
}

function withOtherTabSession(run: () => Promise<void> | void) {
  const previous = localStorage.getItem(SESSION_GENERATION_KEY)
  localStorage.setItem(SESSION_GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
  const restore = () => {
    if (previous === null) localStorage.removeItem(SESSION_GENERATION_KEY)
    else localStorage.setItem(SESSION_GENERATION_KEY, previous)
  }
  try {
    const result = run()
    if (result instanceof Promise) return result.finally(restore)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

describe("useAvatarUpload edge cases", () => {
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
    vi.useRealTimers()
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads the settings namespace lazily and reports localized format validation feedback", async () => {
    const setSnackbar = vi.fn()
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const { wrapper } = createHookWrapper(lazyI18n)
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    await waitFor(() => expect(result.current).not.toBeNull())
    expect(failedNamespaces).toEqual([])

    await act(async () => {
      await result.current.upload(new File(["plain"], "notes.txt", { type: "text/plain" }))
    })
    expect(setSnackbar).toHaveBeenCalledWith({
      text: enSettings.media.validation.supportedFormats,
      severity: "error",
    })
  })

  it("starts idle before mount effects run during server rendering", async () => {
    const syncI18n = await createSettingsI18n()
    const queryClient = new QueryClient()
    function AvatarActionButton() {
      const { busy } = useAvatarUpload(vi.fn())
      return (
        <button type="button" disabled={busy}>
          Change photo
        </button>
      )
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={syncI18n}>
          <AvatarActionButton />
        </I18nextProvider>
      </QueryClientProvider>
    )
    const ssrContainer = document.createElement("div")
    ssrContainer.innerHTML = html

    expect(within(ssrContainer).getByRole("button", { name: "Change photo" })).toBeEnabled()
  })

  it("revokes and clears an active local preview immediately when switching accounts mid-upload", async () => {
    const pendingUpload = deferred<{ data: object }>()
    mocks.post.mockReturnValueOnce(pendingUpload.promise)
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result, rerender } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

    let operation!: Promise<void>
    act(() => {
      operation = result.current.upload(imageFile())
    })
    await waitFor(() => expect(result.current.avatarSrc).toBe("blob:preview-1"))

    rotateBrowserSession()
    mocks.user = makeUser("user-2", "/media/user-2.png")
    rerender()

    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview-1")
    expect(result.current.avatarSrc).toContain("/media/user-2.png")

    await act(async () => {
      pendingUpload.resolve({ data: {} })
      await operation
    })
  })

  it.each(["upload", "remove"] as const)(
    "does not ask for a profile when the account changes before the %s is answered",
    async (operation) => {
      const pending = deferred<{ data: object }>()
      mocks.post.mockReturnValueOnce(pending.promise)
      mocks.delete.mockReturnValueOnce(pending.promise)
      const setSnackbar = vi.fn()
      const { queryClient, wrapper } = createHookWrapper(await createSettingsI18n())
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
      const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

      let running!: Promise<void>
      act(() => {
        running =
          operation === "upload" ? result.current.upload(imageFile()) : result.current.remove()
      })
      await waitFor(() =>
        expect(operation === "upload" ? mocks.post : mocks.delete).toHaveBeenCalledOnce()
      )
      rotateBrowserSession()
      mocks.user = makeUser("user-2")
      rerender()
      await act(async () => {
        pending.resolve({ data: {} })
        await running
      })

      expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
      expect(mocks.setUser).not.toHaveBeenCalled()
      expect(setSnackbar).not.toHaveBeenCalled()
      expect(invalidateSpy).not.toHaveBeenCalled()
    }
  )

  it("reports busy while upload and remove mutations are in flight", async () => {
    const pendingUpload = deferred<{ data: object }>()
    const pendingRemove = deferred<{ data: object }>()
    mocks.post.mockReturnValueOnce(pendingUpload.promise)
    mocks.delete.mockReturnValueOnce(pendingRemove.promise)
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

    let uploadOp!: Promise<void>
    act(() => {
      uploadOp = result.current.upload(imageFile())
    })
    await waitFor(() => expect(result.current.busy).toBe(true))

    await act(async () => {
      pendingUpload.resolve({ data: {} })
      await uploadOp
    })
    expect(result.current.busy).toBe(false)

    let removeOp!: Promise<void>
    act(() => {
      removeOp = result.current.remove()
    })
    expect(result.current.busy).toBe(true)

    await act(async () => {
      pendingRemove.resolve({ data: {} })
      await removeOp
    })
    expect(result.current.busy).toBe(false)
  })

  it("advances the cache-busting version monotonically on upload and remove within the same clock tick and after clock jumps", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })
    expect(result.current.avatarSrc).toContain("_v=1700000000000")

    await act(async () => {
      await result.current.upload(imageFile())
    })
    expect(result.current.avatarSrc).toContain("_v=1700000000001")

    vi.setSystemTime(1_700_000_005_000)
    await act(async () => {
      await result.current.upload(imageFile("later.png"))
    })
    expect(result.current.avatarSrc).toContain("_v=1700000005000")

    await act(async () => {
      await result.current.remove()
    })
    expect(result.current.avatarSrc).toContain("_v=1700000005001")

    vi.setSystemTime(1_700_000_010_000)
    await act(async () => {
      await result.current.remove()
    })
    expect(result.current.avatarSrc).toContain("_v=1700000010000")
  })

  it.each(["upload", "remove"] as const)(
    "does not let an obsolete %s settlement clear the next account's active upload state",
    async (action) => {
      const obsoletePending = deferred<{ data: object }>()
      const activePending = deferred<{ data: object }>()
      if (action === "upload") {
        mocks.post
          .mockReturnValueOnce(obsoletePending.promise)
          .mockReturnValueOnce(activePending.promise)
      } else {
        mocks.delete.mockReturnValueOnce(obsoletePending.promise)
        mocks.post.mockReturnValueOnce(activePending.promise)
      }

      const syncI18n = await createSettingsI18n()
      const { wrapper } = createHookWrapper(syncI18n)
      const { result, rerender } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

      let obsoleteOp!: Promise<void>
      act(() => {
        obsoleteOp =
          action === "upload" ? result.current.upload(imageFile()) : result.current.remove()
      })
      await waitFor(() => expect(result.current.busy).toBe(true))

      rotateBrowserSession()
      mocks.user = makeUser("user-2")
      rerender()
      expect(result.current.busy).toBe(false)

      let activeOp!: Promise<void>
      act(() => {
        activeOp = result.current.upload(imageFile("account-b.png"))
      })
      await waitFor(() => expect(result.current.avatarSrc).toMatch(/^blob:preview-/u))
      const activePreview = result.current.avatarSrc
      expect(result.current.busy).toBe(true)

      await act(async () => {
        obsoletePending.resolve({ data: {} })
        await obsoleteOp
      })

      expect(result.current.busy).toBe(true)
      expect(result.current.avatarSrc).toBe(activePreview)

      await act(async () => {
        activePending.resolve({ data: {} })
        await activeOp
      })
      expect(result.current.busy).toBe(false)
    }
  )

  it("refreshes upload and remove callbacks when the account changes so the new account can mutate", async () => {
    const setSnackbar = vi.fn()
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    rotateBrowserSession()
    mocks.user = makeUser("user-2")
    rerender()

    await act(async () => {
      await result.current.upload(imageFile("user-2.png"))
    })
    expect(mocks.post).toHaveBeenCalledOnce()
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.media.avatar.updated,
      severity: "success",
    })

    await act(async () => {
      await result.current.remove()
    })
    expect(mocks.delete).toHaveBeenCalledOnce()
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.media.avatar.deleted,
      severity: "success",
    })
  })

  it("clears img.onerror on image load failure so a broken fallback cannot trigger an infinite error loop", async () => {
    const syncI18n = await createSettingsI18n()
    const { wrapper } = createHookWrapper(syncI18n)
    const { result } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

    const img = document.createElement("img")
    const onError = vi.fn()
    img.onerror = onError

    act(() => {
      result.current.handleError({
        currentTarget: img,
      } as React.SyntheticEvent<HTMLImageElement>)
    })

    expect(img.onerror).toBeNull()
    expect(img.getAttribute("src")).toBe(AVATAR_PLACEHOLDER_URL)
    expect(onError).not.toHaveBeenCalled()
  })

  it("falls back to the placeholder avatar when the user has no avatar URL and triggers the hidden file input", async () => {
    mocks.user = makeUser("user-1", null)
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

    expect(result.current.avatarSrc).toBe(AVATAR_PLACEHOLDER_URL)
    expect(() => result.current.triggerPick()).not.toThrow()

    const input = document.createElement("input")
    input.type = "file"
    const clickSpy = vi.spyOn(input, "click")
    result.current.inputRef.current = input
    act(() => {
      result.current.triggerPick()
    })
    expect(clickSpy).toHaveBeenCalledOnce()
  })

  it("shows the placeholder instead of an avatar address that is not safe to load", async () => {
    mocks.user = makeUser("user-1", "javascript:alert(1)")
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(vi.fn()), { wrapper })

    expect(result.current.avatarSrc).toBe(AVATAR_PLACEHOLDER_URL)
  })

  it.each(["IMAGE/PNG", "IMAGE/JPEG", "IMAGE/WEBP"] as const)(
    "accepts uppercase MIME type %s and uploads the file as multipart form data",
    async (mimeType) => {
      const setSnackbar = vi.fn()
      const file = makeImageWithSize(1024, mimeType, "upper.img")
      const { wrapper } = createHookWrapper(await createSettingsI18n())
      const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

      await act(async () => {
        await result.current.upload(file)
      })

      expect(mocks.post).toHaveBeenCalledOnce()
      const [url, body, config] = mocks.post.mock.calls[0] ?? []
      expect(url).toBe("/users/me/avatar")
      if (!(body instanceof FormData)) throw new Error("Expected multipart FormData payload")
      expect(body.get("file")).toBe(file)
      expect(config).toEqual({ headers: { "Content-Type": "multipart/form-data" } })
      expect(setSnackbar).toHaveBeenCalledWith({
        text: enSettings.media.avatar.updated,
        severity: "success",
      })
    }
  )

  it("accepts a file at the exact maximum size and rejects one byte larger", async () => {
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    await act(async () => {
      await result.current.upload(
        makeImageWithSize(MAX_IMAGE_UPLOAD_BYTES + 1, "image/png", "big.png")
      )
    })
    expect(mocks.post).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.media.validation.fileTooLarge,
      severity: "error",
    })

    await act(async () => {
      await result.current.upload(makeImageWithSize(MAX_IMAGE_UPLOAD_BYTES, "image/png", "max.png"))
    })
    expect(mocks.post).toHaveBeenCalledOnce()
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.media.avatar.updated,
      severity: "success",
    })
  })

  it.each([
    ["an empty file", emptyJpeg, "The selected file is empty."],
    ["a HEIC file renamed to .jpg", fakeHeicAsJpeg, enSettings.media.validation.supportedFormats],
  ])("rejects %s without uploading", async (_name, createFile, message) => {
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    await act(async () => {
      await result.current.upload(createFile())
    })

    expect(mocks.post).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: message,
      severity: "error",
    })
  })

  it.each([
    ["upload", "null"],
    ["upload", "rejected"],
    ["remove", "null"],
    ["remove", "rejected"],
  ] as const)(
    "warns without advancing the avatar version when refresh after %s is %s",
    async (action, refreshOutcome) => {
      vi.useFakeTimers()
      vi.setSystemTime(1_700_000_000_000)

      const setSnackbar = vi.fn()
      const { wrapper, queryClient } = createHookWrapper(await createSettingsI18n())
      if (refreshOutcome === "null") {
        vi.spyOn(queryClient, "fetchQuery").mockResolvedValueOnce(makeUser("user-2"))
      } else {
        // Spy on fetchQuery directly so default query retries do not stall fake timers.
        vi.spyOn(queryClient, "fetchQuery").mockRejectedValueOnce(
          new Error("profile refresh failed")
        )
      }
      const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })
      const initialSrc = result.current.avatarSrc
      expect(initialSrc).toContain("_v=1700000000000")

      await act(async () => {
        if (action === "upload") await result.current.upload(imageFile())
        else await result.current.remove()
      })

      if (action === "upload") {
        expect(mocks.post).toHaveBeenCalledOnce()
      } else {
        expect(mocks.delete).toHaveBeenCalledWith("/users/me/avatar")
      }
      expect(result.current.busy).toBe(false)
      expect(result.current.avatarSrc).toBe(initialSrc)
      expect(setSnackbar).toHaveBeenCalledOnce()
      expect(setSnackbar).toHaveBeenCalledWith({
        text: enSettings.media.avatar.savedRefreshFailed,
        severity: "warning",
      })
    }
  )

  it.each(["upload", "remove"] as const)(
    "reports an error and clears busy state when avatar %s fails in the current session",
    async (action) => {
      if (action === "upload") mocks.post.mockRejectedValueOnce(new Error("upload failed"))
      else mocks.delete.mockRejectedValueOnce(new Error("delete failed"))
      const setSnackbar = vi.fn()
      const { wrapper } = createHookWrapper(await createSettingsI18n())
      const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })
      const initialSrc = result.current.avatarSrc

      await act(async () => {
        if (action === "upload") await result.current.upload(imageFile())
        else await result.current.remove()
      })

      expect(result.current.busy).toBe(false)
      expect(result.current.avatarSrc).toBe(initialSrc)
      expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
      expect(setSnackbar).toHaveBeenCalledWith({
        text:
          action === "upload"
            ? enSettings.media.avatar.uploadFailed
            : enSettings.media.avatar.deleteFailed,
        severity: "error",
      })
    }
  )

  it.each(["upload", "remove"] as const)(
    "suppresses error feedback and keeps the next account's active preview when an obsolete %s rejects",
    async (action) => {
      const obsoletePending = deferred<{ data: object }>()
      const activePending = deferred<{ data: object }>()
      if (action === "upload") {
        mocks.post
          .mockReturnValueOnce(obsoletePending.promise)
          .mockReturnValueOnce(activePending.promise)
      } else {
        mocks.delete.mockReturnValueOnce(obsoletePending.promise)
        mocks.post.mockReturnValueOnce(activePending.promise)
      }
      const setSnackbar = vi.fn()
      const { wrapper } = createHookWrapper(await createSettingsI18n())
      const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

      let obsoleteOp!: Promise<void>
      act(() => {
        obsoleteOp =
          action === "upload" ? result.current.upload(imageFile()) : result.current.remove()
      })
      await waitFor(() =>
        expect(action === "upload" ? mocks.post : mocks.delete).toHaveBeenCalledOnce()
      )
      rotateBrowserSession()
      mocks.user = makeUser("user-2")
      rerender()

      let activeOp!: Promise<void>
      act(() => {
        activeOp = result.current.upload(imageFile("account-b.png"))
      })
      await waitFor(() => expect(result.current.avatarSrc).toMatch(/^blob:preview-/u))
      const activePreview = result.current.avatarSrc
      expect(result.current.busy).toBe(true)

      try {
        await act(async () => {
          obsoletePending.reject(new Error("obsolete failure"))
          await obsoleteOp
        })

        expect(setSnackbar).not.toHaveBeenCalled()
        expect(result.current.busy).toBe(true)
        expect(result.current.avatarSrc).toBe(activePreview)
      } finally {
        await act(async () => {
          activePending.resolve({ data: {} })
          await activeOp
        })
      }
      expect(result.current.busy).toBe(false)
    }
  )

  it.each(["upload", "remove"] as const)(
    "ignores %s when the browser session belongs to another tab at entry",
    async (action) => {
      const setSnackbar = vi.fn()
      const { wrapper } = createHookWrapper(await createSettingsI18n())
      const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

      await withOtherTabSession(async () => {
        await act(async () => {
          if (action === "upload") await result.current.upload(imageFile())
          else await result.current.remove()
        })
      })

      expect(mocks.post).not.toHaveBeenCalled()
      expect(mocks.delete).not.toHaveBeenCalled()
      expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
      expect(URL.createObjectURL).not.toHaveBeenCalled()
      expect(setSnackbar).not.toHaveBeenCalled()
      expect(result.current.busy).toBe(false)
    }
  )

  it.each(["upload", "remove"] as const)(
    "stays silent when the profile refresh after an avatar %s fails once the session has changed",
    async (action) => {
      const pendingRefresh = deferred<User>()
      mocks.fetchCurrentUser.mockReturnValueOnce(pendingRefresh.promise)
      const setSnackbar = vi.fn()
      const syncI18n = await createSettingsI18n()
      const { wrapper } = createHookWrapper(syncI18n)
      const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

      let operation!: Promise<void>
      act(() => {
        operation =
          action === "upload" ? result.current.upload(imageFile()) : result.current.remove()
      })
      await waitFor(() => expect(mocks.fetchCurrentUser).toHaveBeenCalledOnce())

      rotateBrowserSession()
      mocks.user = makeUser("user-2")
      rerender()
      await act(async () => {
        pendingRefresh.reject(new Error("profile refresh failed"))
        await operation
      })

      expect(setSnackbar).not.toHaveBeenCalled()
    }
  )

  it("ignores a second upload while the header check is pending and allows uploading after an account switch", async () => {
    const makeDeferredFile = (name: string) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], name, { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
      return { file, resolveBuffer }
    }

    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result, rerender } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    const first = makeDeferredFile("first.png")
    const second = imageFile("second.png")
    let firstOp!: Promise<void>
    let secondOp!: Promise<void>
    act(() => {
      firstOp = result.current.upload(first.file)
      secondOp = result.current.upload(second)
    })

    await act(async () => {
      first.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await Promise.all([firstOp, secondOp])
    })

    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect((mocks.post.mock.calls[0]?.[1] as FormData).get("file")).toBe(first.file)

    mocks.post.mockClear()
    setSnackbar.mockClear()
    const stale = makeDeferredFile("stale.png")
    const nextAccountFile = imageFile("next-account.png")
    let staleOp!: Promise<void>
    let nextOp!: Promise<void>
    act(() => {
      staleOp = result.current.upload(stale.file)
    })

    rotateBrowserSession()
    mocks.user = makeUser("user-2")
    rerender()

    act(() => {
      nextOp = result.current.upload(nextAccountFile)
    })
    await act(async () => {
      stale.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await Promise.all([staleOp, nextOp])
    })

    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect((mocks.post.mock.calls[0]?.[1] as FormData).get("file")).toBe(nextAccountFile)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: enSettings.media.avatar.updated,
      severity: "success",
    })
  })

  it("ignores remove while an avatar upload header check is pending", async () => {
    const makeDeferredFile = (name: string) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], name, { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
      return { file, resolveBuffer }
    }

    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    const first = makeDeferredFile("first.png")
    let uploadOp!: Promise<void>
    let removeOp!: Promise<void>
    act(() => {
      uploadOp = result.current.upload(first.file)
    })
    expect(result.current.busy).toBe(true)

    act(() => {
      removeOp = result.current.remove()
    })

    await act(async () => {
      first.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await Promise.all([uploadOp, removeOp])
    })

    expect(mocks.delete).not.toHaveBeenCalled()
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect((mocks.post.mock.calls[0]?.[1] as FormData).get("file")).toBe(first.file)
    expect(result.current.busy).toBe(false)
  })

  it("ignores upload while an avatar remove request is pending", async () => {
    const pendingDelete = deferred<{ data: object }>()
    mocks.delete.mockReturnValueOnce(pendingDelete.promise)
    const setSnackbar = vi.fn()
    const { wrapper } = createHookWrapper(await createSettingsI18n())
    const { result } = renderHook(() => useAvatarUpload(setSnackbar), { wrapper })

    let removeOp!: Promise<void>
    let uploadOp!: Promise<void>
    act(() => {
      removeOp = result.current.remove()
    })
    expect(result.current.busy).toBe(true)

    act(() => {
      uploadOp = result.current.upload(imageFile("during-remove.png"))
    })

    await act(async () => {
      pendingDelete.resolve({ data: {} })
      await Promise.all([removeOp, uploadOp])
    })

    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.delete).toHaveBeenCalledTimes(1)
    expect(result.current.busy).toBe(false)
  })
})
