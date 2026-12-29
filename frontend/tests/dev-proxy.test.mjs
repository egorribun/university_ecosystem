// @vitest-environment node
// The backend serves no chat socket: the dev server has to send it to ws-hub.
import { afterEach, expect, test, vi } from "vitest"

import viteConfig from "../vite.config.mts"

afterEach(() => vi.unstubAllEnvs())

test.each([
  ["http://127.0.0.1:8000", "http://127.0.0.1:8083"],
  ["http://localhost:8000/", "http://127.0.0.1:8083"],
  ["https://edge.example.test", "https://edge.example.test"],
])("with the backend at %s the chat socket goes to %s", async (backend, socket) => {
  vi.stubEnv("VITE_BACKEND_ORIGIN", backend)

  const { server } = await viteConfig({ command: "serve", mode: "test" })

  // Vite takes the first entry that matches, so the socket has to come first.
  const socketPaths = Object.keys(server.proxy).filter((path) => path.startsWith("/ws"))
  expect(socketPaths).toEqual(["/ws/chat", "/ws"])
  expect(server.proxy["/ws/chat"]).toMatchObject({ target: socket, ws: true })
  expect(server.proxy["/ws"].target).toBe(backend.replace(/\/$/, ""))
})
