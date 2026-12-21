import { afterEach, describe, expect, it } from "vitest"
import { htmlToPlainText } from "../htmlText"

describe("htmlToPlainText edge cases", () => {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")

  afterEach(() => {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor)
    }
  })

  it("uses DOMParser when window is absent from globalThis", () => {
    const deleted = Reflect.deleteProperty(globalThis, "window")
    expect(deleted).toBe(true)
    expect("window" in globalThis).toBe(false)

    expect(htmlToPlainText("<p>Server &amp; <strong>render</strong></p>")).toBe("Server & render")
  })
})
