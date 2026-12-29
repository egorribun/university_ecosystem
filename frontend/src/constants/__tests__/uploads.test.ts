import { describe, expect, it, vi } from "vitest"

import {
  IMAGE_UPLOAD_ACCEPT,
  MAX_IMAGE_UPLOAD_BYTES,
  checkImageUpload,
  isImageUploadNonEmpty,
  isImageUploadSize,
  isImageUploadType,
  readImageUploadHeader,
} from "@/constants/uploads"

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const AVI_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20,
])
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
])

const oversizedBytes = (header: Uint8Array) => {
  const bytes = new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)
  bytes.set(header)
  return bytes
}

describe("image upload checks", () => {
  it("exports the accepted MIME types and size helpers", () => {
    expect(IMAGE_UPLOAD_ACCEPT).toBe("image/jpeg,image/png,image/webp")
    const empty = new File([], "empty.jpg", { type: "image/jpeg" })
    const valid = new File([JPEG_BYTES], "photo.jpg", { type: "image/jpeg" })

    expect(isImageUploadNonEmpty(empty)).toBe(false)
    expect(isImageUploadNonEmpty(valid)).toBe(true)
    expect(isImageUploadType(valid)).toBe(true)
    expect(isImageUploadSize(valid)).toBe(true)
  })

  it.each([
    ["JPEG", JPEG_BYTES, "cover.jpg", "image/jpeg"],
    ["PNG", PNG_BYTES, "cover.png", "image/png"],
    ["WebP", WEBP_BYTES, "cover.webp", "image/webp"],
  ] as const)("accepts a valid %s header", async (_name, bytes, name, type) => {
    const file = new File([bytes], name, { type })
    await expect(readImageUploadHeader(file)).resolves.toBe(true)
    await expect(checkImageUpload(file)).resolves.toBeNull()
  })

  it.each([
    ["RIFF AVI container", AVI_BYTES, "clip.webp", "image/webp"],
    ["2-byte truncated header", new Uint8Array([0xff, 0xd8]), "cut.jpg", "image/jpeg"],
    ["HEIC renamed to .jpg", HEIC_BYTES, "photo.jpg", "image/jpeg"],
  ] as const)("refuses a %s", async (_name, bytes, name, type) => {
    const file = new File([bytes], name, { type })
    await expect(readImageUploadHeader(file)).resolves.toBe(false)
    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
  })

  it("refuses a 0-byte file before reading its header", async () => {
    const file = new File([], "empty.jpg", { type: "image/jpeg" })
    const sliceSpy = vi.spyOn(file, "slice")

    await expect(checkImageUpload(file)).resolves.toBe("common:errors.emptyFile")
    expect(sliceSpy).not.toHaveBeenCalled()
  })

  it("refuses an unsupported MIME type before reading its header", async () => {
    const file = new File([PNG_BYTES], "cover.gif", { type: "image/gif" })
    const sliceSpy = vi.spyOn(file, "slice")

    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
    expect(sliceSpy).not.toHaveBeenCalled()
  })

  it("refuses an oversized valid PNG with the max size error", async () => {
    const file = new File([oversizedBytes(PNG_BYTES)], "large.png", { type: "image/png" })
    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageMaxSize")
  })

  it("reports format before size for an oversized fake JPEG", async () => {
    const file = new File([oversizedBytes(HEIC_BYTES)], "fake.jpg", { type: "image/jpeg" })
    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
  })

  it("returns false when reading the header rejects", async () => {
    const file = new File([PNG_BYTES], "unreadable.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({
      arrayBuffer: () => Promise.reject(new Error("read failed")),
    } as Blob)

    await expect(readImageUploadHeader(file)).resolves.toBe(false)
    await expect(checkImageUpload(file)).resolves.toBe("news:form.validation.imageFormats")
  })

  it("reads only the first 12 bytes and caches header checks per File", async () => {
    const file = new File([WEBP_BYTES], "cached.webp", { type: "image/webp" })
    const sliceSpy = vi.spyOn(file, "slice")

    const first = readImageUploadHeader(file)
    const second = readImageUploadHeader(file)

    expect(second).toBe(first)
    await expect(first).resolves.toBe(true)
    await expect(checkImageUpload(file)).resolves.toBeNull()
    expect(sliceSpy).toHaveBeenCalledTimes(1)
    expect(sliceSpy).toHaveBeenCalledWith(0, 12)
  })
})
