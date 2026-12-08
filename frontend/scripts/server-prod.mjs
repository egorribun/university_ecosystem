// Wave 131 Phase 4 — production Node SSR wrapper.
//
// This script is the runtime that the new frontend.Dockerfile (W131 SW3)
// executes via `node ./scripts/server-prod.mjs`. It binds the tanstackStart
// server entry handler exported by `dist/server/server.js` (built by
// vite + the tanstackStart plugin in spa mode) to a standard Node
// http.createServer, listening on `process.env.PORT ?? 3000`.
//
// Why a custom wrapper instead of the canonical `nitro()` plugin:
// see the comment block at the top of `vite.config.mts`. Adopting
// nitro() restructures outputs from `dist/...` → `.output/...` which
// cascades to vite-plugin-pwa's injectManifest glob (manifest goes
// empty), wave127-build-x3.sh detection, LHCI staticDistDir, and
// frontend.Dockerfile COPY paths. The wrapper preserves all those
// pre-W131 paths.
//
// What this wrapper does:
//   1. Imports `dist/server/server.js`'s default export, which is a
//      TanStack Start `ServerEntry` shape: `{ fetch(request: Request)
//      => Response | Promise<Response> }` (per W126 SW3 server.ts).
//   2. Binds it via Node's built-in `http.createServer` + a Web Standards
//      Request → IncomingMessage adapter. Node 22+ has `Request` /
//      `Response` / `ReadableStream` as globals; the adapter just
//      bridges Node's IncomingMessage <-> Web Request and Web Response
//      <-> ServerResponse.
//   3. Listens on `process.env.PORT ?? 3000` on `0.0.0.0` (bind-all so
//      Docker / k8s probes can reach it).
//   4. Adds graceful SIGTERM shutdown — closes the http server with a
//      30s drain window so in-flight SSR requests complete before
//      Node exits. Matches the k8s `terminationGracePeriodSeconds: 30`
//      in deployment.yaml.
//
// Health check: see SW2. The handler at `/healthz` is added inside
// `frontend/src/server.ts` (or as a route file) and short-circuits
// before any auth / theme / lang extraction so it stays fast.
//
// Logging: simple stdout per-request log line. Production-grade
// observability (Sentry server-side, OTEL traces) can be layered on
// in a future polish wave; out of W131 Phase 4 scope.

import { randomBytes } from "node:crypto"
import { createReadStream, lstatSync, readFileSync, realpathSync } from "node:fs"
import { createServer } from "node:http"
import { Readable, pipeline } from "node:stream"
import { createGzip } from "node:zlib"
import path from "node:path"
import process from "node:process"
import { pathToFileURL } from "node:url"
// Wave 175 SW8 — CONTENT_TYPES extracted to a side-effect-free module
// (`scripts/contentTypes.mjs`) so regression tests can import the map
// without triggering this script's top-level createServer + listen.
import { CONTENT_TYPES } from "./contentTypes.mjs"
import { createNotFoundResponse, shouldServeNotFoundDocument } from "./not-found-response.mjs"
import { pipeResponseBody, serverErrorType } from "./server-response-stream.mjs"
import { warmSsrRuntime } from "./server-readiness.mjs"
import { sanitizeRequestTarget } from "./server-request-log.mjs"
import { resolveStaticFile } from "./server-static.mjs"
import {
  acceptsGzip,
  gzipResponse,
  isLhciSsrResponseMode,
  prepareLhciSsrResponse,
  shouldCompressContentType,
} from "./lhci-ssr-response.mjs"
import { resolveLhciPreviewMode } from "./lhci-preview-mode.mjs"
import {
  applyNodeCspToHtmlResponse,
  buildNodeCspHeaders,
  createCspNoncePlaceholderTransform,
  replaceCspNoncePlaceholder,
  shouldUpgradeInsecureRequests,
} from "./server-csp.mjs"

