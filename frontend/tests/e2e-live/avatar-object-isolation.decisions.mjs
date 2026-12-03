// Decisions the live avatar object-isolation acceptance applies to real upload results and
// probe answers. The spec and its contract import the same functions.
import { Buffer } from "node:buffer"
import { deflateSync } from "node:zlib"

/** Public avatar keys must carry at least this much server-generated randomness. */
export const MIN_RANDOM_BITS = 128

/** Public image paths that must never serve a private object. */
export const PUBLIC_IMAGE_ROUTE = "/api/v1/img/"
export const PUBLIC_STORAGE_ROUTE = "/storage/uploads/"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  }
  return value >>> 0
})

export function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii")
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, crc])
}

/** A small, valid 8-bit truecolour PNG generated in memory, filled with one colour. */
export function syntheticPng(width, height, [red, green, blue]) {
  for (const value of [width, height]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
      throw new RangeError("A synthetic PNG side is 1 to 64 pixels")
    }
  }
  for (const channel of [red, green, blue]) {
    if (!Number.isSafeInteger(channel) || channel < 0 || channel > 255) {
      throw new RangeError("A synthetic PNG channel is 0 to 255")
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // truecolour
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x += 1) row.set([red, green, blue], 1 + x * 3)
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

function parseUrl(value, base) {
  if (typeof value !== "string" || value.trim() === "") return null
  try {
    const parsed = new globalThis.URL(value, base)
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "") return null
    return parsed
  } catch {
    return null
  }
}

/** The storage key behind a public avatar URL, or null for any other URL shape. */
export function avatarObjectKey(avatarUrl, base) {
  const parsed = parseUrl(avatarUrl, base)
  if (!parsed || !parsed.pathname.startsWith(`${PUBLIC_IMAGE_ROUTE}avatars/`)) return null
  const key = decodeURIComponent(parsed.pathname.slice(PUBLIC_IMAGE_ROUTE.length))
  return /^avatars\/[a-z0-9._-]+$/u.test(key) ? key : null
}

/**
 * Splits an avatar key into its owner-scoped prefix and its random part. The prefix names
 * the owner so the backend can check ownership before it deletes the object; only the
 * random part makes the key unguessable.
 */
export function avatarKeyVerdict(key, userId) {
  const verdict = { ownerScoped: false, randomHex: null, randomBits: 0, randomIsNotUserId: false }
  if (typeof key !== "string" || typeof userId !== "string" || !UUID_RE.test(userId)) {
    return verdict
  }
  const match = key.match(/^avatars\/user_([0-9a-f-]{36})_avatar_([0-9a-f]+)\.[a-z0-9]+$/u)
  if (!match) return verdict
  const randomHex = match[2]
  return {
    ownerScoped: match[1] === userId,
    randomHex,
    randomBits: randomHex.length * 4,
    randomIsNotUserId: !randomHex.includes(userId.replaceAll("-", "")),
  }
}

/**
 * Two random parts from consecutive uploads are independent, not a counter: they differ,
 * and they are further apart than any sequence of 2^64 uploads could make them.
 */
export function independentRandomParts(left, right) {
  const hex = /^[0-9a-f]{32,}$/u
  if (typeof left !== "string" || typeof right !== "string") return false
  if (!hex.test(left) || !hex.test(right) || left === right) return false
  const distance = BigInt(`0x${left}`) - BigInt(`0x${right}`)
  return (distance < 0n ? -distance : distance) >= 1n << 64n
}

/**
 * Keys an attacker can derive from what is public about the owner (the user id and the
 * observed key): the prefix without the random part, the bare id, and the neighbours of
 * the observed random part. None of them may exist.
 */
export function guessedAvatarKeys(key, userId) {
  const verdict = avatarKeyVerdict(key, userId)
  if (!verdict.ownerScoped || !verdict.randomHex) {
    throw new TypeError("Guesses need an owner-scoped avatar key")
  }
  const extension = key.slice(key.lastIndexOf("."))
  const width = verdict.randomHex.length
  const value = BigInt(`0x${verdict.randomHex}`)
  const neighbour = (delta) =>
    (value + delta + (1n << BigInt(width * 4))) % (1n << BigInt(width * 4))
  const neighbourHex = (delta) => neighbour(delta).toString(16).padStart(width, "0")
  return [
    `avatars/user_${userId}_avatar${extension}`,
    `avatars/user_${userId}${extension}`,
    `avatars/${userId}${extension}`,
    `avatars/user_${userId}_avatar_${neighbourHex(1n)}${extension}`,
    `avatars/user_${userId}_avatar_${neighbourHex(-1n)}${extension}`,
  ]
}

/** The private storage key behind an authorized chat attachment URL, or null. */
export function privateAttachmentKey(attachmentUrl, chatId, base) {
  const parsed = parseUrl(attachmentUrl, base)
  if (!parsed || typeof chatId !== "string" || !UUID_RE.test(chatId)) return null
  const prefix = `/api/v1/chats/${chatId}/attachments/`
  if (!parsed.pathname.startsWith(prefix)) return null
  const filename = parsed.pathname.slice(prefix.length)
  const shape = new RegExp(`^chat_${chatId}_[0-9a-f]{32}\\.[a-z0-9]+$`, "u")
  return shape.test(filename) ? `chat_uploads/${filename}` : null
}

/** The two public paths an object key could be requested through. */
export function publicPathsFor(key) {
  return [`${PUBLIC_IMAGE_ROUTE}${key}`, `${PUBLIC_STORAGE_ROUTE}${key}`]
}

/** A public path refuses a private object with 403 or 404, never with its bytes. */
export function refusesPublicRead(status) {
  return status === 403 || status === 404
}

/** A write aimed at another user's avatar has no route: 404, or 405 for a GET-only path. */
export function hasNoMutationRoute(status) {
  return status === 404 || status === 405
}
