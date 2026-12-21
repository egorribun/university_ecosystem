import { spawn } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { delimiter, join } from "node:path"
import { Readable } from "node:stream"
import type { FullConfig } from "@playwright/test"

/**
 * Project names given to `--project` / `-p`, which the runner applies without
 * passing them on to `FullConfig`. Empty when every project runs.
 */
export function requestedProjects(argv: readonly string[]): string[] {
  const names: string[] = []
  let listing = false
  for (const argument of argv) {
    if (argument === "--project" || argument === "-p") {
      listing = true
    } else if (argument.startsWith("--project=")) {
      names.push(argument.slice("--project=".length))
      listing = false
    } else if (listing && !argument.startsWith("-")) {
      names.push(argument)
    } else {
      listing = false
    }
  }
  return names
}

/** A name selects Firefox when it is `firefox` or a wildcard that could match it. */
export function runsFirefox(config: FullConfig, argv: readonly string[]): boolean {
  if (!config.projects.some((project) => project.name === "firefox")) return false
  const requested = requestedProjects(argv)
  return (
    requested.length === 0 ||
    requested.some((name) => name.includes("*") || name.toLowerCase() === "firefox")
  )
}

/** The first executable file called `name` in `searchPath`, like `command -v`. */
export function findExecutable(
  name: string,
  searchPath: string = process.env.PATH ?? ""
): string | undefined {
  for (const directory of searchPath.split(delimiter)) {
    if (!directory) continue
    const candidate = join(directory, name)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Give Firefox an X display on a Linux host that has none.
 *
 * Headless Firefox opens its OpenGL context through the display. On a Linux
 * machine without a GPU or a display (a CI runner, a container) it finds no
 * driver, WebGL is unavailable, and MapLibre never creates its canvas. The
 * Mesa llvmpipe renderer that ships with the system libraries draws WebGL in
 * software as soon as a display exists, so the Firefox project runs under a
 * private Xvfb server and the browser itself stays headless.
 *
 * The display is only started for a Firefox run on Linux without `DISPLAY`;
 * every other browser and platform is untouched. Playwright starts the
 * workers after this setup, so they inherit `DISPLAY`.
 */
export default async function startVirtualDisplay(
  config: FullConfig
): Promise<(() => Promise<void>) | undefined> {
  if (process.platform !== "linux" || process.env.DISPLAY) return undefined
  if (!runsFirefox(config, process.argv.slice(2))) return undefined
  if (!findExecutable("Xvfb")) {
    throw new Error(
      "Firefox needs an X display for WebGL and this host has none: install xvfb so that Xvfb is on PATH"
    )
  }

  // `-displayfd` lets the server pick a free display number and report it.
  const server = spawn(
    "Xvfb",
    ["-displayfd", "3", "-screen", "0", "1280x1024x24", "-nolisten", "tcp"],
    { stdio: ["ignore", "ignore", "pipe", "pipe"] }
  )
  const reply = server.stdio[3]
  if (!(reply instanceof Readable)) throw new Error("Xvfb was started without its display channel")
  // `close` follows `exit` once the server's output is fully read, so a
  // failure message holds everything it said.
  const closed = new Promise<void>((resolve) => server.once("close", () => resolve()))
  // The server is chatty about its keyboard map; keep its last words for a failure.
  let diagnostics = ""
  server.stderr?.setEncoding("utf8")
  server.stderr?.on("data", (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-2000)
  })

  const display = await new Promise<string>((resolve, reject) => {
    let received = ""
    reply.setEncoding("utf8")
    reply.on("data", (chunk: string) => {
      received += chunk
      const line = received.match(/^(\d+)\n/u)
      if (line) resolve(`:${line[1]}`)
    })
    server.once("error", (error) =>
      reject(new Error(`Xvfb could not be started: ${error.message}`))
    )
    server.once("close", (code, signal) =>
      reject(
        new Error(`Xvfb exited before it reported a display (${code ?? signal}): ${diagnostics}`)
      )
    )
  })
  process.env.DISPLAY = display

  return async () => {
    delete process.env.DISPLAY
    server.kill("SIGTERM")
    await closed
  }
}
