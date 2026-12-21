import { useSyncExternalStore } from "react"

/**
 * What this tab knows for certain about the chat in front of its reader, kept
 * in one place so the messenger and the notifications bell never keep their own
 * copy of the condition.
 *
 * A chat is being read when it is selected (the messenger joins the room of the
 * selected chat), its unread source has settled and the tab is visible. That is
 * the condition under which a chat is marked read while it stays open. The
 * server decides nothing here: it has no signal for it, and a guess would store
 * a false "read".
 */

export type ChatReadingScope = {
  selectedChatId: string | null
  /** The chat's unread count has been captured, so a mark-read cannot zero it first. */
  unreadSourceSettled: boolean
}

export function isTabVisible(): boolean {
  return document.visibilityState === "visible"
}

function subscribeToTabVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange)
  return () => document.removeEventListener("visibilitychange", onChange)
}

const getServerTabVisibility = (): boolean => false

export function useTabVisible(): boolean {
  return useSyncExternalStore(subscribeToTabVisibility, isTabVisible, getServerTabVisibility)
}

/** The chat that would be read as soon as the tab is visible. */
export function chatInView(scope: ChatReadingScope): string | null {
  const { selectedChatId, unreadSourceSettled } = scope
  return selectedChatId && unreadSourceSettled ? selectedChatId : null
}

/** The chat this tab is reading right now, or null. */
export function chatBeingRead(
  scope: ChatReadingScope,
  visible: boolean = isTabVisible()
): string | null {
  return visible ? chatInView(scope) : null
}

type ReadingState = {
  /** The chat being read in this tab. */
  chatId: string | null
  /** Its latest mark-read failed: the server still holds the entries as unread. */
  markReadFailed: boolean
}

const NOT_READING: ReadingState = { chatId: null, markReadFailed: false }

let state: ReadingState = NOT_READING
// Unread entries of the chat being read that a mark-read has already been
// requested for, so each entry asks once and a failed request is not retried
// in a loop.
let requested = new Set<string>()
const stateListeners = new Set<() => void>()
const requestListeners = new Set<(chatId: string) => void>()

function setState(next: ReadingState): void {
  state = next
  for (const listener of [...stateListeners]) listener()
}

/** The messenger reports the chat being read, or null when none is. */
export function publishReadingChat(chatId: string | null): void {
  if (state.chatId === chatId) return
  requested = new Set()
  setState(chatId === null ? NOT_READING : { chatId, markReadFailed: false })
}

export function reportMarkReadFailed(chatId: string): void {
  if (state.chatId !== chatId || state.markReadFailed) return
  setState({ chatId, markReadFailed: true })
}

export function reportMarkReadSucceeded(chatId: string): void {
  if (state.chatId !== chatId || !state.markReadFailed) return
  setState({ chatId, markReadFailed: false })
}

/** Calls `onChange` whenever the chat being read, or its mark-read result, changes. */
export function subscribeToReading(onChange: () => void): () => void {
  stateListeners.add(onChange)
  return () => {
    stateListeners.delete(onChange)
  }
}

const getReadingChatId = (): string | null => state.chatId
const getHiddenFromCounterChatId = (): string | null => (state.markReadFailed ? null : state.chatId)
const getServerReadingChatId = (): string | null => null

/** The chat this tab is reading, whatever its mark-read did. */
export function useReadingChatId(): string | null {
  return useSyncExternalStore(subscribeToReading, getReadingChatId, getServerReadingChatId)
}

/**
 * The chat whose unread entries the bell must not show: the chat is being read
 * and its mark-read has not failed. A failure returns null, so the entries
 * show as unread again, because the server's state is the truth.
 */
export function useUncountedChatId(): string | null {
  return useSyncExternalStore(
    subscribeToReading,
    getHiddenFromCounterChatId,
    getServerReadingChatId
  )
}

/**
 * The bell saw unread entries of the chat being read. Entries it has not asked
 * about yet make the messenger mark the chat read, which finds them: they are
 * committed, or the list could not have returned them.
 */
export function requestReadOfSeenEntries(chatId: string, unreadEntryIds: readonly string[]): void {
  if (state.chatId !== chatId) return
  const fresh = unreadEntryIds.filter((id) => !requested.has(id))
  requested = new Set(unreadEntryIds)
  if (fresh.length === 0) return
  for (const listener of [...requestListeners]) listener(chatId)
}

/** The messenger answers requests from the bell with its normal mark-read. */
export function onChatReadRequested(listener: (chatId: string) => void): () => void {
  requestListeners.add(listener)
  return () => {
    requestListeners.delete(listener)
  }
}
