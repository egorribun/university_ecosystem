import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { useObjectUrlPreview } from "../useObjectUrlPreview"

const imageFile = (name: string) => new File(["image"], name, { type: "image/png" })

afterEach(() => {
  vi.restoreAllMocks()
})

describe("useObjectUrlPreview edge cases", () => {
  it("revokes the active object URL before replacing it with a new preview", () => {
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:preview-1")
      .mockReturnValueOnce("blob:preview-2")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)

    const { result, unmount } = renderHook(() => useObjectUrlPreview())

    act(() => {
      result.current.beginPreview(imageFile("first.png"))
    })
    expect(result.current.previewUrl).toBe("blob:preview-1")
    expect(revokeObjectUrl).not.toHaveBeenCalled()

    act(() => {
      result.current.beginPreview(imageFile("second.png"))
    })
    expect(createObjectUrl).toHaveBeenCalledTimes(2)
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:preview-1")
    expect(result.current.previewUrl).toBe("blob:preview-2")

    unmount()
    expect(revokeObjectUrl).toHaveBeenCalledTimes(2)
    expect(revokeObjectUrl).toHaveBeenLastCalledWith("blob:preview-2")
  })

  it("revokes and clears the existing preview if creating the next object URL fails", () => {
    vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:preview-1")
      .mockImplementationOnce(() => {
        throw new Error("allocation failed")
      })
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)

    const { result } = renderHook(() => useObjectUrlPreview())

    act(() => {
      result.current.beginPreview(imageFile("first.png"))
    })
    expect(result.current.previewUrl).toBe("blob:preview-1")

    let caughtError: unknown
    act(() => {
      try {
        result.current.beginPreview(imageFile("broken.png"))
      } catch (error) {
        caughtError = error
      }
    })

    expect(caughtError).toEqual(new Error("allocation failed"))
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:preview-1")
    expect(result.current.previewUrl).toBeNull()
  })
})
