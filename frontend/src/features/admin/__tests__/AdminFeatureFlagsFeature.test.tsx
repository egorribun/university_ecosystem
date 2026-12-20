import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, within } from "@testing-library/react"
import { http, HttpResponse } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it } from "vitest"

import { AdminFeatureFlagsFeature } from "@/features/admin/AdminFeatureFlagsFeature"
import enAdmin from "@/i18n/locales/en/admin.json"
import enCommon from "@/i18n/locales/en/common.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { server } from "@/tests/mocks/server"
import type { FeatureFlag } from "@/types/Admin"

const activeClients: QueryClient[] = []

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const sampleFlag: FeatureFlag = {
  name: "campus_schedule_v2",
  enabled: true,
  default: false,
  description: "Enable redesigned schedule diagnostics",
  provider: "flagd Provider",
  evaluation_reason: "TARGETING_MATCH",
  management: "gitops",
  config_path: "k8s/flagd/flags.json",
}

function renderFeatureFlags() {
  const queryClient = new QueryClient()
  activeClients.push(queryClient)
  const i18n = createLazyI18n(
    { admin: enAdmin, common: enCommon },
    { ns: ["common"], defaultNS: "common" }
  )
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <AdminFeatureFlagsFeature />
      </I18nextProvider>
    </QueryClientProvider>
  )
}

afterEach(() => {
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
})

describe("AdminFeatureFlagsFeature", () => {
  it("announces an accessible loading status while flags are pending and transitions to the table", async () => {
    const pending = createDeferred<FeatureFlag[]>()
    server.use(
      http.get("*/admin/feature-flags", async () => HttpResponse.json(await pending.promise))
    )

    try {
      renderFeatureFlags()

      expect(screen.getByRole("status", { name: "Loading…" })).toBeInTheDocument()
      expect(screen.queryByRole("table")).not.toBeInTheDocument()
    } finally {
      await act(async () => {
        pending.resolve([sampleFlag])
      })
    }

    expect(await screen.findByRole("table", { name: "Feature flags" })).toBeInTheDocument()
    expect(screen.queryByRole("status", { name: "Loading…" })).not.toBeInTheDocument()
  })

  it("wraps the feature flags table in a labelled horizontal scroll region", async () => {
    server.use(http.get("*/admin/feature-flags", () => HttpResponse.json([sampleFlag])))

    renderFeatureFlags()

    const scrollRegion = await screen.findByRole("region", { name: "Feature flags" })
    const table = within(scrollRegion).getByRole("table", { name: "Feature flags" })
    expect(within(table).getByText("campus_schedule_v2")).toBeInTheDocument()
  })

  it("shows both the error alert and the cached flags table when a background refresh fails", async () => {
    let failNext = false
    server.use(
      http.get("*/admin/feature-flags", () => {
        if (failNext) {
          return HttpResponse.json({ detail: "backend unavailable" }, { status: 500 })
        }
        return HttpResponse.json([sampleFlag])
      })
    )

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    activeClients.push(queryClient)
    const i18n = createLazyI18n(
      { admin: enAdmin, common: enCommon },
      { ns: ["common"], defaultNS: "common" }
    )

    render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <AdminFeatureFlagsFeature />
        </I18nextProvider>
      </QueryClientProvider>
    )

    expect(await screen.findByRole("table", { name: "Feature flags" })).toBeInTheDocument()

    failNext = true
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["admin", "feature-flags"] })
    })

    expect(await screen.findByRole("alert")).toHaveTextContent(enCommon.statuses.error)
    expect(screen.getByRole("table", { name: "Feature flags" })).toBeInTheDocument()
    expect(screen.getByText("campus_schedule_v2")).toBeInTheDocument()
  })
})
