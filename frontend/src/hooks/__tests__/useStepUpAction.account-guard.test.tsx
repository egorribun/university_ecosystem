import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useStepUpAction } from "@/hooks/useStepUpAction"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

// The session guard is the module boundary under test here: it only knows about the browser
// session, so it keeps reporting "current" when another account takes over the same session.
vi.mock("@/hooks/useProfileSessionGuard", () => ({
  useProfileSessionGuard: () => () => () => true,
}))

const accountA: User = {
  id: "account-a",
  email: "student-a@example.test",
  full_name: "Student A",
  role: "student",
  is_active: true,
}
const accountB: User = {
  ...accountA,
  id: "account-b",
  email: "student-b@example.test",
  full_name: "Student B",
}

describe("useStepUpAction account ownership", () => {
  beforeEach(() => {
    act(() => {
      rotateBrowserSession()
      useAuthStore.setState({ user: accountA, loading: false })
    })
  })

  it("closes a dialog that another account's session takeover leaves open", () => {
    const action = vi.fn(async () => undefined)
    const { result } = renderHook(() => useStepUpAction())
    act(() => result.current.openStepUpFor(action))
    expect(result.current.dialogId).toBe(1)

    act(() => useAuthStore.setState({ user: accountB, loading: false }))

    expect(result.current.dialogId).toBeNull()
    act(() => result.current.completeStepUp(1))
    expect(action).not.toHaveBeenCalled()
  })

  it("never replays a verified action for a different account than the one that asked", () => {
    const action = vi.fn(async () => undefined)
    const { result } = renderHook(() => useStepUpAction())
    act(() => result.current.openStepUpFor(action))
    const id = result.current.dialogId!
    // Identity confirmation is still pending when the step-up completes, so the replay waits.
    act(() => useAuthStore.setState({ loading: true }))
    act(() => result.current.completeStepUp(id))
    expect(action).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ user: accountB, loading: false }))

    expect(action).not.toHaveBeenCalled()
  })

  it("still replays the action once identity settles on the same account", () => {
    const action = vi.fn(async () => undefined)
    const { result } = renderHook(() => useStepUpAction())
    act(() => result.current.openStepUpFor(action))
    const id = result.current.dialogId!
    act(() => useAuthStore.setState({ loading: true }))
    act(() => result.current.completeStepUp(id))
    expect(action).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ user: accountA, loading: false }))

    expect(action).toHaveBeenCalledOnce()
  })
})
