/** Maps each File object to the URL returned after its upload succeeds. */
export interface UploadedImageCache {
  get: (file: File) => string | undefined
  set: (file: File, url: string) => void
}

/** Creates a per-component cache binding uploaded File instances to their URLs. */
export function createUploadedImageCache(): UploadedImageCache {
  const urls = new WeakMap<File, string>()
  return {
    get: (file) => urls.get(file),
    set: (file, url) => {
      urls.set(file, url)
    },
  }
}

/** Resolves immediately on abort even if the underlying upload ignores the signal. */
export function awaitUpload<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onValue: (value: T) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // An upload that settles after the abort is ignored, and its failure is still handled.
    if (signal.aborted) resolve()
    const onAbort = () => resolve()
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        if (!signal.aborted) onValue(value)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        if (!signal.aborted) reject(error)
      }
    )
  })
}
