import { describe, expect, it, vi } from "vitest"

import {
  MAX_IMAGE_UPLOAD_BYTES,
  checkImageUpload,
  isImageUploadNonEmpty,
  readImageUploadHeader,
} from "@/constants/uploads"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const AVI_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20,
])

const oversizedBytes = (header: Uint8Array) => {
  const bytes = new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)
  bytes.set(header)
  return bytes
}

describe("image upload edge cases", () => {
  it("accepts an exact 3-byte JPEG header", async () => {
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], "min.jpg", { type: "image/jpeg" })
    await expect(readImageUploadHeader(file)).resolves.toBe(true)
    await expect(checkImageUpload(file)).resolves.toBeNull()
  })

  it.each([
    [
      "JPEG header with wrong third byte",
      new Uint8Array([0xff, 0xd8, 0x00]),
      "bad3.jpg",
      "image/jpeg",
    ],
    ["7-byte truncated PNG header", PNG_BYTES.slice(0, 7), "cut.png", "image/png"],
    [
      "PNG header with wrong final byte",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]),
      "bad8.png",
      "image/png",
    ],
    [
      "non-RIFF header carrying WEBP at offset 8",
      new Uint8Array([0x52, 0x49, 0x46, 0x00, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      "bad-riff.webp",
      "image/webp",
    ],
    ["11-byte truncated WebP header", WEBP_BYTES.slice(0, 11), "cut.webp", "image/webp"],
    [
      "WebP header with wrong final byte",
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x00]),
      "bad12.webp",
      "image/webp",
    ],
  ] as const)("refuses a %s", async (_name, bytes, name, type) => {
    const file = new File([bytes], name, { type })
    await expect(readImageUploadHeader(file)).resolves.toBe(false)
    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
  })

  it("treats a 1-byte file as non-empty", async () => {
    const file = new File([new Uint8Array([0xff])], "one.jpg", { type: "image/jpeg" })
    expect(isImageUploadNonEmpty(file)).toBe(true)
    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
  })

  it("reports empty file before unsupported MIME type", async () => {
    const file = new File([], "empty.gif", { type: "image/gif" })
    const sliceSpy = vi.spyOn(file, "slice")

    await expect(checkImageUpload(file)).resolves.toBe("common:errors.emptyFile")
    expect(sliceSpy).not.toHaveBeenCalled()
  })

  it("reports unsupported MIME type before max size", async () => {
    const file = new File([oversizedBytes(PNG_BYTES)], "large.gif", { type: "image/gif" })
    const sliceSpy = vi.spyOn(file, "slice")

    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
    expect(sliceSpy).not.toHaveBeenCalled()
  })

  it("caches header checks separately for distinct File objects", async () => {
    const valid = new File([WEBP_BYTES], "same.webp", { type: "image/webp" })
    const invalid = new File([AVI_BYTES], "same.webp", { type: "image/webp" })

    const validCheck = readImageUploadHeader(valid)
    const invalidCheck = readImageUploadHeader(invalid)

    expect(invalidCheck).not.toBe(validCheck)
    await expect(validCheck).resolves.toBe(true)
    await expect(invalidCheck).resolves.toBe(false)
  })
})
