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

export type UnreadDividerSnapshot = {
  scope: string
  unreadCount: number | null
  firstUnreadId: string | null
  resolved: boolean
}

export interface UnreadDividerInput {
  /** Account and chat of the open conversation; null while none is open. */
  scope: string | null
  /** The chat's unread count, or null while the known value may be stale. */
  unreadCount: number | null
  /** The open chat's history in chronological order. */
  messages: readonly UnreadDividerMessage[]
  /** True once no history request for the open chat is in flight. */
  historySettled: boolean
  currentUserId: string | undefined
}

/**
 * One step of a chat visit's divider: the unread count is captured once, as
 * the chat opens, and the boundary is resolved once, when the history has
 * settled. A resolved snapshot is returned unchanged, so later arrivals and
 * refreshed counts never move it; another scope (a closed chat, another chat
 * or account) starts afresh. An unchanged step returns `current` itself.
 */
export function advanceUnreadDivider(
  current: UnreadDividerSnapshot | null,
  { scope, unreadCount, messages, historySettled, currentUserId }: UnreadDividerInput
): UnreadDividerSnapshot | null {
  if (scope === null || currentUserId === undefined) return null
  const opened: UnreadDividerSnapshot =
    current?.scope === scope
      ? current
      : { scope, unreadCount: null, firstUnreadId: null, resolved: false }
  if (opened.resolved) return opened
  const capturedCount = opened.unreadCount ?? unreadCount
  if (capturedCount === null) return opened
  if (!historySettled) {
    return opened.unreadCount === capturedCount ? opened : { ...opened, unreadCount: capturedCount }
  }
  return {
    scope,
    unreadCount: capturedCount,
    firstUnreadId: findFirstUnreadMessageId(messages, capturedCount, currentUserId),
    resolved: true,
  }
}

export interface UnreadDivider {
  /** The message the divider precedes; null while unresolved or when none was unread. */
  firstUnreadMessageId: string | null
  /** True once this visit's boundary is final, whether or not a divider shows. */
  resolved: boolean
}

/**
 * Where the "unread messages" divider sits for the open chat.
 *
 * Opening a chat marks it read, so the count is captured as the chat opens
 * and stays fixed until the chat closes or another chat (or account) opens:
 * messages arriving while the chat is open never move the divider. Each step
 * is derived during render, so the boundary is known in the same render as
 * the history it belongs to and the list can open at it; an effect keeps the
 * snapshot for the renders that follow.
 */
export function useUnreadDivider(input: UnreadDividerInput): UnreadDivider {
  const [stored, setStored] = useState<UnreadDividerSnapshot | null>(null)
  const snapshot = advanceUnreadDivider(stored, input)

  useEffect(() => {
    if (snapshot !== stored) setStored(snapshot)
  }, [snapshot, stored])

  return snapshot?.resolved
    ? { firstUnreadMessageId: snapshot.firstUnreadId, resolved: true }
    : { firstUnreadMessageId: null, resolved: false }
}
