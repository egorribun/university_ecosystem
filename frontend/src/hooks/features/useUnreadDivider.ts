import { useEffect, useState } from "react"

type UnreadDividerMessage = { id: string; sender_id: string }

/**
 * The first unread message of a chronological history: walking back from the
 * newest message, the `unreadCount`-th one another participant wrote. The
 * server counts only their messages, so the reader's own are skipped. When the
 * loaded history holds fewer of them, its oldest one is the closest boundary.
 */
export const findFirstUnreadMessageId = (
  messages: readonly UnreadDividerMessage[],
  unreadCount: number,
  currentUserId: string
): string | null => {
  let remaining = unreadCount
  let firstUnreadId: string | null = null
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = messages[index]!
    if (message.sender_id === currentUserId) continue
    firstUnreadId = message.id
    remaining -= 1
  }
  return firstUnreadId
}

type UnreadDividerSnapshot = {
  scope: string
  unreadCount: number | null
  firstUnreadId: string | null
  resolved: boolean
}

interface UnreadDividerInput {
  /** Account and chat of the open conversation; null while none is open. */
  scope: string | null
  /** The chat's unread count, or null while the cached value may be stale. */
  unreadCount: number | null
  /** The open chat's history in chronological order. */
  messages: readonly UnreadDividerMessage[]
  /** True once no history request for the open chat is in flight. */
  historySettled: boolean
  currentUserId: string | undefined
}

/**
 * Where the "unread messages" divider sits for the open chat.
 *
 * Opening a chat marks it read, so the unread count is captured once, as the
 * chat opens, and the boundary is resolved once its history has settled.
 * Both stay fixed until the chat closes or another chat (or account) opens:
 * messages arriving while the chat is open never move the divider.
 */
export function useUnreadDivider({
  scope,
  unreadCount,
  messages,
  historySettled,
  currentUserId,
}: UnreadDividerInput): string | null {
  const [snapshot, setSnapshot] = useState<UnreadDividerSnapshot | null>(null)

  useEffect(() => {
    if (scope === null || currentUserId === undefined) {
      // Closing the chat ends the visit; reopening it captures afresh.
      setSnapshot(null)
      return
    }
    setSnapshot((current) => {
      const opened: UnreadDividerSnapshot =
        current?.scope === scope
          ? current
          : { scope, unreadCount: null, firstUnreadId: null, resolved: false }
      if (opened.resolved) return opened
      const capturedCount = opened.unreadCount ?? unreadCount
      if (capturedCount === null) return opened
      if (!historySettled) {
        return opened.unreadCount === capturedCount
          ? opened
          : { ...opened, unreadCount: capturedCount }
      }
      return {
        scope,
        unreadCount: capturedCount,
        firstUnreadId: findFirstUnreadMessageId(messages, capturedCount, currentUserId),
        resolved: true,
      }
    })
  }, [scope, unreadCount, messages, historySettled, currentUserId])

  return snapshot?.scope === scope && snapshot.resolved ? snapshot.firstUnreadId : null
}
