import { create } from "zustand"

type RegistrationNoticeState = {
  /** The address this tab just registered, shown and prefilled on the login page. */
  email: string | null
  remember: (email: string) => void
  clear: () => void
}

/**
 * Volatile hand-off from a successful registration to the login page. The
 * address stays in memory only: never in the URL, history state or storage,
 * and never with the password. A sign-in or a page reload ends it.
 */
export const useRegistrationNoticeStore = create<RegistrationNoticeState>((set) => ({
  email: null,
  remember: (email) => set({ email }),
  clear: () => set({ email: null }),
}))
