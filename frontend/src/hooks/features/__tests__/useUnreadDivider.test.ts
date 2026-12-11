import { renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import {
  advanceUnreadDivider,
  findFirstUnreadMessageId,
  useUnreadDivider,
  type UnreadDivider,
  type UnreadDividerInput,
} from "../useUnreadDivider"

const ME = "me"
const message = (id: string, sender_id = "peer") => ({ id, sender_id })

describe("findFirstUnreadMessageId", () => {
  const history = [
    message("peer-1"),
    message("peer-2"),
    message("mine-1", ME),
    message("peer-3"),
    message("mine-2", ME),
  ]

  it("counts back over other participants' messages only", () => {
    expect(findFirstUnreadMessageId(history, 1, ME)).toBe("peer-3")
    expect(findFirstUnreadMessageId(history, 2, ME)).toBe("peer-2")
  })

  it("falls back to the oldest loaded peer message when the count reaches past the history", () => {
    expect(findFirstUnreadMessageId(history, 10, ME)).toBe("peer-1")
  })

  it("has no boundary without unread messages or without peer messages", () => {
    expect(findFirstUnreadMessageId(history, 0, ME)).toBeNull()
    expect(findFirstUnreadMessageId([message("mine", ME)], 3, ME)).toBeNull()
    expect(findFirstUnreadMessageId([], 3, ME)).toBeNull()
  })
})

const opened: UnreadDividerInput = {
  scope: "chat-a",
  unreadCount: 1,
  messages: [message("a-1"), message("a-2")],
  historySettled: true,
  currentUserId: ME,
}

describe("advanceUnreadDivider", () => {
  it("returns the current snapshot itself while nothing changes", () => {
    const waiting = advanceUnreadDivider(null, { ...opened, unreadCount: null })
    expect(waiting).toEqual({
      scope: "chat-a",
      unreadCount: null,
      firstUnreadId: null,
      resolved: false,
    })
    expect(advanceUnreadDivider(waiting, { ...opened, unreadCount: null })).toBe(waiting)

    const captured = advanceUnreadDivider(waiting, { ...opened, historySettled: false })
    expect(captured).toEqual({ ...waiting, unreadCount: 1 })
    expect(advanceUnreadDivider(captured, { ...opened, historySettled: false })).toBe(captured)

    const resolved = advanceUnreadDivider(captured, opened)
    expect(resolved).toEqual({
      scope: "chat-a",
      unreadCount: 1,
      firstUnreadId: "a-2",
      resolved: true,
    })
    expect(advanceUnreadDivider(resolved, { ...opened, unreadCount: 5 })).toBe(resolved)
  })

  it("has no snapshot without an open chat or a signed-in reader", () => {
    expect(advanceUnreadDivider(null, { ...opened, scope: null })).toBeNull()
    expect(advanceUnreadDivider(null, { ...opened, currentUserId: undefined })).toBeNull()
  })
})

describe("useUnreadDivider", () => {
  const render = (initialProps: UnreadDividerInput) => {
    const renders: UnreadDivider[] = []
    const view = renderHook(
      (props: UnreadDividerInput) => {
        const divider = useUnreadDivider(props)
        renders.push(divider)
        return divider
      },
      { initialProps }
    )
    return { ...view, renders }
  }
  const divider = (firstUnreadMessageId: string | null): UnreadDivider => ({
    firstUnreadMessageId,
    resolved: true,
  })
  const PENDING: UnreadDivider = { firstUnreadMessageId: null, resolved: false }

  it("resolves the boundary once the count and the settled history are known", () => {
    const { result } = render(opened)

    expect(result.current).toEqual(divider("a-2"))
  })

  it("is known in the same render as the history it belongs to", () => {
    const { renders, rerender } = render({ ...opened, messages: [], historySettled: false })
    expect(renders.at(-1)).toEqual(PENDING)

    const before = renders.length
    rerender(opened)
    // The list can open at the divider without an intermediate pending render.
    expect(renders[before]).toEqual(divider("a-2"))
  })

  it("waits for a trusted count before capturing it", () => {
    const { result, rerender } = render({ ...opened, unreadCount: null })
    expect(result.current).toEqual(PENDING)

    rerender({ ...opened, unreadCount: 2 })
    expect(result.current).toEqual(divider("a-1"))
  })

  it("keeps the count captured on opening while the history is still loading", () => {
    const { result, rerender } = render({ ...opened, unreadCount: 2, historySettled: false })
    expect(result.current).toEqual(PENDING)

    // Opening marks the chat read: the refreshed count drops to zero meanwhile.
    rerender({ ...opened, unreadCount: 0, historySettled: false, messages: [] })
    rerender({ ...opened, unreadCount: 0, historySettled: false })
    expect(result.current).toEqual(PENDING)

    rerender({ ...opened, unreadCount: 0 })
    expect(result.current).toEqual(divider("a-1"))
  })

  it("does not move when messages arrive or the count changes after resolving", () => {
    const { result, rerender } = render(opened)
    expect(result.current).toEqual(divider("a-2"))

    rerender({
      ...opened,
      unreadCount: 3,
      messages: [...opened.messages, message("a-3"), message("a-4")],
    })
    expect(result.current).toEqual(divider("a-2"))

    rerender({ ...opened, unreadCount: 0, historySettled: false })
    expect(result.current).toEqual(divider("a-2"))
  })

  it("resolves to no divider when nothing was unread", () => {
    const { result, rerender } = render({ ...opened, unreadCount: 0 })
    expect(result.current).toEqual(divider(null))

    rerender({ ...opened, unreadCount: 1, messages: [...opened.messages, message("a-3")] })
    expect(result.current).toEqual(divider(null))
  })

  it("captures each opened chat separately", () => {
    const { result, rerender } = render(opened)
    expect(result.current).toEqual(divider("a-2"))

    rerender({
      scope: "chat-b",
      unreadCount: 2,
      messages: [message("b-1"), message("b-2"), message("b-3")],
      historySettled: true,
      currentUserId: ME,
    })
    expect(result.current).toEqual(divider("b-2"))

    // Returning to the first chat is a new visit: its divider is captured afresh.
    rerender({ ...opened, unreadCount: 0 })
    expect(result.current).toEqual(divider(null))
  })

  it("forgets the visit when the chat closes", () => {
    const { result, rerender } = render(opened)
    expect(result.current).toEqual(divider("a-2"))

    rerender({ ...opened, scope: null })
    expect(result.current).toEqual(PENDING)

    rerender({ ...opened, unreadCount: 0 })
    expect(result.current).toEqual(divider(null))
  })

  it("shows nothing without a signed-in reader", () => {
    const { result, rerender } = render({ ...opened, currentUserId: undefined })
    expect(result.current).toEqual(PENDING)

    rerender({ ...opened, currentUserId: undefined, unreadCount: 2 })
    expect(result.current).toEqual(PENDING)
  })
})
