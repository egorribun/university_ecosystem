import type { PropsWithChildren } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { editConflictError } from "@/tests/helpers/editConflictError"
import type { User } from "@/types/User"

const { language, mocks } = vi.hoisted(() => ({
  language: { current: "ru" },
  mocks: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

const adminUser: User = {
  id: "admin-1",
  email: "admin@campus.example",
  is_active: true,
  role: "admin",
}

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: adminUser }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      get language() {
        return language.current
      },
    },
  }),
}))

vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: () => ({
    isRegistered: false,
    participantCount: 0,
    isLoading: false,
    register: vi.fn(),
    unregister: vi.fn(),
    sync: vi.fn(),
  }),
}))

vi.mock("@/api/client", () => ({
  default: {
    get: (...args: unknown[]) => mocks.get(...args),
    post: (...args: unknown[]) => mocks.post(...args),
    patch: (...args: unknown[]) => mocks.patch(...args),
    delete: (...args: unknown[]) => mocks.delete(...args),
  },
}))

import { useEventCardLogic } from "../useEventCardLogic"

type LogicProps = Parameters<typeof useEventCardLogic>[0]

const baseProps: LogicProps = {
  id: "event-1",
  title: "Campus Talk",
  starts_at: "2026-12-01T10:00:00.000Z",
  ends_at: "2026-12-01T12:00:00.000Z",
}

function CampusWrapper({ children }: PropsWithChildren) {
  return <CampusTimezoneProvider timeZone="America/New_York">{children}</CampusTimezoneProvider>
}

describe("useEventCardLogic edge cases", () => {
  beforeEach(() => {
    language.current = "ru"
    mocks.get.mockReset().mockResolvedValue({ data: {} })
    mocks.post.mockReset().mockResolvedValue({ data: { url: "/media/uploaded.png" } })
    mocks.patch.mockReset().mockResolvedValue({ data: {} })
    mocks.delete.mockReset().mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("reloads a conflict in Russian when the active locale is ru", async () => {
    mocks.patch.mockRejectedValueOnce(editConflictError())
    mocks.get.mockResolvedValueOnce({
      data: { ...baseProps, title: "Новая версия", version: "v2" },
    })

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, version: "v1" }), {
      wrapper: CampusWrapper,
    })

    await act(async () => {
      await result.current.handleEdit()
    })
    act(() => {
      result.current.editConflict.onShow()
    })

    await waitFor(() => expect(result.current.editConflict.state.status).toBe("shown"))
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith("/events/event-1", {
      params: { lang: "ru" },
    })
  })

  it("reloads a conflict for the updated event id and language after rerender", async () => {
    language.current = "en"
    mocks.patch.mockRejectedValueOnce(editConflictError())
    mocks.get.mockResolvedValueOnce({
      data: { ...baseProps, id: "event-2", version: "v2" },
    })

    const { result, rerender } = renderHook((props: LogicProps) => useEventCardLogic(props), {
      initialProps: { ...baseProps, id: "event-1", version: "v1" },
      wrapper: CampusWrapper,
    })

    language.current = "ru"
    rerender({ ...baseProps, id: "event-2", version: "v1" })

    await act(async () => {
      await result.current.handleEdit()
    })
    act(() => {
      result.current.editConflict.onShow()
    })

    await waitFor(() => expect(result.current.editConflict.state.status).toBe("shown"))
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith("/events/event-2", {
      params: { lang: "ru" },
    })
  })

  it("clears a conflict refusal when closing the edit dialog", async () => {
    mocks.patch.mockRejectedValueOnce(editConflictError())

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, version: "v1" }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setEditOpen(true)
    })
    await act(async () => {
      await result.current.handleEdit()
    })
    expect(result.current.editConflict.state).toEqual({ status: "refused", refused: "v1" })

    act(() => {
      result.current.setEditOpen(false)
    })

    expect(result.current.editConflict.state).toEqual({ status: "none" })
  })

  it("clears replaced conflict status after saving edits on the latest version", async () => {
    const theirs = { ...baseProps, title: "Their title", version: "v2" }
    mocks.patch.mockRejectedValueOnce(editConflictError())
    mocks.get.mockResolvedValueOnce({ data: theirs })

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, version: "v1" }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setEditOpen(true)
    })
    await act(async () => {
      await result.current.handleEdit()
    })
    act(() => {
      result.current.editConflict.onShow()
    })

    await waitFor(() => expect(result.current.editConflict.state.status).toBe("shown"))
    const { state } = result.current.editConflict
    if (state.status !== "shown") throw new Error(`Expected shown state, got ${state.status}`)
    act(() => {
      result.current.editConflict.onUseLatest(state.latest)
    })
    expect(result.current.editConflict.state).toEqual({ status: "replaced" })

    act(() => {
      result.current.setEditData({ ...result.current.editData, title: "Updated after reload" })
    })
    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/event-1",
      { title: "Updated after reload" },
      { headers: { "If-Match": '"v2"' } }
    )
    expect(result.current.editConflict.state).toEqual({ status: "none" })
  })
})