// The bounded Lighthouse SSR preview owns its port explicitly.  Prefer that
// value over a runner-wide `PORT` so an unrelated environment variable cannot
// make the readiness probe wait on a different listener.  Production keeps
// the conventional PORT precedence because the preview flag is fail-closed.
const lhciPreviewMode = resolveLhciPreviewMode()
const PORT = Number(
  (isLhciSsrResponseMode() && lhciPreviewMode.kind === "ssr" ? lhciPreviewMode.port : undefined) ??
    process.env.PORT ??
    3000
)
const HOST = process.env.HOST ?? "0.0.0.0"

// `dist/server/server.js` is emitted by `npm run build` in CWD. The
// wrapper expects to be run from the frontend/ directory (Dockerfile
// WORKDIR /app, server-prod.mjs at /app/scripts/server-prod.mjs, dist
// at /app/dist).
const cwd = process.cwd()
const handlerEntryPath = path.resolve(cwd, "dist", "server", "server.js")
const handlerEntryUrl = pathToFileURL(handlerEntryPath).href
// Wave 131 SW7 — static file root. tanstackStart's server-entry handler
// only renders routes; static assets (`/assets/*`, `/favicon.ico`, `/sw.js`,
// `/manifest.webmanifest`, `/icon-*.png`, `/maskable-icon-*.png`,
// `/offline.html`, `/static-shell-i18n.js`, etc.) live in `dist/client/`
// and are served by vite preview's built-in static server during dev.
// Production needs the wrapper to handle that explicitly.
const staticRoot = path.resolve(cwd, "dist", "client")
const notFoundDocumentPath = path.join(staticRoot, "not-found.html")
const DEFAULT_REQUEST_HOST = `${HOST}:${PORT}`

// The 404 page is intentionally read once at startup: it is a small immutable
// document, and doing so keeps unknown navigations off the synchronous file
// system path while still failing closed when a build omitted the artifact.
let notFoundDocument = null
try {
  const candidate = readFileSync(notFoundDocumentPath, "utf8")
  if (candidate.trim().length > 0) notFoundDocument = candidate
} catch {
  // A missing fallback should not prevent health probes from starting. The
  // SSR handler's original 404 response remains the safe fallback in that
  // case, and the build/LHCI route preparation fails when the artifact is
  // required.
}

const handlerModule = await import(handlerEntryUrl)
const handler = handlerModule.default ?? handlerModule
if (typeof handler?.fetch !== "function") {
  console.error(
    `server-prod: imported module from ${handlerEntryPath} does not expose .fetch handler. ` +
      `Run 'npm run build' first to produce dist/server/server.js.`
  )
  process.exit(1)
}

// Wave 131 SW7 — minimal content-type map. Covers what `dist/client/`
// actually contains; unknown extensions fall through to
// `application/octet-stream` (browsers handle that gracefully for the
// few stragglers like .map source-map files).
// Wave 173 SW1 — `.wasm: application/wasm` invariant lives in
// `./contentTypes.mjs` (imported above). Wave 175 SW8 extracted the map
// to a side-effect-free module so regression tests can verify the
// invariant without triggering server startup.
//
// Closes W131 SW7 omission that lay dormant ≥17 waves because /messenger
// (chat — the only feature exercising crypto.worker) was Phase 5 punted.

