import type { ConnectOverCDPTransport } from "@playwright/test"

/**
 * Since Playwright 1.66 `connectOverCDP` enables focus emulation on every page it attaches to,
 * even with `noDefaults` (microsoft/playwright#44101). Chromium keeps such a tab visible, and
 * only the CDP session that enabled the emulation can release it, so the Story fixture cannot
 * undo it from a session of its own. The attachment's transport therefore turns that one
 * command off before it reaches the browser; every other message passes through unchanged.
 */
export function createStoryCdpTransport(endpoint: string): ConnectOverCDPTransport {
  const socket = new WebSocket(endpoint)
  // Playwright sends its first command at once. Holding it until the socket opens keeps the
  // connection under the caller's connect timeout.
  const pending: string[] = []
  const transport: ConnectOverCDPTransport = {
    send(message) {
      const payload = JSON.stringify(withoutFocusEmulation(message))
      if (socket.readyState === WebSocket.CONNECTING) pending.push(payload)
      else socket.send(payload)
    },
    close() {
      socket.close()
    },
  }
  socket.addEventListener("open", () => {
    for (const payload of pending.splice(0)) socket.send(payload)
  })
  // Like Playwright's own transport, deliver each message in its own task, in arrival order.
  socket.addEventListener("message", (event) => {
    setImmediate(() => transport.onmessage?.(JSON.parse(String(event.data)) as object))
  })
  socket.addEventListener("close", (event) => {
    setImmediate(() => transport.onclose?.(event.reason))
  })
  return transport
}

function withoutFocusEmulation(message: object): object {
  const { method } = message as { method?: unknown }
  return method === "Emulation.setFocusEmulationEnabled"
    ? { ...message, params: { enabled: false } }
    : message
}
