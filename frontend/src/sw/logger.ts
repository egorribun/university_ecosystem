/**
 * Unified logger for the Service Worker. Diagnostics go through `warn` and `error`,
 * which print in development builds only.
 */
export const warn = (...args: unknown[]) => {
  if (import.meta.env.DEV) {
    console.warn("[SW]", ...args)
  }
}

export const error = (...args: unknown[]) => {
  if (import.meta.env.DEV) {
    console.error("[SW]", ...args)
  }
}
