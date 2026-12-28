/**
 * Limits of a photo upload (news cover, event image, story cover, avatar).
 * The server checks the same in `save_image` (`app/utils/files.py`).
 */
export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024

const IMAGE_UPLOAD_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"]

/** `accept` value of a photo file input. */
export const IMAGE_UPLOAD_ACCEPT = IMAGE_UPLOAD_TYPES.join(",")

export const isImageUploadType = (file: File): boolean =>
  IMAGE_UPLOAD_TYPES.includes(file.type.toLowerCase())

export const isImageUploadSize = (file: File): boolean => file.size <= MAX_IMAGE_UPLOAD_BYTES

/** Text key of the reason a photo would be refused, or null when it may be sent. */
export const imageUploadRefusal = (file: File) => {
  if (!isImageUploadType(file)) return "news:form.validation.imageFormats"
  if (!isImageUploadSize(file)) return "news:form.validation.imageMaxSize"
  return null
}
