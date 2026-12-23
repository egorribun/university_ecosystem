/** Taken on import, before any test installs fake timers. */
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
/** Twice the worker acknowledgement deadline, far below the test timeout. */
const GIVE_UP_MS = 2_000

/**
 * The value a promise settles with, or "pending" when it does not (a rejection is
 * thrown on). Code that never settles a promise then fails the next assertion by
 * name instead of running into the test timeout. No fake clock moves.
 */
export const settledValue = async <T>(promise: Promise<T>): Promise<T | "pending"> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const givenUp = new Promise<"pending">((resolve) => {
    timer = realSetTimeout(() => resolve("pending"), GIVE_UP_MS)
  })
  try {
    return await Promise.race([promise, givenUp])
  } finally {
    realClearTimeout(timer)
  }
}
