import { afterEach, describe, expect, it, vi } from "vitest"

import { installPointerCaptureStubs } from "../pointerCaptureStubs"

// Synthetic pointer events do not register active pointers in the test DOM,
// so element pointer capture stubs must tolerate arbitrary non-mouse ids.
describe("element pointer capture stubs", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("replaces capture methods that reject a synthetic pointer id", () => {
    const reject = () => {
      throw new DOMException("No active pointer", "NotFoundError")
    }
    vi.spyOn(Element.prototype, "hasPointerCapture").mockReturnValue(true)
    vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(reject)
    vi.spyOn(Element.prototype, "releasePointerCapture").mockImplementation(reject)

    installPointerCaptureStubs()

    const el = document.createElement("div")
    expect(el.hasPointerCapture(4)).toBe(false)
    expect(() => el.setPointerCapture(4)).not.toThrow()
    expect(() => el.releasePointerCapture(4)).not.toThrow()
  })

  it("allows setPointerCapture and releasePointerCapture for synthetic pointer ids", () => {
    const el = document.createElement("div")

    for (const pointerId of [4, 7]) {
      expect(() => el.setPointerCapture(pointerId)).not.toThrow()
      expect(() => el.releasePointerCapture(pointerId)).not.toThrow()
    }
  })

  it("reports false from hasPointerCapture for synthetic pointer ids", () => {
    const el = document.createElement("div")

    expect(el.hasPointerCapture(4)).toBe(false)
    expect(el.hasPointerCapture(7)).toBe(false)
  })

  it("supports spying, overriding return values, and restoring cleanly", () => {
    const el = document.createElement("div")
    const hasPointerCapture = vi.spyOn(el, "hasPointerCapture").mockReturnValue(true)
    const setPointerCapture = vi.spyOn(el, "setPointerCapture")
    const releasePointerCapture = vi.spyOn(el, "releasePointerCapture")

    el.setPointerCapture(4)
    expect(el.hasPointerCapture(4)).toBe(true)
    expect(el.hasPointerCapture(7)).toBe(true)
    el.releasePointerCapture(7)

    expect(setPointerCapture).toHaveBeenCalledTimes(1)
    expect(setPointerCapture).toHaveBeenCalledWith(4)
    expect(hasPointerCapture).toHaveBeenCalledTimes(2)
    expect(hasPointerCapture).toHaveBeenNthCalledWith(1, 4)
    expect(hasPointerCapture).toHaveBeenNthCalledWith(2, 7)
    expect(releasePointerCapture).toHaveBeenCalledTimes(1)
    expect(releasePointerCapture).toHaveBeenCalledWith(7)

    setPointerCapture.mockRestore()
    hasPointerCapture.mockRestore()
    releasePointerCapture.mockRestore()

    expect(vi.isMockFunction(el.setPointerCapture)).toBe(false)
    expect(vi.isMockFunction(el.hasPointerCapture)).toBe(false)
    expect(vi.isMockFunction(el.releasePointerCapture)).toBe(false)
    expect(el.hasPointerCapture(4)).toBe(false)
    expect(el.hasPointerCapture(7)).toBe(false)
    expect(() => el.setPointerCapture(4)).not.toThrow()
    expect(() => el.releasePointerCapture(7)).not.toThrow()
  })
})
