import { useEffect } from "react"
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useAuth } from "@/contexts/AuthContext"
import { useStepUpAction } from "@/hooks/useStepUpAction"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const account: User = {
  id: "account-a",
  email: "student-a@example.test",
  full_name: "Student A",
  role: "student",
  is_active: true,
}

const paddedAccount: User = {
  ...account,
  id: "  account-a  ",
}

const otherAccount: User = {
  ...account,
  id: "account-b",
  email: "student-b@example.test",
  full_name: "Student B",
}

describe("useStepUpAction", () => {
  beforeEach(() => {
    act(() => {
      rotateBrowserSession()
      useAuthStore.setState({ user: account, loading: false })
    })
  })

  it("assigns positive monotonically increasing identifiers to successive dialogs", () => {
    const firstAction = vi.fn(async () => undefined)
    const secondAction = vi.fn(async () => undefined)
    const { result } = renderHook(() => useStepUpAction())

    act(() => result.current.openStepUpFor(firstAction))
    const firstId = result.current.dialogId
    expect(firstId).toBe(1)

    act(() => result.current.closeStepUp(firstId!))
    expect(result.current.dialogId).toBeNull()

    act(() => result.current.openStepUpFor(secondAction))
    const secondId = result.current.dialogId
    expect(secondId).toBe(2)
  })

  it("trims surrounding whitespace on the account identifier when verifying ownership", () => {
    act(() => {
      useAuthStore.setState({ user: paddedAccount, loading: false })
    })
    const action = vi.fn(async () => undefined)
    const { result } = renderHook(() => useStepUpAction())

    act(() => result.current.openStepUpFor(action))
    const id = result.current.dialogId
    expect(id).toBe(1)
    expect(action).not.toHaveBeenCalled()

    act(() => result.current.completeStepUp(id!))
    expect(action).toHaveBeenCalledOnce()
  })

  it("refreshes openStepUpFor when authentication transitions from signed out to confirmed", () => {
    act(() => {
      useAuthStore.setState({ user: null, loading: false })
    })
    const action = vi.fn(async () => undefined)
    const { result } = renderHook(() => useStepUpAction())

    act(() => result.current.openStepUpFor(action))
    expect(result.current.dialogId).toBeNull()

    act(() => {
      useAuthStore.setState({ user: account, loading: false })
    })

    act(() => result.current.openStepUpFor(action))
    const id = result.current.dialogId
    expect(id).toBe(1)
    expect(action).not.toHaveBeenCalled()

    act(() => result.current.completeStepUp(id!))
    expect(action).toHaveBeenCalledOnce()

    const nextAction = vi.fn(async () => undefined)
    act(() => {
      useAuthStore.setState({ user: otherAccount, loading: false })
    })

    act(() => result.current.openStepUpFor(nextAction))
    const nextId = result.current.dialogId
    expect(nextId).toBe(2)

    act(() => result.current.completeStepUp(nextId!))
    expect(nextAction).toHaveBeenCalledOnce()
  })

  it("waits for the matching replay render before invoking an action completed inside a child effect", () => {
    const action = vi.fn(async () => undefined)
    let armed = false

    function Child({ loading, onReady }: { loading: boolean; onReady: () => void }) {
      useEffect(() => {
        if (!loading && armed) {
          armed = false
          onReady()
        }
      }, [loading, onReady])
      return null
    }

    function Harness() {
      const { loading } = useAuth()
      const api = useStepUpAction()
      return (
        <>
          <output aria-label="Dialog ID">{api.dialogId ?? "none"}</output>
          <button type="button" onClick={() => api.openStepUpFor(action)}>
            Open step-up
          </button>
          <Child
            loading={loading}
            onReady={() => {
              const id = api.dialogId
              if (id !== null) {
                api.completeStepUp(id)
                useAuthStore.setState({ loading: true })
              }
            }}
          />
        </>
      )
    }

    render(<Harness />)

    fireEvent.click(screen.getByRole("button", { name: "Open step-up" }))
    expect(screen.getByLabelText("Dialog ID")).toHaveTextContent("1")

    act(() => useAuthStore.setState({ loading: true }))
    expect(screen.getByLabelText("Dialog ID")).toHaveTextContent("1")

    armed = true
    act(() => useAuthStore.setState({ loading: false }))

    expect(action).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ loading: false }))
    expect(action).toHaveBeenCalledOnce()
  })
})
