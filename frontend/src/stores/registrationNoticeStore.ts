import { create } from "zustand"

import { useAuthStore } from "@/stores/useAuthStore"

type RegistrationNoticeState = {
  /** The address this tab just registered, shown and prefilled on the login page. */
  email: string | null
  remember: (email: string) => void
  clear: () => void
}

/**
 * Volatile hand-off from a successful registration to the login page. The
 * address stays in memory only: never in the URL, history state or storage,
 * and never with the password. A page reload or any account change ends it.
 */
export const useRegistrationNoticeStore = create<RegistrationNoticeState>((set) => ({
  email: null,
  remember: (email) => set({ email }),
  clear: () => set({ email: null }),
}))

// The auth store mirrors every account change in this tab: a sign-in, a
// sign-out, a refresh that accepts a user and an account adopted from another
// tab. Each one ends the notice, so a later sign-out never shows another
// registration or prefills its address.
useAuthStore.subscribe((state, previous) => {
  if (state.user !== previous.user) useRegistrationNoticeStore.getState().clear()
})
