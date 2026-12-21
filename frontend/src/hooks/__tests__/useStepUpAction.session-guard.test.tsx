import { Activity } from "react"
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useStepUpAction } from "@/hooks/useStepUpAction"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

// The session guard is the module boundary under test here: it only knows about the browser
// session, so it keeps reporting "current" when another account takes over the same session
// or when the screen holding the hook is hidden and revealed again.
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

describe("useStepUpAction when the session guard keeps reporting current", () => {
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

  it("drops a verified action still waiting for identity when its screen is hidden and revealed", () => {
    const action = vi.fn(async () => undefined)

    function Screen() {
      const api = useStepUpAction()
      return (
        <>
          <button type="button" onClick={() => api.openStepUpFor(action)}>
            Open step-up
          </button>
          <button type="button" onClick={() => api.completeStepUp(api.dialogId!)}>
            Complete step-up
          </button>
        </>
      )
    }
    const screenIn = (mode: "hidden" | "visible") => (
      <Activity mode={mode}>
        <Screen />
      </Activity>
    )
    const view = render(screenIn("visible"))

    fireEvent.click(screen.getByRole("button", { name: "Open step-up" }))
    act(() => useAuthStore.setState({ loading: true }))
    fireEvent.click(screen.getByRole("button", { name: "Complete step-up" }))
    expect(action).not.toHaveBeenCalled()

    view.rerender(screenIn("hidden"))
    act(() => useAuthStore.setState({ loading: false }))
    view.rerender(screenIn("visible"))

    expect(action).not.toHaveBeenCalled()
  })
})
