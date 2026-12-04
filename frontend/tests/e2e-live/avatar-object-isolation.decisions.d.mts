import type { Buffer } from "node:buffer"

export interface AvatarKeyVerdict {
  ownerScoped: boolean
  randomHex: string | null
  randomBits: number
  randomIsNotUserId: boolean
}

export declare const MIN_RANDOM_BITS: number
export declare const PUBLIC_IMAGE_ROUTE: string
export declare const PUBLIC_STORAGE_ROUTE: string
export declare function crc32(bytes: Uint8Array): number
export declare function syntheticPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number]
): Buffer
export declare function avatarObjectKey(avatarUrl: unknown, base: string): string | null
export declare function avatarKeyVerdict(key: unknown, userId: unknown): AvatarKeyVerdict
export declare function independentRandomParts(left: unknown, right: unknown): boolean
export declare function guessedAvatarKeys(key: string, userId: string): string[]
export declare function privateAttachmentKey(
  attachmentUrl: unknown,
  chatId: unknown,
  base: string
): string | null
export declare function publicPathsFor(key: string): [string, string]
export declare function refusesPublicRead(status: number): boolean
export declare function hasNoMutationRoute(status: number): boolean
