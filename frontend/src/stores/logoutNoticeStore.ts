import { create } from "zustand"

type LogoutNotice = "server-unconfirmed"

type LogoutNoticeState = {
  notice: LogoutNotice | null
  /** Sign-out removed offline changes that had not reached the server. */
  offlineChangesDiscarded: boolean
  /**
   * This tab signed its own account out, so a protected page leaves for the
   * plain login page: the next sign-in must not land on the last page here.
   */
  signedOut: boolean
  markUnconfirmed: () => void
  clear: () => void
  markOfflineChangesDiscarded: () => void
  clearOfflineChangesDiscarded: () => void
  markSignedOut: () => void
}

/**
 * Volatile, identity-free logout state: feedback for a logout whose server
 * outcome is unknown, and whether this tab signed itself out.
 * This store is intentionally not persisted and contains no response or account data.
 */
export const useLogoutNoticeStore = create<LogoutNoticeState>((set) => ({
  notice: null,
  offlineChangesDiscarded: false,
  signedOut: false,
  markUnconfirmed: () => set({ notice: "server-unconfirmed" }),
  // A confirmed sign-in or sign-out ends both the uncertainty and a previous sign-out.
  clear: () => set({ notice: null, signedOut: false }),
  markOfflineChangesDiscarded: () => set({ offlineChangesDiscarded: true }),
  clearOfflineChangesDiscarded: () => set({ offlineChangesDiscarded: false }),
  markSignedOut: () => set({ signedOut: true }),
}))

export const markLogoutUnconfirmed = () => useLogoutNoticeStore.getState().markUnconfirmed()

export const clearLogoutNotice = () => useLogoutNoticeStore.getState().clear()

export const markOfflineChangesDiscarded = () =>
  useLogoutNoticeStore.getState().markOfflineChangesDiscarded()

export const markSignedOut = () => useLogoutNoticeStore.getState().markSignedOut()
