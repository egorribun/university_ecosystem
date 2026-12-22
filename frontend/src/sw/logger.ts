/**
 * Unified logger for the Service Worker. `log` is deliberately silent: diagnostics go through
 * `warn` and `error`, which print in development builds only.
 */
export const log = (..._args: unknown[]) => {
  // Intentionally empty.
}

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
