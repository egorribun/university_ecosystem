import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  applyNodeCspToHtmlResponse,
  buildNodeCspHeaders,
  shouldUpgradeInsecureRequests,
} from "./server-csp.mjs"

const SCRIPTS_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND_ROOT = path.resolve(SCRIPTS_DIRECTORY, "..")
const NONCE = "AAAAAAAAAAAAAAAAAAAAAA=="
const UPGRADE = "upgrade-insecure-requests"

test("loopback literal hosts over plain http omit upgrade-insecure-requests", () => {
  const loopbackHosts = [
    "127.0.0.1",
    "127.0.0.1:5173",
    "localhost",
    "localhost:4175",
    "[::1]",
    "[::1]:5173",
    "::1",
  ]
  for (const host of loopbackHosts) {
    assert.equal(shouldUpgradeInsecureRequests({ host }), false, `${host} without a proto header`)
    assert.equal(
      shouldUpgradeInsecureRequests({ host, forwardedProto: "http" }),
      false,
      `${host} marked http`
    )
    assert.equal(
      shouldUpgradeInsecureRequests({ host, forwardedProto: " HTTP " }),
      false,
      `${host} marked http with case and whitespace`
    )
  }
})

test("loopback hosts marked as https keep upgrade-insecure-requests", () => {
  for (const forwardedProto of ["https", "HTTPS", " https ", "https, http", "", ["http"]]) {
    assert.equal(
      shouldUpgradeInsecureRequests({ host: "127.0.0.1:5173", forwardedProto }),
      true,
      `forwarded proto ${JSON.stringify(forwardedProto)} must fail closed`
    )
  }
  assert.equal(shouldUpgradeInsecureRequests({ host: "localhost", forwardedProto: "https" }), true)
  assert.equal(shouldUpgradeInsecureRequests({ host: "[::1]", forwardedProto: "https" }), true)
})

test("real production hosts keep upgrade-insecure-requests on every protocol", () => {
  for (const host of [
    "app.example.com",
    "app.example.com:443",
    "university.example.org:8443",
    "10.0.0.5:8080",
  ]) {
    assert.equal(shouldUpgradeInsecureRequests({ host }), true, `${host} without a proto header`)
    assert.equal(
      shouldUpgradeInsecureRequests({ host, forwardedProto: "http" }),
      true,
      `${host} marked http`
    )
    assert.equal(
      shouldUpgradeInsecureRequests({ host, forwardedProto: "https" }),
      true,
      `${host} marked https`
    )
  }
})

test("host header spoofs that only contain a loopback literal keep the directive", () => {
  const spoofedHosts = [
    "127.0.0.1.evil.com",
    "127.0.0.1.evil.com:5173",
    "localhost.evil.com",
    "localhost.evil.com:5173",
    "evil.com:127.0.0.1",
    "evil.com/127.0.0.1",
    "127.0.0.1@evil.com",
    "user@127.0.0.1",
    "[::1].evil.com",
    "[::1]evil.com",
    "xlocalhost",
    "127.0.0.2",
    "127.0.0.1:5173:5173",
    "127.0.0.1 ",
    " localhost",
  ]
  for (const host of spoofedHosts) {
    assert.equal(shouldUpgradeInsecureRequests({ host }), true, `${JSON.stringify(host)}`)
  }
})

test("missing or non-string hosts keep the directive", () => {
  for (const host of [undefined, null, "", 127, ["127.0.0.1"]]) {
    assert.equal(shouldUpgradeInsecureRequests({ host }), true, String(host))
  }
  assert.equal(shouldUpgradeInsecureRequests(), true)
})

test("IPv6 loopback is only recognised in its exact bracketed or bare form", () => {
  assert.equal(shouldUpgradeInsecureRequests({ host: "[::1]:5173" }), false)
  assert.equal(shouldUpgradeInsecureRequests({ host: "[::2]" }), true)
  assert.equal(shouldUpgradeInsecureRequests({ host: "[0:0:0:0:0:0:0:1]" }), true)
  assert.equal(shouldUpgradeInsecureRequests({ host: "::1:5173" }), true)
  assert.equal(shouldUpgradeInsecureRequests({ host: "[fe80::1]" }), true)
})

