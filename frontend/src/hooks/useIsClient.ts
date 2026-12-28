import { useSyncExternalStore } from "react"

const subscribeToNothing = () => () => {}
const getClientSnapshot = () => true
const getServerSnapshot = () => false

/** Returns `false` during SSR/hydration and `true` on the client without an effect. */
export function useIsClient(): boolean {
  return useSyncExternalStore(subscribeToNothing, getClientSnapshot, getServerSnapshot)
}
