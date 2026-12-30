/// <reference types="vite/client" />

interface Window {
  otel?: {
    recordMetric?: (name: string, value: number, tags?: Record<string, string>) => void
  }
}

// Service Worker Globals
interface ServiceWorkerGlobalScope {
  __SW_TESTING__?: {
    handleMediaRequest: unknown
  }
}
