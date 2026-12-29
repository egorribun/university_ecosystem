/**
 * Rooms the hub has taken away from this account, passed from the socket to the
 * view that may be showing one. The hub revokes when the member left or was
 * removed, when the chat was deleted, and also when it cannot re-check access,
 * so a listener asks the server before it closes anything.
 */

type RevocationListener = (chatId: string) => void

const listeners = new Set<RevocationListener>()

export function announceRoomRevocation(chatId: string): void {
  for (const listener of [...listeners]) listener(chatId)
}

export function onRoomRevocation(listener: RevocationListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
