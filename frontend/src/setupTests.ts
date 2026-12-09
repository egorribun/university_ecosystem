/* eslint-disable @typescript-eslint/no-explicit-any */
import "@testing-library/jest-dom/vitest"
import "fake-indexeddb/auto"
import { TextEncoder, TextDecoder } from "node:util"
import { webcrypto } from "node:crypto"
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest"
import { toHaveNoViolations } from "jest-axe"
import { server } from "./tests/mocks/server"
import { cleanup, configure } from "@testing-library/react"
import {
  handlers as defaultHandlers,
  resetAdminDeadLetterJobs,
  resetTestEvents,
  resetTestMfa,
  resetTestSessions,
  resetTestStories,
  resetTestNews,
} from "./tests/mocks/handlers"
import i18n from "./i18n/config"
import { etagCache, responseCache } from "./api/interceptors/etagCache"
import { acceptBrowserSessionGeneration } from "./stores/sessionEpoch"
import { validateRequestBody, validateResponseBody } from "./tests/contractValidator"
import { installStrictConsole, resetStrictConsoleDiagnostics } from "./tests/strictConsole"

expect.extend(toHaveNoViolations)

configure({ asyncUtilTimeout: 15000 })

if (!process.stdout.columns || process.stdout.columns === 0) {
  process.stdout.columns = 80
}

if (!process.stderr.columns || process.stderr.columns === 0) {
  process.stderr.columns = 80
}

if (!globalThis.TextEncoder) (globalThis as any).TextEncoder = TextEncoder
if (!globalThis.TextDecoder) (globalThis as any).TextDecoder = TextDecoder as any
if (!globalThis.crypto) (globalThis as any).crypto = webcrypto
const installUrlObjectBaselines = (): void => {
  if (typeof globalThis.URL === "undefined") return
  // Vitest's built-in URL implementation expects Node Blob internals, while
  // upload tests create jsdom File instances. Keep blob URL previews as plain
  // functions so `vi.spyOn` wraps and restores cleanly without leaking mock
  // implementations across tests.
  Object.defineProperty(globalThis.URL, "createObjectURL", {
    value: () => "blob:mock-url",
    writable: true,
    configurable: true,
  })
  Object.defineProperty(globalThis.URL, "revokeObjectURL", {
    value: () => undefined,
    writable: true,
    configurable: true,
  })
}

const installScrollToBaseline = (): void => {
  if (typeof window !== "undefined") {
    window.scrollTo = () => {}
  }
}

const defaultCanvasGetContext = function (
  this: HTMLCanvasElement,
  contextId: string,
  ..._args: any[]
) {
  if (contextId === "webgl" || contextId === "experimental-webgl") {
    try {
      // Try importing gl if available
      // Note: import() is async, so we mock it synchronously if possible, or fall back to pure JS mock
      const glMod = (globalThis as any).__headless_gl_module__
      if (glMod) {
        return glMod(1024, 768)
      }
    } catch (_e) {
      /* ignore */
    }

    // Safe pure-JS mock fallback for WebGL context to prevent JSDOM test crashes
    return {
      canvas: this,
      viewport: vi.fn(),
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      getShaderInfoLog: vi.fn(() => ""),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      useProgram: vi.fn(),
      createBuffer: vi.fn(() => ({})),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      drawArrays: vi.fn(),
      drawElements: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      enable: vi.fn(),
      disable: vi.fn(),
      blendFunc: vi.fn(),
      depthFunc: vi.fn(),
      createTexture: vi.fn(() => ({})),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      texImage2D: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform3f: vi.fn(),
      uniform4f: vi.fn(),
      uniformMatrix4fv: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      getAttribLocation: vi.fn(() => 0),
      getError: vi.fn(() => 0),
      getExtension: vi.fn(() => null),
      getParameter: vi.fn(() => 1024),
      pixelStorei: vi.fn(),
      activeTexture: vi.fn(),
    } as any
  }
  return {
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray() })),
    putImageData: vi.fn(),
    createImageData: vi.fn(),
    setTransform: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    canvas: this,
  } as any
}

const installCanvasGetContextBaseline = (): void => {
  if (typeof HTMLCanvasElement !== "undefined") {
    HTMLCanvasElement.prototype.getContext = defaultCanvasGetContext
  }
}

const clearDocumentCookies = (): void => {
  if (typeof document === "undefined" || !document.cookie) return
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim()
    if (name) {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
    }
  }
}

