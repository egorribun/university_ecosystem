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
  // Deferred, so Playwright has registered the command it is sending before it learns that the
  // connection is gone. A socket that failed before `onclose` was assigned is reported when the
  // next command is sent.
  const reportClosed = () => {
    setImmediate(() =>
      transport.onclose?.("The Story CDP socket to the managed Chromium is closed")
    )
  }
  const transport: ConnectOverCDPTransport = {
    send(message) {
      const payload = JSON.stringify(withoutFocusEmulation(message))
      if (socket.readyState === WebSocket.OPEN) socket.send(payload)
      else if (socket.readyState === WebSocket.CONNECTING) pending.push(payload)
      else reportClosed()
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
  socket.addEventListener("close", reportClosed)
  return transport
}

function withoutFocusEmulation(message: object): object {
  const { method } = message as { method?: unknown }
  return method === "Emulation.setFocusEmulationEnabled"
    ? { ...message, params: { enabled: false } }
    : message
}
