import { create } from "zustand"

import { useAuthStore } from "@/stores/useAuthStore"

type LogoutNotice = "server-unconfirmed" | "session-ended"

type LogoutNoticeState = {
  notice: LogoutNotice | null
  /** Sign-out removed offline changes that had not reached the server. */
  offlineChangesDiscarded: boolean
  /**
   * The account was signed out by choice, in this tab or another one, so a
   * protected page leaves for the plain login page: the next sign-in must not
   * land on the last page here.
   */
  signedOut: boolean
  /** A sign-out chosen from the account menu is still waiting for its outcome. */
  pending: boolean
  /** The last sign-out chosen from the account menu failed, timed out or kept the account. */
  failed: boolean
  markUnconfirmed: () => void
  markSessionEnded: () => void
  clear: () => void
  markOfflineChangesDiscarded: () => void
  clearOfflineChangesDiscarded: () => void
  markSignedOut: () => void
  setPending: (pending: boolean) => void
  markFailed: () => void
  clearFailed: () => void
}

/**
 * Volatile, identity-free logout state: feedback for a logout whose server
 * outcome is unknown, whether the account was signed out by choice, and the
 * account menu's sign-out progress.
 * This store is intentionally not persisted and contains no response or account data.
 */
export const useLogoutNoticeStore = create<LogoutNoticeState>((set) => ({
  notice: null,
  offlineChangesDiscarded: false,
  signedOut: false,
  pending: false,
  failed: false,
  markUnconfirmed: () => set({ notice: "server-unconfirmed" }),
  markSessionEnded: () => set({ notice: "session-ended" }),
  // A confirmed sign-in or sign-out ends the uncertainty, a previous sign-out
  // and the account menu's report of one that did not finish.
  clear: () => set({ notice: null, signedOut: false, failed: false }),
  markOfflineChangesDiscarded: () => set({ offlineChangesDiscarded: true }),
  clearOfflineChangesDiscarded: () => set({ offlineChangesDiscarded: false }),
  markSignedOut: () => set({ signedOut: true }),
  setPending: (pending) => set({ pending }),
  markFailed: () => set({ failed: true }),
  clearFailed: () => set({ failed: false }),
}))

export const markLogoutUnconfirmed = () => useLogoutNoticeStore.getState().markUnconfirmed()

export const markSessionEnded = () => useLogoutNoticeStore.getState().markSessionEnded()

export const clearLogoutNotice = () => useLogoutNoticeStore.getState().clear()

/** A new sign-in starts without anything the previous sign-out left behind. */
export const clearLogoutStateForSignIn = () =>
  useLogoutNoticeStore.setState({
    notice: null,
    signedOut: false,
    failed: false,
    offlineChangesDiscarded: false,
  })

export const markOfflineChangesDiscarded = () =>
  useLogoutNoticeStore.getState().markOfflineChangesDiscarded()

export const markSignedOut = () => useLogoutNoticeStore.getState().markSignedOut()

export const setLogoutPending = (pending: boolean) =>
  useLogoutNoticeStore.getState().setPending(pending)

export const markLogoutFailed = () => useLogoutNoticeStore.getState().markFailed()

// An account that appears in this tab, signed in here or adopted from another
// tab, ends the chosen sign-out: a later expiry keeps its return page again.
useAuthStore.subscribe((state, previous) => {
  if (state.user !== null && previous.user === null) {
    useLogoutNoticeStore.setState({ signedOut: false })
  }
})