installUrlObjectBaselines()
if (!("dispatchEvent" in globalThis)) {
  Object.defineProperty(globalThis, "dispatchEvent", {
    value: (event: Event) => {
      try {
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
          return window.dispatchEvent(event)
        }
      } catch (_e) {
        /* ignore */
      }
      return false
    },
    writable: true,
    configurable: false,
  })
}

const requestBodyMap = new WeakMap<Request, Promise<string>>()
const runtimeOverrideRequests = new WeakMap<Request, Promise<boolean>>()
const defaultHandlerSet = new Set<unknown>(defaultHandlers)
const pendingContractValidations = new Set<Promise<void>>()
const contractValidationErrors: Error[] = []

const hasMatchingRuntimeOverride = async (request: Request): Promise<boolean> => {
  for (const handler of server.listHandlers()) {
    if (defaultHandlerSet.has(handler)) {
      return false
    }
    if ("info" in handler && "method" in handler.info && typeof handler.test === "function") {
      try {
        if (await handler.test({ request })) return true
      } catch (_e) {
        /* ignore */
      }
    }
  }
  return false
}

const trackContractValidation = (promise: Promise<void>): void => {
  const tracked = promise
    .catch((error: unknown) => {
      contractValidationErrors.push(error instanceof Error ? error : new Error(String(error)))
    })
    .finally(() => {
      pendingContractValidations.delete(tracked)
    })
  pendingContractValidations.add(tracked)
}

const isContractValidatedUrl = (url: URL): boolean => {
  const path = url.pathname
  if (path.startsWith("/assets/") || path.startsWith("/static/") || path.startsWith("/media/")) {
    return false
  }
  return (
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    path.startsWith("/api/") ||
    path.startsWith("/auth/")
  )
}

