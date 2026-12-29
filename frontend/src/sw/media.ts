/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope

import { CacheableResponsePlugin } from "workbox-cacheable-response"
import { ExpirationPlugin } from "workbox-expiration"
import { registerRoute } from "workbox-routing"
import { CacheFirst, StaleWhileRevalidate } from "workbox-strategies"

import {
  allowsStorage,
  captureSessionFence,
  ensureSessionIdentity,
  ownsSession,
  waitForIdentityWindow,
} from "./api"

const MEDIA_PRIVATE_PREFIX = "media-private:"
const MEDIA_PUBLIC = "media-public"
export const MEDIA_PUBLIC_MAX_ENTRIES = 200
export const MEDIA_PRIVATE_MAX_ENTRIES = 100

async function storeMediaResponse(
  cache: Cache,
  request: Request,
  response: Response,
  maxEntries: number
): Promise<void> {
  try {
    await cache.put(request, response.clone())
    const keys = await cache.keys()
    for (let index = 0; index < keys.length - maxEntries; index += 1) {
      await cache.delete(keys[index]!)
    }
  } catch {
    // Storage quota or cache write errors must not turn a valid response into a failure.
  }
}

/**
 * World-class media request handler with session isolation and signed URL support.
 */
export async function handleMediaRequest(
  input: RequestInfo | URL,
  event?: Event
): Promise<Response> {
  let confirmed = await ensureSessionIdentity(event)
  if (!confirmed && (await waitForIdentityWindow())) {
    confirmed = await ensureSessionIdentity(event)
  }
  const request = input instanceof Request ? input : new Request(input)
  const fence = captureSessionFence()
  const privateScope = confirmed ? fence.scope : null
  const noStore =
    request.cache === "no-store" || /\bno-store\b/i.test(request.headers.get("Cache-Control") ?? "")
  const stillOwnsSession = () => ownsSession(fence.scope, fence.lineage)
  // v2 excludes legacy signed/private responses incorrectly stored as public.
  const publicCache = await self.caches.open(`${MEDIA_PUBLIC}:v2`)
  if (!noStore) {
    const publicMatch = await publicCache.match(request)
    if (publicMatch && allowsStorage(publicMatch)) return publicMatch
    if (privateScope) {
      const privateCache = await self.caches.open(`${MEDIA_PRIVATE_PREFIX}${privateScope}`)
      const privateMatch = await privateCache.match(request)
      if (privateMatch && (await stillOwnsSession()) && allowsStorage(privateMatch))
        return privateMatch
    }
  }

  const response = await fetch(request)
  if (!(await stillOwnsSession())) return Response.error()
  if (noStore || !allowsStorage(response)) return response

  const cacheControl = response.headers.get("Cache-Control") ?? ""
  // A signed URL grants access; it does not make the response public.
  if (/\bpublic\b/i.test(cacheControl) && !/\bprivate\b/i.test(cacheControl)) {
    await storeMediaResponse(publicCache, request, response, MEDIA_PUBLIC_MAX_ENTRIES)
  } else if (privateScope) {
    const cacheName = `${MEDIA_PRIVATE_PREFIX}${privateScope}`
    const privateCache = await self.caches.open(cacheName)
    if (!(await stillOwnsSession())) return Response.error()
    await storeMediaResponse(privateCache, request, response, MEDIA_PRIVATE_MAX_ENTRIES)
    if (!(await stillOwnsSession())) {
      await self.caches.delete(cacheName)
      return Response.error()
    }
  }

  return response
}

/**
 * Initialize Media caching (images, avatars, static assets).
 */
export function initMediaCaching() {
  // Static assets from backend
  registerRoute(
    ({ url }) => url.pathname.startsWith("/static/"),
    new StaleWhileRevalidate({
      cacheName: "backend-static-cache",
      plugins: [
        new ExpirationPlugin({
          maxEntries: 100,
          maxAgeSeconds: 7 * 24 * 60 * 60, // 7 days
        }),
      ],
    })
  )

  // Explicit media requests must precede the generic image route because
  // Workbox resolves the first matching route. This preserves session isolation.
  registerRoute(
    ({ url }) => url.pathname.includes("/media/"),
    ({ request, event }) => handleMediaRequest(request, event)
  )

  // App images and icons (never cache sensitive API/auth/csrf endpoints)
  registerRoute(
    ({ url, request }) => {
      const pathname = (url?.pathname ?? "").toLowerCase()
      return (
        request.destination === "image" &&
        !pathname.startsWith("/api/") &&
        !pathname.includes("/users/me") &&
        !pathname.includes("/auth/") &&
        !pathname.includes("/csrf")
      )
    },
    new CacheFirst({
      cacheName: "image-cache",
      plugins: [
        new CacheableResponsePlugin({
          statuses: [0, 200],
        }),
        new ExpirationPlugin({
          maxEntries: 200,
          maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
        }),
      ],
    })
  )
}
