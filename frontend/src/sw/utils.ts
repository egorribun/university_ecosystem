/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope

export function isOnline(): boolean {
  if (typeof self.navigator === "undefined") return true
  return self.navigator.onLine !== false
}

export async function broadcastMessage(message: unknown): Promise<void> {
  const clients = await self.clients.matchAll({ type: "window" })
  for (const client of clients) {
    client.postMessage(message)
  }
}
