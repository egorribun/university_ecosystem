/**
 * Limits of a photo upload (news cover, event image, story cover, avatar).
 * The server checks the same in `save_image` (`app/utils/files.py`).
 */
export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024

const IMAGE_UPLOAD_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"]

/** `accept` value of a photo file input. */
export const IMAGE_UPLOAD_ACCEPT = IMAGE_UPLOAD_TYPES.join(",")

export type ImageUploadRefusal =
  | "common:errors.emptyFile"
  | "news:form.validation.imageFormats"
  | "news:form.validation.imageMaxSize"
  | null

const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const WEBP_RIFF = [0x52, 0x49, 0x46, 0x46] as const
const WEBP_MARK = [0x57, 0x45, 0x42, 0x50] as const

const headerCheckCache = new WeakMap<File, Promise<boolean>>()

const matchesBytesAt = (bytes: Uint8Array, offset: number, expected: readonly number[]): boolean =>
  bytes.length >= offset + expected.length &&
  expected.every((value, index) => bytes[offset + index] === value)

const hasImageHeader = (bytes: Uint8Array): boolean =>
  matchesBytesAt(bytes, 0, JPEG_SIGNATURE) ||
  matchesBytesAt(bytes, 0, PNG_SIGNATURE) ||
  (matchesBytesAt(bytes, 0, WEBP_RIFF) && matchesBytesAt(bytes, 8, WEBP_MARK))

export const isImageUploadNonEmpty = (file: File): boolean => file.size > 0

export const isImageUploadType = (file: File): boolean =>
  IMAGE_UPLOAD_TYPES.includes(file.type.toLowerCase())

export const isImageUploadSize = (file: File): boolean => file.size <= MAX_IMAGE_UPLOAD_BYTES

/** Reads the first 12 bytes of a photo and verifies its magic-byte header. */
export const readImageUploadHeader = (file: File): Promise<boolean> => {
  const cached = headerCheckCache.get(file)
  if (cached) return cached
  const check = file
    .slice(0, 12)
    .arrayBuffer()
    .then((buffer) => hasImageHeader(new Uint8Array(buffer)))
    .catch(() => false)
  headerCheckCache.set(file, check)
  return check
}

/** Checks emptiness, MIME type, magic-byte header, and size in order. */
export const checkImageUpload = async (file: File): Promise<ImageUploadRefusal> => {
  if (!isImageUploadNonEmpty(file)) return "common:errors.emptyFile"
  if (!isImageUploadType(file)) return "news:form.validation.imageFormats"
  if (!(await readImageUploadHeader(file))) return "news:form.validation.imageFormats"
  if (!isImageUploadSize(file)) return "news:form.validation.imageMaxSize"
  return null
}
