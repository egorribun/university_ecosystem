import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

// Exposes V8's collector to the test without a runner flag: the flag is switched
// on at runtime and read back through a fresh context.
setFlagsFromString("--expose-gc")
const collectGarbage = runInNewContext("gc") as () => void

/**
 * Whether the referent is released once nothing else holds it. A WeakRef keeps
 * its target alive for the current job, so every attempt first yields to the
 * event loop and then runs a full collection.
 */
export async function isReleased(ref: WeakRef<object>, attempts = 10): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    collectGarbage()
    if (ref.deref() === undefined) return true
  }
  return false
}