test("the default builder keeps upgrade-insecure-requests in the enforcing policy only", () => {
  const headers = buildNodeCspHeaders(NONCE)
  const enforced = headers["content-security-policy"]
  const reportOnly = headers["content-security-policy-report-only"]
  assert.equal(enforced.split("; ").filter((directive) => directive === UPGRADE).length, 1)
  assert.equal(reportOnly.includes(UPGRADE), false)
  assert.equal(
    buildNodeCspHeaders(NONCE, { upgradeInsecureRequests: true })["content-security-policy"],
    enforced
  )
})

test("opting out removes the directive from the enforcing policy and keeps everything else", () => {
  const enforced = buildNodeCspHeaders(NONCE)["content-security-policy"]
  const headers = buildNodeCspHeaders(NONCE, { upgradeInsecureRequests: false })
  assert.equal(headers["content-security-policy"], enforced.replace(`; ${UPGRADE}`, ""))
  assert.equal(headers["content-security-policy"].includes(UPGRADE), false)
  assert.equal(headers["content-security-policy-report-only"].includes(UPGRADE), false)
  assert.throws(() => buildNodeCspHeaders(NONCE, { upgradeInsecureRequests: "false" }), TypeError)
})

test("the HTML response helper threads the upgrade option to the enforcing header", async () => {
  const response = () =>
    new Response("<!doctype html><html></html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    })

  const upgraded = applyNodeCspToHtmlResponse(response(), NONCE)
  assert.ok(upgraded.headers.get("content-security-policy").includes(UPGRADE))

  const loopback = applyNodeCspToHtmlResponse(response(), NONCE, {
    upgradeInsecureRequests: false,
  })
  assert.equal(loopback.headers.get("content-security-policy").includes(UPGRADE), false)
  assert.equal(loopback.headers.get("content-security-policy-report-only").includes(UPGRADE), false)
  assert.ok(loopback.headers.get("content-security-policy").includes(`'nonce-${NONCE}'`))
})

async function reserveLoopbackPort() {
  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", resolve)
  })
  const address = probe.address()
  if (!address || typeof address === "string") {
    await new Promise((resolve) => probe.close(resolve))
    throw new Error("Could not reserve a loopback port for the CSP fixture")
  }
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve()))
  )
  return address.port
}

function waitForListening(child) {
  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    const cleanup = () => {
      child.stdout?.off("data", onStdout)
      child.stderr?.off("data", onStderr)
      child.off("exit", onExit)
      child.off("error", onError)
    }
    const onStdout = (chunk) => {
      stdout += chunk.toString("utf8")
      if (stdout.includes("server-prod: listening on http://")) {
        cleanup()
        child.stdout?.resume()
        child.stderr?.resume()
        resolve()
      }
    }
    const onStderr = (chunk) => {
      stderr += chunk.toString("utf8")
    }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`CSP fixture exited early (${code}, ${signal}): ${stderr}`))
    }
    const onError = (error) => {
      cleanup()
      reject(error)
    }
    child.stdout?.on("data", onStdout)
    child.stderr?.on("data", onStderr)
    child.once("exit", onExit)
    child.once("error", onError)
  })
}

function requestRaw(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        headers: { ...headers, connection: "close" },
      },
      (response) => {
        const chunks = []
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
        response.once("error", reject)
        response.once("end", () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
      }
    )
    req.once("error", reject)
    req.end()
  })
}