beforeAll(async () => {
  installStrictConsole()
  await i18n.changeLanguage("en")
  if (typeof document !== "undefined") {
    // jsdom env only — guard for node-env tests (Wave 133 SW1 ssrCookie tests use
    // `@vitest-environment node` directive, where `document` is undefined).
    document.documentElement.lang = "en"
  }
  server.listen({ onUnhandledFrame: "warn" })

  // ── Contract validation hook (Phase 3 QA) ─────────────────────────────────
  // Validates MSW-mocked request + response pairs against openapi.json,
  // including unprefixed DEV `api.*` paths served by shared `handlers.ts`
  // mocks. Per-test `server.use(...)` response overrides on unprefixed paths
  // may intentionally inject malformed/degraded payloads to exercise defensive
  // UI fallbacks, so response validation runs on all `/api/*` paths and all
  // shared default handlers while request bodies are always validated.
  // Pending promises are tracked and awaited in `afterEach` so contract
  // violations fail deterministically without floating unhandled rejections.
  // Set CONTRACT_VALIDATION_DISABLED=1 in your environment to bypass (e.g.
  // while generating new mock handlers before the schema is updated).
  if (process.env["CONTRACT_VALIDATION_DISABLED"] !== "1") {
    server.events.on("request:start", ({ request }) => {
      try {
        const url = new URL(request.url)
        if (!isContractValidatedUrl(url)) return

        if (!url.pathname.startsWith("/api/")) {
          const overrideCheck = hasMatchingRuntimeOverride(request.clone())
          runtimeOverrideRequests.set(request, overrideCheck)
          overrideCheck.catch(() => false)
        }

        if (["POST", "PUT", "PATCH"].includes(request.method.toUpperCase())) {
          const contentType = request.headers.get("content-type") ?? ""
          if (contentType.includes("application/json")) {
            const bodyPromise = request.clone().text()
            requestBodyMap.set(request, bodyPromise)
            bodyPromise.catch(() => {}) // Silence unhandled rejection warnings
          }
        }
      } catch (_e) {
        /* ignore */
      }
    })

    server.events.on("response:mocked", ({ request, response }) => {
      try {
        const url = new URL(request.url)
        if (!isContractValidatedUrl(url)) return
        const path = url.pathname

        // Validate response body for all /api/* paths and all shared default handlers
        const contentType = response.headers.get("content-type") ?? ""
        if (contentType.includes("application/json")) {
          const overridePromise = path.startsWith("/api/")
            ? Promise.resolve(false)
            : (runtimeOverrideRequests.get(request) ?? Promise.resolve(false))
          const responseTextPromise = response.clone().text()
          trackContractValidation(
            Promise.all([overridePromise, responseTextPromise]).then(([isOverride, text]) => {
              if (isOverride || !text.trim()) return
              const body = JSON.parse(text)
              validateResponseBody({
                path,
                method: request.method,
                statusCode: response.status,
                body,
              })
            })
          )
        }

        // Validate request body for mutation methods
        if (["POST", "PUT", "PATCH"].includes(request.method.toUpperCase())) {
          const requestContentType = request.headers.get("content-type") ?? ""
          if (requestContentType.includes("application/json")) {
            const bodyPromise = requestBodyMap.get(request)
            if (bodyPromise) {
              trackContractValidation(
                bodyPromise.then((text: string) => {
                  if (!text.trim()) return
                  const body = JSON.parse(text)
                  validateRequestBody({ path, method: request.method, body })
                })
              )
            }
          }
        }
      } catch (error) {
        contractValidationErrors.push(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
})

import { resetDatabaseForTesting } from "./db"

afterEach(async () => {
  // Unmount every React tree before resetting i18next and shared stores.  The
  // language change notifies useTranslation subscribers synchronously; if a
  // tree is still mounted, React correctly reports an update outside `act`
  // and can retain it into the next test file when workers are reused.
  const contractErrors: Error[] = []
  try {
    cleanup()
    while (pendingContractValidations.size > 0) {
      await Promise.all([...pendingContractValidations])
    }
    contractErrors.push(...contractValidationErrors.splice(0))
  } finally {
    resetStrictConsoleDiagnostics()
    server.resetHandlers()
    resetTestSessions()
    resetTestEvents()
    resetTestStories()
    resetTestNews()
    resetTestMfa()
    resetAdminDeadLetterJobs()
    etagCache.clear()
    responseCache.clear()
    await i18n.changeLanguage("en")
    installUrlObjectBaselines()
    installScrollToBaseline()
    installCanvasGetContextBaseline()
    if (typeof window !== "undefined") {
      Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
      try {
        window.localStorage?.clear()
      } catch (_e) {
        /* ignore */
      }
      acceptBrowserSessionGeneration()
      try {
        window.sessionStorage?.clear()
      } catch (_e) {
        /* ignore */
      }
    }
    if (typeof document !== "undefined") {
      document.documentElement.lang = "en"
      clearDocumentCookies()
    }
    await resetDatabaseForTesting()
  }

  if (contractErrors.length > 0) {
    throw contractErrors[0]
  }
})

afterAll(() => {
  server.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Wave 133 SW1 — guard window-touching polyfills with typeof check so node-env
// tests (e.g. ssrCookie.test.ts via `@vitest-environment node`) don't crash on
// `window is not defined` when the setupFile loads. jsdom-env tests behave
// identically (typeof window === "object") and continue to receive the polyfills.
if (typeof window !== "undefined") {
  // Polyfill/mock localStorage and sessionStorage for Node 22+ / JSDOM conflicts
  const mockStorageMethods = () => {
    const stores = new WeakMap<any, Record<string, string>>()
    const getStore = (obj: any) => {
      let store = stores.get(obj)
      if (!store) {
        store = {}
        stores.set(obj, store)
      }
      return store
    }

    if (typeof window.Storage !== "undefined") {
      // Keep these baseline implementations as plain functions. `vi.spyOn`
      // must be able to replace and then restore them between tests. Wrapping
      // the baseline in `vi.fn` makes `spyOn` reuse the same mock object, so a
      // test-specific throwing implementation leaks into later tests even
      // after `vi.restoreAllMocks()`.
      window.Storage.prototype.getItem = function (this: any, key: string) {
        const store = getStore(this)
        return store[key] ?? null
      }
      window.Storage.prototype.setItem = function (this: any, key: string, value: string) {
        const store = getStore(this)
        store[key] = String(value)
      }
      window.Storage.prototype.removeItem = function (this: any, key: string) {
        const store = getStore(this)
        delete store[key]
      }
      window.Storage.prototype.clear = function (this: any) {
        const store = getStore(this)
        for (const k of Object.keys(store)) {
          delete store[k]
        }
      }
      window.Storage.prototype.key = function (this: any, index: number) {
        const store = getStore(this)
        return Object.keys(store)[index] ?? null
      }
      Object.defineProperty(window.Storage.prototype, "length", {
        get(this: any) {
          const store = getStore(this)
          return Object.keys(store).length
        },
        configurable: true,
      })
    }
  }

  try {
    mockStorageMethods()
    if (!window.localStorage || typeof window.localStorage.clear !== "function") {
      Object.defineProperty(window, "localStorage", {
        value: Object.create(window.Storage.prototype),
        writable: true,
        configurable: true,
      })
    }
    if (!window.sessionStorage || typeof window.sessionStorage.clear !== "function") {
      Object.defineProperty(window, "sessionStorage", {
        value: Object.create(window.Storage.prototype),
        writable: true,
        configurable: true,
      })
    }
    // Override globalThis as well to avoid node-level experimental conflicts
    Object.defineProperty(globalThis, "localStorage", {
      value: window.localStorage,
      writable: true,
      configurable: true,
    })
    Object.defineProperty(globalThis, "sessionStorage", {
      value: window.sessionStorage,
      writable: true,
      configurable: true,
    })
  } catch (_e) {
    /* ignore */
  }

  // Wrap StorageEvent to support custom/mocked Storage objects in JSDOM
  if (typeof window.StorageEvent !== "undefined") {
    const NativeStorageEvent = window.StorageEvent
    window.StorageEvent = function (type: string, eventInitDict?: any) {
      if (eventInitDict && eventInitDict.storageArea) {
        try {
          new NativeStorageEvent(type, { storageArea: eventInitDict.storageArea })
        } catch (_e) {
          const { storageArea, ...rest } = eventInitDict
          const event = new NativeStorageEvent(type, rest)
          Object.defineProperty(event, "storageArea", {
            value: storageArea,
            configurable: true,
            enumerable: true,
            writable: false,
          })
          return event
        }
      }
      return new NativeStorageEvent(type, eventInitDict)
    } as any
    window.StorageEvent.prototype = NativeStorageEvent.prototype
  }

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    // Keep the shared baseline as a plain function. `restoreMocks` restores
    // spies between tests and would otherwise erase a `vi.fn` implementation,
    // leaving later consumers with an undefined MediaQueryList.
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  })

  if (!("IntersectionObserver" in window)) {
    Object.defineProperty(window, "IntersectionObserver", {
      writable: true,
      configurable: true,
      value: class {
        constructor() {}
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    })
  }

  // ResizeObserver polyfill — jsdom lacks it, StoryList (scroll edge-fade detection) uses it
  // (Wave 113 SW6 polish — fixes 3 StoryList.test.tsx "ResizeObserver is not defined" errors).
  if (!("ResizeObserver" in window)) {
    Object.defineProperty(window, "ResizeObserver", {
      writable: true,
      configurable: true,
      value: class {
        constructor() {}
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    })
  }
}

// PointerEvent capture polyfill — jsdom doesn't implement Element.hasPointerCapture /
// setPointerCapture / releasePointerCapture. StoryList drag-to-scroll, StoryViewer swipe,
// and various Radix UI triggers call them (Wave 113 SW6 polish).
if (typeof Element !== "undefined") {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {}
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {}
  }
  // jsdom lacks scrollIntoView too
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
}

installScrollToBaseline()

vi.mock("qrcode.react", () => ({
  QRCodeSVG: () => null,
}))

vi.mock("@/push/subscribe", () => ({
  recoverPushConsentFromBrowser: vi.fn(async () => false),
  hasPushConsent: vi.fn(() => false),
  softSyncPushSubscription: vi.fn(async () => null),
  syncPushForConfirmedIdentity: vi.fn(async () => null),
  releasePushServerBinding: vi.fn(async () => undefined),
  setPushConsent: vi.fn(),
  isPushSupported: vi.fn(() => false),
}))

vi.mock("@/utils/cryptoWorker", () => ({
  cryptoWorker: {
    pbkdf2: vi.fn().mockResolvedValue("mock_pbkdf2"),
    scrypt: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    hmacSha256: vi.fn().mockImplementation(async ({ json, key }: { json: string; key: string }) => {
      const crypto = await import("node:crypto")
      return crypto.createHmac("sha256", key).update(json).digest("base64")
    }),
  },
}))

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { initSync as initSanitizer } from "wasm-sanitizer"

try {
  const dirname = path.dirname(fileURLToPath(import.meta.url))
  const sanitizerWasmPath = path.resolve(dirname, "../wasm-sanitizer/pkg/wasm_sanitizer_bg.wasm")
  const sanitizerWasmBuffer = fs.readFileSync(sanitizerWasmPath)
  initSanitizer({ module: sanitizerWasmBuffer })
} catch (e) {
  console.error("Failed to initialize WASM modules for tests:", e)
}

installCanvasGetContextBaseline()
