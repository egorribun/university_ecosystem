import { useEffect } from "react"
import type { ChatsListResponse } from "@/api/chat"
import { useProjectedMessengerChats } from "@/hooks/messengerProjection"
import { getUnreadChatCount } from "./MessengerContextCore"

type MessengerUnreadProjectionProps = {
  chats: ChatsListResponse | undefined
  accountId: string | null
  onUnreadCount: (count: number) => void
}

/**
 * Applies the messenger's pending optimistic operations to the chat list and
 * reports the unread total to the application shell. It renders nothing. The
 * projection module is the bulk of the messenger's operation bookkeeping, which
 * the first paint does not need, so the shell loads this component only once
 * its idle window has opened and it has a chat list to count.
 */
export function MessengerUnreadProjection({
  chats,
  accountId,
  onUnreadCount,
}: MessengerUnreadProjectionProps) {
  const projected = useProjectedMessengerChats(chats, accountId)
  const unreadCount = getUnreadChatCount(projected?.items)

  useEffect(() => {
    onUnreadCount(unreadCount)
  }, [onUnreadCount, unreadCount])
  // The shell shows no count once this component leaves, as the shell did
  // before the count was reported from here.
  useEffect(() => () => onUnreadCount(0), [onUnreadCount])

  return null
}