test("the SSR caller derives the upgrade option from the request headers", async () => {
  const serverSource = await readFile(path.join(FRONTEND_ROOT, "src", "server.ts"), "utf8")
  assert.match(
    serverSource,
    /applyNodeCspToHtmlResponse\(\s*response,\s*nonce,\s*\{\s*upgradeInsecureRequests:\s*shouldUpgradeInsecureRequests\(\{\s*host:\s*request\.headers\.get\("host"\),\s*forwardedProto:\s*request\.headers\.get\("x-forwarded-proto"\),?\s*\}\),?\s*\}\s*\)/u
  )
})

test(
  "server-prod sets upgrade-insecure-requests on static HTML, 404, and 500 by host and proto",
  { timeout: 10_000 },
  async () => {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "ue-server-prod-csp-upgrade-"))
    const serverDirectory = path.join(fixtureRoot, "dist", "server")
    const clientDirectory = path.join(fixtureRoot, "dist", "client")
    await mkdir(serverDirectory, { recursive: true })
    await mkdir(clientDirectory, { recursive: true })
    await writeFile(path.join(fixtureRoot, "package.json"), '{"type":"module"}\n')
    await writeFile(
      path.join(serverDirectory, "server.js"),
      [
        "export default {",
        "  async fetch(request) {",
        "    const pathname = new URL(request.url).pathname",
        '    if (pathname === "/login") {',
        '      return new Response("warm", {',
        '        headers: { "content-type": "text/html; charset=utf-8" },',
        "      })",
        "    }",
        '    if (pathname === "/boom") {',
        '      throw new Error("boom")',
        "    }",
        '    return new Response("not found", {',
        "      status: 404,",
        '      headers: { "content-type": "text/html; charset=utf-8" },',
        "    })",
        "  },",
        "}",
        "",
      ].join("\n")
    )
    const htmlFixture =
      '<!doctype html><html><body><script nonce="__CSP_NONCE__">void 0</script></body></html>\n'
    await writeFile(path.join(clientDirectory, "offline.html"), htmlFixture)
    await writeFile(path.join(clientDirectory, "not-found.html"), htmlFixture)

    let child
    try {
      const port = await reserveLoopbackPort()
      child = spawn(process.execPath, [path.join(SCRIPTS_DIRECTORY, "server-prod.mjs")], {
        cwd: fixtureRoot,
        env: {
          PATH: process.env.PATH ?? "",
          SYSTEMROOT: process.env.SYSTEMROOT ?? "",
          WINDIR: process.env.WINDIR ?? "",
          TEMP: process.env.TEMP ?? os.tmpdir(),
          TMP: process.env.TMP ?? os.tmpdir(),
          HOST: "127.0.0.1",
          PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      await waitForListening(child)

      const routes = [
        ["static HTML", "/offline.html", 200],
        ["404 document", "/missing-page", 404],
        ["500 document", "/boom", 500],
      ]
      const cases = [
        ["loopback plain HTTP", { host: `127.0.0.1:${port}`, accept: "text/html" }, false],
        ["public host", { host: "app.example.com", accept: "text/html" }, true],
        [
          "loopback forwarded https",
          { host: `127.0.0.1:${port}`, "x-forwarded-proto": "https", accept: "text/html" },
          true,
        ],
      ]

      for (const [caseName, headers, expectedUpgrade] of cases) {
        for (const [routeName, routePath, expectedStatus] of routes) {
          const response = await requestRaw(port, routePath, headers)
          assert.equal(response.status, expectedStatus, `${routeName} under ${caseName}`)
          const enforced = response.headers["content-security-policy"]
          const reportOnly = response.headers["content-security-policy-report-only"]
          assert.equal(
            typeof enforced,
            "string",
            `${routeName} under ${caseName} must send CSP header`
          )
          assert.equal(
            enforced.includes(UPGRADE),
            expectedUpgrade,
            `${routeName} under ${caseName}`
          )
          assert.equal(
            reportOnly?.includes(UPGRADE),
            false,
            `${routeName} report-only under ${caseName} must omit ${UPGRADE}`
          )
        }
      }
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGTERM")
        await exited
      }
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
)
