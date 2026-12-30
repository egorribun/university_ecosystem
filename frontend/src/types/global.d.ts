/// <reference types="vite/client" />

interface Window {
  otel?: {
    recordMetric?: (name: string, value: number, tags?: Record<string, string>) => void
  }
}