function serveStatic(req, res, urlPath) {
  // Security: resolve and validate the decoded path before touching the
  // filesystem.  Malformed URI encoding and traversal both fail closed.
  const filePath = resolveStaticFile(staticRoot, urlPath)
  if (!filePath) return false
  const resolveRealPath = realpathSync.native ?? realpathSync
  let stat
  let realRoot
  let realFilePath
  try {
    stat = lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return false
    realRoot = resolveRealPath(staticRoot)
    realFilePath = resolveRealPath(filePath)
  } catch {
    return false
  }
  const relative = path.relative(realRoot, realFilePath)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return false
  }
  const normalizedUrlPath = `/${relative.split(path.sep).join("/")}`
  const ext = path.extname(realFilePath).toLowerCase()
  if (ext === ".map") return false
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream"
  const isHtml = contentType.toLowerCase().includes("text/html")
  const nonce = isHtml ? randomBytes(16).toString("base64") : undefined
  const compress =
    acceptsGzip(req.headers["accept-encoding"]) && shouldCompressContentType(contentType)
  res.statusCode = 200
  res.setHeader("content-type", contentType)
  if (isHtml) {
    res.setHeader("referrer-policy", "no-referrer")
    const cspOptions = {
      upgradeInsecureRequests: shouldUpgradeInsecureRequests({
        host: req.headers.host,
        forwardedProto: req.headers["x-forwarded-proto"],
      }),
    }
    for (const [name, value] of Object.entries(buildNodeCspHeaders(nonce, cspOptions))) {
      res.setHeader(name, value)
    }
    res.setHeader("cache-control", "no-store, private, max-age=0")
    res.removeHeader("etag")
    res.removeHeader("last-modified")
    res.removeHeader("content-length")
  }
  if (compress) {
    res.removeHeader("content-length")
    res.setHeader("content-encoding", "gzip")
    res.setHeader("vary", "Accept-Encoding")
  } else if (!isHtml) {
    res.setHeader("content-length", stat.size)
  }
  // Long-cache hashed assets (everything in /assets/<name>-<hash>.ext is
  // immutable per Vite's hashing convention). Other static files in the
  // root (sw.js, manifest, fallbacks, etc.) get short cache + revalidation.
  if (!isHtml) {
    if (normalizedUrlPath.startsWith("/assets/") || normalizedUrlPath.startsWith("/fonts/")) {
      res.setHeader("cache-control", "public, max-age=31536000, immutable")
    } else if (normalizedUrlPath === "/sw.js" || normalizedUrlPath === "/registerSW.js") {
      // Service worker MUST NOT be cached — browsers re-check on every nav.
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate, max-age=0")
      res.setHeader("service-worker-allowed", "/")
    } else {
      res.setHeader("cache-control", "no-cache")
    }
  }
  // HEAD requests get headers only — drain stream after body is built.
  if (req.method === "HEAD") {
    res.end()
    return true
  }
  const streams = [createReadStream(realFilePath)]
  if (isHtml) streams.push(createCspNoncePlaceholderTransform(nonce))
  if (compress) streams.push(createGzip())
  streams.push(res)
  pipeline(streams, (err) => {
    if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error("server-prod: read error for static file", realFilePath, err)
    }
  })
  return true
}

function buildWebRequest(req) {
  const forwardedProto = Array.isArray(req.headers["x-forwarded-proto"])
    ? req.headers["x-forwarded-proto"][0]
    : req.headers["x-forwarded-proto"]
  const protocol = forwardedProto === "https" ? "https:" : "http:"
  const headerHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host
  const url = new URL(req.url ?? "/", "http://localhost")
  url.protocol = protocol
  try {
    url.host = headerHost || DEFAULT_REQUEST_HOST
  } catch {
    url.host = DEFAULT_REQUEST_HOST
  }
  const method = req.method ?? "GET"
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const v of value) headers.append(name, v)
    } else if (value !== undefined) {
      headers.set(name, String(value))
    }
  }
  // Methods other than GET / HEAD may carry a body; stream it through.
  let body
  if (method !== "GET" && method !== "HEAD") {
    body = Readable.toWeb(req)
  }
  // `duplex: "half"` is required by undici when the request has a body
  // even via Web ReadableStream — Node 22+ behaviour.
  const init = { method, headers }
  if (body) {
    init.body = body
    init.duplex = "half"
  }
  return new Request(url, init)
}

async function pipeWebResponse(webResponse, res, extraHeaders) {
  res.statusCode = webResponse.status
  res.statusMessage = webResponse.statusText
  for (const [name, value] of webResponse.headers) {
    if (name.toLowerCase() === "set-cookie") continue
    res.setHeader(name, value)
  }
  const setCookies =
    typeof webResponse.headers.getSetCookie === "function" ? webResponse.headers.getSetCookie() : []
  for (const cookie of setCookies) {
    res.appendHeader("set-cookie", cookie)
  }
  // Caller-provided headers (for example Server-Timing for SSR observability).
  // Append AFTER copying upstream
  // headers so we don't accidentally clobber a set-cookie or content-type
  // that the response already carries.
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.appendHeader(name, value)
    }
  }
  if ((webResponse.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
    res.setHeader("referrer-policy", "no-referrer")
  }
  if (!webResponse.body) {
    res.end()
    return
  }
  await pipeResponseBody(webResponse, res)
}

