/**
 * The chat attachment policy the backend enforces (`chat_attachment_*` in
 * app/core/config/storage.py). `tests/test_chat_attachment_contract.py` fails
 * when this file and the backend defaults drift, so the picker never offers a
 * type the server rejects.
 */
export const CHAT_ATTACHMENT_ALLOWED_EXTENSIONS = [
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".mp4",
  ".mov",
  ".pdf",
  ".txt",
] as const

export const CHAT_ATTACHMENT_ALLOWED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/quicktime",
  "application/pdf",
  "text/plain",
] as const

export const CHAT_ATTACHMENT_MAX_FILES = 5 as const
export const CHAT_ATTACHMENT_MAX_FILE_BYTES = 15728640 as const
export const CHAT_ATTACHMENT_MAX_TOTAL_BYTES = 31457280 as const
