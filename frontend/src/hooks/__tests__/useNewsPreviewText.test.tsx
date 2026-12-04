import { renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { useNewsPreviewText } from "@/hooks/useNewsPreviewText"

// The real WASM sanitizer runs here (setupTests initializes it), so these
// cases follow a body through the same pipeline the news cards use.
describe("useNewsPreviewText", () => {
  it("previews a sanitized Markdown body as its words", async () => {
    const source = "## Итоги\n\n<p>ГУУ занял **18-е место** &amp; вошёл в топ-20.</p>"
    const seen: string[] = []
    const { result } = renderHook(() => {
      const preview = useNewsPreviewText(source)
      seen.push(preview)
      return preview
    })

    // Nothing is shown until the sanitizer settles.
    expect(seen[0]).toBe("")
    await waitFor(() =>
      expect(result.current).toBe("Итоги. ГУУ занял 18-е место & вошёл в топ-20.")
    )
  })

  it("gives another consumer a known preview in its first render", async () => {
    const source = "**Известный** текст"
    const first = renderHook(() => useNewsPreviewText(source))
    await waitFor(() => expect(first.result.current).toBe("Известный текст"))
    first.unmount()

    // The feed and the dashboard share one cache, keyed by the body.
    const seen: string[] = []
    const second = renderHook(() => {
      const preview = useNewsPreviewText(source)
      seen.push(preview)
      return preview
    })
    expect(seen[0]).toBe("Известный текст")
    await waitFor(() => expect(second.result.current).toBe("Известный текст"))
  })

  it("follows a new body", async () => {
    const { result, rerender } = renderHook(({ source }) => useNewsPreviewText(source), {
      initialProps: { source: "# Первая" },
    })
    await waitFor(() => expect(result.current).toBe("Первая"))

    rerender({ source: "> Вторая" })
    await waitFor(() => expect(result.current).toBe("Вторая"))
  })
})