function protectHtmlFromSharedCaching(webResponse) {
  const contentType = webResponse.headers.get("content-type") ?? ""
  if (
    !contentType.toLowerCase().includes("text/html") ||
    webResponse.headers.has("cache-control")
  ) {
    return webResponse
  }

  // SSR shells can vary by cookies (theme, locale, and authentication). A
  // missing cache directive must fail closed: intermediaries must not turn an
  // HTML response into a shared cache entry by default.
  const headers = new Headers(webResponse.headers)
  headers.set("cache-control", "no-store, private, max-age=0")
  return new Response(webResponse.body, {
    status: webResponse.status,
    statusText: webResponse.statusText,
    headers,
  })
}

const server = createServer(async (req, res) => {
  const start = Date.now()
  const logTarget = sanitizeRequestTarget(req.url)
  try {
    // Wave 131 SW7 — static-first request flow:
    //   1. Try to serve from `dist/client/` (assets, sw.js, manifest, etc.).
    //   2. If no static match, delegate to tanstackStart server entry's
    //      `handler.fetch` which handles route SSR + auth + healthz.
    // Static check is GET/HEAD only — POST/PUT/PATCH/DELETE always go to
    // the handler (no static endpoints accept mutations).
    const urlPath = (req.url ?? "/").split("?")[0]
    if ((req.method === "GET" || req.method === "HEAD") && urlPath !== "/") {
      if (serveStatic(req, res, urlPath)) {
        const ms = Date.now() - start
        console.log(`${req.method} ${logTarget} ${res.statusCode} ${ms}ms (static)`)
        return
      }
    }
    const request = buildWebRequest(req)
    // Server-Timing observability for SSR latency and edge diagnostics.
    // `performance.now()` gives sub-ms precision; the duration measured here
    // is the SSR-layer round-trip (router construction + route render +
    // any backend fetches reached during the loader chain).
    //
    // The header lets operators measure the SSR layer independently from the
    // edge proxy and browser timings.
    //
    // Skip for /healthz so the W131 SW2 fast-path response stays clean —
    // probes shouldn't be tagged as SSR-pool traffic.
    const ssrStart = performance.now()
    let response = await handler.fetch(request)
    if (
      response.status === 404 &&
      notFoundDocument &&
      shouldServeNotFoundDocument({
        method: req.method,
        urlPath,
        accept: req.headers.accept,
      })
    ) {
      const nonce = randomBytes(16).toString("base64")
      const notFoundHtml = replaceCspNoncePlaceholder(notFoundDocument, nonce)
      response = applyNodeCspToHtmlResponse(
        createNotFoundResponse(notFoundHtml, { method: req.method }),
        nonce,
        {
          upgradeInsecureRequests: shouldUpgradeInsecureRequests({
            host: req.headers.host,
            forwardedProto: req.headers["x-forwarded-proto"],
          }),
        }
      )
    }
    // The Lighthouse preview is the only runtime allowed to rewrite SSR
    // markup. It measures the route-specific server-rendered shell without
    // executing the full client graph in the emulated mobile trace; normal
    // production responses pass through byte-for-byte and remain streaming.
    response = await prepareLhciSsrResponse(response, {
      enabled: isLhciSsrResponseMode(),
    })
    response = await gzipResponse(response, {
      acceptEncoding: req.headers["accept-encoding"],
      enabled: isLhciSsrResponseMode(),
    })
    response = protectHtmlFromSharedCaching(response)
    const ssrDur = performance.now() - ssrStart
    // `urlPath` is already declared at the top of this try-block (used for
    // the static-first check). Reuse it for the /healthz Server-Timing
    // skip so we don't re-parse the URL.
    const extraHeaders =
      urlPath === "/healthz"
        ? undefined
        : { "Server-Timing": `ssr;dur=${ssrDur.toFixed(2)};desc="ssr-render"` }
    await pipeWebResponse(response, res, extraHeaders)
    const ms = Date.now() - start
    console.log(`${req.method} ${logTarget} ${res.statusCode} ${ms}ms`)
  } catch (err) {
    console.error("server-prod: handler error:", serverErrorType(err))
    if (!res.headersSent) {
      res.statusCode = 500
      res.setHeader("cache-control", "no-store, private, max-age=0")
      res.setHeader("referrer-policy", "no-referrer")
      res.setHeader("x-content-type-options", "nosniff")
      if (req.method === "GET" || req.method === "HEAD") {
        const nonce = randomBytes(16).toString("base64")
        res.setHeader("content-type", "text/html; charset=utf-8")
        for (const [name, value] of Object.entries(
          buildNodeCspHeaders(nonce, {
            upgradeInsecureRequests: shouldUpgradeInsecureRequests({
              host: req.headers.host,
              forwardedProto: req.headers["x-forwarded-proto"],
            }),
          })
        ))
          res.setHeader(name, value)
        res.end(req.method === "HEAD" ? undefined : serverErrorDocument(req.headers.cookie, nonce))
        return
      }
      res.setHeader("content-type", "text/plain; charset=utf-8")
      if (!res.writableEnded) res.end("Internal Server Error")
      return
    }
    if (!res.destroyed) res.destroy(err instanceof Error ? err : undefined)
  }
})

