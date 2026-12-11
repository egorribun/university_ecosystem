/**
 * Web Worker for heavy cryptographic operations.
 * Uses Rust WASM to avoid blocking the main thread.
 */

import init, {
  pbkdf2_derive,
  scrypt_derive,
  hmac_sha256_sign_base64,
} from "../../rust-crypto/pkg/uni_wasm_crypto.js"

let wasmInitPromise: Promise<unknown> | null = null

async function getWasm() {
  if (!wasmInitPromise) {
    wasmInitPromise = init().catch((error: unknown) => {
      wasmInitPromise = null
      throw error
    })
  }
  return wasmInitPromise
}

self.onmessage = async (event: MessageEvent) => {
  if (!event.data || typeof event.data !== "object") return
  const { type, payload, id } = event.data as {
    type?: unknown
    payload?: unknown
    id?: unknown
  }

  try {
    await getWasm()
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid crypto worker payload")
    }

    if (type === "SCRYPT") {
      const { password, salt, N, r, p, dkLen } = payload as {
        password: Uint8Array
        salt: Uint8Array
        N: number
        r: number
        p: number
        dkLen: number
      }

      const result = scrypt_derive(password, salt, N, r, p, dkLen)
      self.postMessage({ id, result: Array.from(result) })
    } else if (type === "PBKDF2") {
      const { value, salt, keySize, iterations } = payload as {
        value: string
        salt: string
        keySize: number
        iterations: number
      }
      /* Previous implementation expected a hex output for pbkdf2 and took keySize in bits.
         Our WASM pbkdf2_derive takes key_size in bytes. Wait, previous was keySize=256 bits,
         so bytes should be keySize / 8. No, crypto-js used "words" so 256/32 = 8 words = 32 bytes.
         In `useProfileSync`, pbkdf2 derives a key for AES-GCM (which needs 256 bits = 32 bytes).
         Let's just pass `keySize / 8` to Rust which expects `key_size` in bytes. */

      const byteLen = Math.floor(keySize / 8)
      const hex = pbkdf2_derive(value, salt, iterations, byteLen)
      self.postMessage({ id, result: hex })
    } else if (type === "HMAC_SHA256") {
      const { json, key } = payload as { json: string; key: string }
      const base64 = hmac_sha256_sign_base64(key, json)
      self.postMessage({ id, result: base64 })
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown worker error"
    self.postMessage({ id, error: message })
  }
}
