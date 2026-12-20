import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { vi } from "vitest"

export interface CachedPagesEntry<T> {
  key: readonly unknown[]
  pages: Array<{ items: T[] }>
}

export function createClientWithPages<T>(entries: ReadonlyArray<CachedPagesEntry<T>>) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
  for (const entry of entries) {
    client.setQueryData(entry.key, {
      pages: entry.pages,
      pageParams: entry.pages.map(() => null),
    })
  }
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

export function readRelatedWithPages<T, R>(
  entries: ReadonlyArray<CachedPagesEntry<T>>,
  useRelated: () => R
): R {
  const { client, wrapper } = createClientWithPages(entries)
  const { result, unmount } = renderHook(useRelated, { wrapper })
  try {
    return result.current
  } finally {
    unmount()
    client.clear()
  }
}

export function renderRelatedSsrIds<T extends { id: string }>(
  entries: ReadonlyArray<CachedPagesEntry<T>>,
  useRelated: () => ReadonlyArray<T>
): string {
  const { client } = createClientWithPages(entries)

  function Probe() {
    const related = useRelated()
    return <span>{related.map((item) => item.id).join(",")}</span>
  }

  vi.stubGlobal("window", undefined)
  vi.stubGlobal("localStorage", undefined)
  try {
    return renderToString(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
  } finally {
    vi.unstubAllGlobals()
    client.clear()
  }
}