// Independent of the renderer and its assets. Only supported cookie values
// select static trusted text; malformed preferences retain the SSR RU default.
function serverErrorDocument(cookie, nonce) {
  let language = "ru"
  const preference = (cookie ?? "").split(/;\s*/u).find((part) => part.startsWith("ue:language="))
  try {
    if (preference && decodeURIComponent(preference.slice("ue:language=".length)) === "en") {
      language = "en"
    }
  } catch {
    // Keep the default for invalid percent encoding.
  }
  const english = language === "en"
  const title = english ? "Something went wrong" : "Что-то пошло не так"
  const description = english
    ? "We could not load this page. Please try again."
    : "Не удалось загрузить страницу. Попробуйте снова."
  const retry = english ? "Try again" : "Попробовать снова"
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fafaf9;color:#1c1917;font:1rem system-ui,sans-serif}main{max-width:28rem;margin:1rem;padding:2rem;text-align:center;border:1px solid #e7e5e4;border-radius:1rem;background:white}button{min-width:44px;min-height:44px;padding:.75rem 1rem;border:0;border-radius:.5rem;background:#2563eb;color:white;font:inherit;cursor:pointer}button:focus-visible{outline:3px solid #1c1917;outline-offset:3px}</style>
</head><body><main aria-labelledby="error-title"><p>500</p><h1 id="error-title">${title}</h1><p>${description}</p><button type="button" id="retry">${retry}</button></main>
<script nonce="${nonce}">document.getElementById("retry").addEventListener("click",function(){this.disabled=true;location.reload()})</script></body></html>`
}

async function startServer() {
  const warmupStarted = Date.now()
  await warmSsrRuntime(handler, { url: `http://${DEFAULT_REQUEST_HOST}/login` })
  console.log(`server-prod: SSR readiness warmup completed in ${Date.now() - warmupStarted}ms`)
  server.listen(PORT, HOST, () => {
    console.log(`server-prod: listening on http://${HOST}:${PORT} (Node ${process.version})`)
  })
}

void startServer().catch((error) => {
  console.error("server-prod: readiness warmup failed:", error)
  // Fail closed immediately. The SSR bundle may own timers or open handles,
  // so setting exitCode alone can leave an alive container that never binds
  // its health port and never terminates.
  process.exit(1)
})

const shutdown = (signal) => {
  console.log(`server-prod: ${signal} received, draining…`)
  // Stop accepting new connections; existing requests complete naturally.
  server.close(() => {
    console.log("server-prod: shutdown complete")
    process.exit(0)
  })
  // Hard-exit after 30s — matches k8s terminationGracePeriodSeconds.
  setTimeout(() => {
    console.error("server-prod: drain timeout, forcing exit")
    process.exit(1)
  }, 30_000).unref()
}
process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))
