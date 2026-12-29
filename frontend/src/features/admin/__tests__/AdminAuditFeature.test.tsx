import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enAdmin from "@/i18n/locales/en/admin.json"
import enCommon from "@/i18n/locales/en/common.json"
import ruAdmin from "@/i18n/locales/ru/admin.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { server } from "@/tests/mocks/server"
import type { AuditLog } from "@/types/Admin"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { AdminAuditFeature } from "@/features/admin/AdminAuditFeature"
import { deferred } from "@/tests/helpers/testHarness"

const activeClients: QueryClient[] = []

const auditResources = {
  en: { admin: enAdmin, common: enCommon },
  ru: { admin: ruAdmin, common: ruCommon },
}

function makeAuditLog(overrides: Partial<AuditLog> = {}): AuditLog {
  return {
    id: "audit-1",
    actor_user_id: "actor-10",
    actor_name: "Alice Admin",
    subject_user_id: "subject-20",
    subject_name: "Bob Student",
    resource_type: "user",
    resource_id: "res-100",
    action: "user.login",
    context: { request_id: "req-100" },
    ip_address: "198.51.100.1",
    user_agent: "CampusAuditClient/1.0",
    created_at: "2026-12-01T23:46:00.000Z",
    is_valid: true,
    signature_scheme: "canonical_v2",
    authenticated_fields: ["id", "actor_user_id", "action", "created_at"],
    unauthenticated_fields: ["actor_name", "subject_name"],
    ...overrides,
  }
}

function renderAuditFeature(
  options: {
    i18n?: ReturnType<typeof createLazyI18n>
    timeZone?: string
    queryClient?: QueryClient
  } = {}
) {
  const queryClient = options.queryClient ?? new QueryClient()
  activeClients.push(queryClient)
  const i18n =
    options.i18n ??
    createLazyI18n(auditResources, { language: "en", ns: ["common"], defaultNS: "common" })
  const timeZone = options.timeZone ?? "UTC"
  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone={timeZone}>
          <AdminAuditFeature />
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
  return { ...view, i18n, queryClient, user: userEvent.setup() }
}

afterEach(() => {
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.restoreAllMocks()
})

describe("AdminAuditFeature", () => {
  it("announces loading status, requests unfiltered initial page, and renders table structure with empty state", async () => {
    const pending = deferred<{ items: AuditLog[]; total: number }>()
    const requestedParams: Array<Record<string, string>> = []
    server.use(
      http.get("*/admin/audit", async ({ request }) => {
        const url = new URL(request.url)
        requestedParams.push(Object.fromEntries(url.searchParams.entries()))
        return HttpResponse.json(await pending.promise)
      })
    )

    try {
      renderAuditFeature()

      expect(
        screen.getByRole("heading", { level: 1, name: "Secure Audit Logs" })
      ).toBeInTheDocument()
      expect(
        screen.getByText("Audit activity with explicit signature and field trust information.")
      ).toBeInTheDocument()
      expect(screen.getByRole("status", { name: "Loading…" })).toBeInTheDocument()
      expect(screen.getByRole("combobox", { name: "Resource Type" })).toHaveTextContent("All")
      expect(screen.getByRole("combobox", { name: "Action" })).toHaveTextContent("All")
    } finally {
      await act(async () => {
        pending.resolve({ items: [], total: 0 })
      })
    }

    const scrollRegion = await screen.findByRole("region", { name: "Audit log" })
    const table = within(scrollRegion).getByRole("table", { name: "Audit log" })
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
    ).toEqual(["Expand", "Time", "Actor", "Action", "Target", "Integrity"])
    expect(within(table).getByText("No audit logs found.")).toBeInTheDocument()
    expect(requestedParams).toEqual([{ limit: "50", offset: "0" }])
  })

  it("renders action labels, integrity tooltips, and toggles row expansion state", async () => {
    const logs: AuditLog[] = [
      makeAuditLog({
        id: "row-delete",
        action: "user.delete",
        signature_scheme: "canonical_v2",
        is_valid: true,
      }),
      makeAuditLog({
        id: "row-create",
        action: "user.create",
        signature_scheme: "legacy_json_array_v1",
        is_valid: true,
      }),
      makeAuditLog({
        id: "row-add",
        action: "user.add",
        signature_scheme: "legacy_pipe_v1",
        is_valid: true,
      }),
      makeAuditLog({
        id: "row-update",
        action: "user.update",
        signature_scheme: "invalid",
        is_valid: false,
      }),
      makeAuditLog({
        id: "row-modify",
        action: "user.modify",
        signature_scheme: "unsigned",
        is_valid: false,
      }),
      makeAuditLog({
        id: "row-login",
        action: "user.login",
        signature_scheme: "future_scheme",
        is_valid: true,
      }),
    ]
    server.use(
      http.get("*/admin/audit", () => HttpResponse.json({ items: logs, total: logs.length }))
    )

    const { user } = renderAuditFeature()
    await screen.findByText("user delete")

    expect(screen.getByText("user create")).toBeInTheDocument()
    expect(screen.getByText("user add")).toBeInTheDocument()
    expect(screen.getByText("user update")).toBeInTheDocument()
    expect(screen.getByText("user modify")).toBeInTheDocument()
    expect(screen.getByText("user login")).toBeInTheDocument()

    expect(
      screen.getByTitle("Canonical v2 signature is valid for the authenticated fields.")
    ).toBeInTheDocument()
    expect(
      screen.getByTitle("Legacy JSON-array signature is valid, with legacy field coverage.")
    ).toBeInTheDocument()
    expect(
      screen.getByTitle("Legacy pipe signature is valid, with legacy field coverage.")
    ).toBeInTheDocument()
    expect(
      screen.getByTitle("Invalid signature. Integrity could not be established.")
    ).toBeInTheDocument()
    expect(screen.getByTitle("This audit record is unsigned.")).toBeInTheDocument()
    expect(
      screen.getByTitle(
        "Signature scheme or trust metadata is unavailable. Integrity is not established."
      )
    ).toBeInTheDocument()

    const validRow = screen.getByText("user delete").closest("tr")
    expect(validRow).not.toBeNull()

    await user.click(within(validRow!).getByRole("button", { name: "Expand audit entry" }))
    expect(within(validRow!).getByRole("button", { name: "Collapse audit entry" })).toHaveAttribute(
      "aria-expanded",
      "true"
    )

    await user.click(within(validRow!).getByRole("button", { name: "Collapse audit entry" }))
    expect(within(validRow!).getByRole("button", { name: "Expand audit entry" })).toHaveAttribute(
      "aria-expanded",
      "false"
    )
  })

  it("renders signature evidence, field details, fallbacks, conditional context, and rejects non-string trust fields", async () => {
    const payload = {
      items: [
        makeAuditLog({
          id: "detail-populated",
          actor_name: "Populated Actor",
          resource_id: "res-42",
          subject_name: "Jane Doe",
          subject_user_id: "subject-99",
          ip_address: "198.51.100.7",
          user_agent: "CampusAuditClient/2.0",
          context: { request_id: "req-42" },
          signature_scheme: "canonical_v2",
          is_valid: true,
        }),
        makeAuditLog({
          id: "detail-fallbacks",
          actor_name: "Fallback Actor",
          resource_id: null,
          subject_name: null,
          subject_user_id: null,
          ip_address: null,
          user_agent: null,
          context: {},
          signature_scheme: "legacy_json_array_v1",
          is_valid: true,
        }),
        makeAuditLog({
          id: "detail-pipe",
          actor_name: "Pipe Actor",
          context: null,
          signature_scheme: "legacy_pipe_v1",
          is_valid: true,
        }),
        {
          ...makeAuditLog({
            id: "detail-malformed",
            actor_name: "Malformed Actor",
            signature_scheme: "canonical_v2",
            is_valid: true,
          }),
          authenticated_fields: ["id", 42],
          unauthenticated_fields: ["actor_name"],
        },
      ],
      total: 4,
    }
    server.use(http.get("*/admin/audit", () => HttpResponse.json(payload)))

    const { user } = renderAuditFeature()
    await screen.findByText("Populated Actor")

    const openRowByActor = async (actorName: string) => {
      const row = screen.getByText(actorName).closest("tr")
      expect(row).not.toBeNull()
      await user.click(within(row!).getByRole("button", { name: "Expand audit entry" }))
      return row!
    }

    const collapseRow = async (row: HTMLTableRowElement) => {
      await user.click(within(row).getByRole("button", { name: "Collapse audit entry" }))
    }

    const populatedRow = await openRowByActor("Populated Actor")
    const evidenceRegion = screen.getByRole("region", { name: "Signature evidence" })
    expect(
      within(evidenceRegion).getByRole("heading", { level: 3, name: "Signature evidence" })
    ).toBeInTheDocument()
    expect(
      screen.queryByText("This legacy format does not authenticate the audit row ID.")
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(
        "This legacy format does not authenticate context or User-Agent; those values are omitted when unavailable."
      )
    ).not.toBeInTheDocument()

    expect(screen.getByText("Resource ID").nextElementSibling).toHaveTextContent("res-42")
    const populatedSubject = screen.getByText("Subject").nextElementSibling
    expect(populatedSubject).toHaveTextContent("Jane Doe(subject-99)")
    expect(populatedSubject?.querySelector("span")).toHaveTextContent("(subject-99)")
    expect(screen.getByText("IP Address").nextElementSibling).toHaveTextContent("198.51.100.7")
    expect(screen.getByText("User Agent").nextElementSibling).toHaveTextContent(
      "CampusAuditClient/2.0"
    )
    expect(screen.getByText("Execution Context")).toBeInTheDocument()
    expect(screen.getByText(/"request_id": "req-42"/)).toBeInTheDocument()
    await collapseRow(populatedRow)

    const fallbackRow = await openRowByActor("Fallback Actor")
    expect(
      screen.getByText("This legacy format does not authenticate the audit row ID.")
    ).toBeInTheDocument()
    expect(
      screen.queryByText(
        "This legacy format does not authenticate context or User-Agent; those values are omitted when unavailable."
      )
    ).not.toBeInTheDocument()
    expect(screen.getByText("Resource ID").nextElementSibling).toHaveTextContent("N/A")
    const fallbackSubject = screen.getByText("Subject").nextElementSibling
    expect(fallbackSubject).toHaveTextContent("N/A(N/A)")
    expect(fallbackSubject?.querySelector("span")).toHaveTextContent("(N/A)")
    expect(screen.getByText("IP Address").nextElementSibling).toHaveTextContent("Unknown")
    expect(screen.getByText("User Agent").nextElementSibling).toHaveTextContent("N/A")
    expect(screen.queryByText("Execution Context")).not.toBeInTheDocument()
    await collapseRow(fallbackRow)

    const pipeRow = await openRowByActor("Pipe Actor")
    expect(
      screen.queryByText("This legacy format does not authenticate the audit row ID.")
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(
        "This legacy format does not authenticate context or User-Agent; those values are omitted when unavailable."
      )
    ).toBeInTheDocument()
    expect(screen.queryByText("Execution Context")).not.toBeInTheDocument()
    await collapseRow(pipeRow)

    const malformedRow = await openRowByActor("Malformed Actor")
    expect(
      within(malformedRow).getByTitle(
        "Signature scheme or trust metadata is unavailable. Integrity is not established."
      )
    ).toBeInTheDocument()
    expect(screen.getByText("Authenticated fields").nextElementSibling).toHaveTextContent(
      "Trust metadata unavailable"
    )
    expect(screen.getByText("Unauthenticated fields").nextElementSibling).toHaveTextContent(
      "actor_name"
    )
  })

  it("clears the action filter back to unfiltered and recomputes filter options when the language changes", async () => {
    const requestedParams: Array<Record<string, string>> = []
    server.use(
      http.get("*/admin/audit", ({ request }) => {
        const url = new URL(request.url)
        const params = Object.fromEntries(url.searchParams.entries())
        requestedParams.push(params)
        const action = params["action"]
        const actorName =
          action === undefined
            ? "Unfiltered Actor"
            : action === "export"
              ? "Filtered Actor"
              : `Unexpected ${action}`
        return HttpResponse.json({
          items: [makeAuditLog({ id: `log-${action ?? "all"}`, actor_name: actorName })],
          total: 1,
        })
      })
    )

    const { user, i18n } = renderAuditFeature()
    await screen.findByText("Unfiltered Actor")
    expect(screen.getByRole("combobox", { name: "Action" })).toHaveTextContent("All")

    await user.click(screen.getByRole("combobox", { name: "Action" }))
    await user.click(screen.getByRole("option", { name: "export" }))
    await screen.findByText("Filtered Actor")
    expect(requestedParams).toEqual([
      { limit: "50", offset: "0" },
      { limit: "50", offset: "0", action: "export" },
    ])

    await user.click(screen.getByRole("combobox", { name: "Action" }))
    await user.click(screen.getByRole("option", { name: "All" }))
    expect(await screen.findByText("Unfiltered Actor")).toBeInTheDocument()
    expect(screen.getByRole("combobox", { name: "Action" })).toHaveTextContent("All")
    expect(requestedParams).toHaveLength(2)

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    expect(screen.getByRole("combobox", { name: "Тип ресурса" })).toHaveTextContent("Все")
    expect(screen.getByRole("combobox", { name: "Действие" })).toHaveTextContent("Все")
  })

  it("formats audit timestamps using the Russian locale for regional ru-RU language tags", async () => {
    server.use(
      http.get("*/admin/audit", () =>
        HttpResponse.json({
          items: [makeAuditLog({ created_at: "2026-12-01T23:46:00.000Z" })],
          total: 1,
        })
      )
    )

    const i18n = createLazyI18n(auditResources, {
      language: "ru-RU",
      ns: ["common"],
      defaultNS: "common",
    })
    expect(i18n.language).toBe("ru-RU")
    renderAuditFeature({ i18n, timeZone: "UTC" })

    expect(await screen.findByText("1 дек.")).toBeInTheDocument()
    expect(screen.getByText("23:46:00")).toBeInTheDocument()
    expect(screen.queryByText("Dec 1")).not.toBeInTheDocument()
  })

  it("falls back to English date formatting when the i18n instance has no active language", async () => {
    server.use(
      http.get("*/admin/audit", () =>
        HttpResponse.json({
          items: [makeAuditLog({ created_at: "2026-12-01T23:46:00.000Z" })],
          total: 1,
        })
      )
    )

    const i18n = createLazyI18n(auditResources, { language: null })
    expect(i18n.language).toBeUndefined()
    renderAuditFeature({ i18n, timeZone: "UTC" })

    expect(await screen.findByText("Dec 1")).toBeInTheDocument()
    expect(screen.getByText("23:46:00")).toBeInTheDocument()
  })

  it("disables Next at the exact page-size boundary and steps cleanly from page 3 back to page 2", async () => {
    server.use(
      http.get("*/admin/audit", () => HttpResponse.json({ items: [makeAuditLog()], total: 50 }))
    )

    const { unmount } = renderAuditFeature()
    await screen.findByText("Alice Admin")
    expect(screen.getByText("Total: 50 logs")).toBeInTheDocument()
    expect(screen.getByText("Page 1")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled()
    unmount()

    const requestedOffsets: string[] = []
    server.use(
      http.get("*/admin/audit", ({ request }) => {
        const offset = new URL(request.url).searchParams.get("offset") ?? ""
        requestedOffsets.push(offset)
        return HttpResponse.json({
          items: [makeAuditLog({ id: `page-offset-${offset}`, actor_name: `Actor ${offset}` })],
          total: 120,
        })
      })
    )

    const { user } = renderAuditFeature()
    await screen.findByText("Actor 0")
    expect(screen.getByText("Page 1")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "Next" }))
    await screen.findByText("Actor 50")
    expect(screen.getByText("Page 2")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "Next" }))
    await screen.findByText("Actor 100")
    expect(screen.getByText("Page 3")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "Previous" }))
    await screen.findByText("Actor 50")
    expect(screen.getByText("Page 2")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled()
    expect(requestedOffsets).toEqual(["0", "50", "100"])
  })

  it("enforces fail-closed signature verification for canonical_v2, legacy_json_array_v1, unsigned missing is_valid, and renders actor_user_id", async () => {
    server.use(
      http.get("*/admin/audit", () =>
        HttpResponse.json({
          items: [
            makeAuditLog({
              id: "log-canon-invalid",
              actor_name: "Canon Invalid",
              actor_user_id: "actor-uuid-42",
              signature_scheme: "canonical_v2",
              is_valid: false,
              authenticated_fields: ["action"],
              unauthenticated_fields: [],
            }),
            makeAuditLog({
              id: "log-canon-missing-unauth",
              actor_name: "Canon Missing Unauth",
              actor_user_id: "actor-uuid-43",
              signature_scheme: "canonical_v2",
              is_valid: true,
              authenticated_fields: ["action"],
              unauthenticated_fields: undefined,
            }),
            makeAuditLog({
              id: "log-legacy-missing-auth",
              actor_name: "Legacy Missing Auth",
              actor_user_id: "actor-uuid-44",
              signature_scheme: "legacy_json_array_v1",
              is_valid: true,
              authenticated_fields: undefined,
              unauthenticated_fields: [],
            }),
            makeAuditLog({
              id: "log-unsigned-undef",
              actor_name: "Unsigned Undef",
              actor_user_id: "actor-uuid-45",
              signature_scheme: "unsigned",
              is_valid: undefined,
            }),
          ],
          total: 4,
        })
      )
    )

    renderAuditFeature()

    const canonInvalidRow = (await screen.findByText("Canon Invalid")).closest("tr")!
    expect(within(canonInvalidRow).getByText("actor-uuid-42")).toBeInTheDocument()
    expect(
      within(canonInvalidRow).getByText(enAdmin.audit.details.integrityInvalid)
    ).toBeInTheDocument()

    const canonMissingRow = screen.getByText("Canon Missing Unauth").closest("tr")!
    expect(
      within(canonMissingRow).getByText(enAdmin.audit.details.integrityUnknown)
    ).toBeInTheDocument()
    expect(
      within(canonMissingRow).queryByText(enAdmin.audit.details.integrityCanonicalVerified)
    ).not.toBeInTheDocument()

    const legacyMissingRow = screen.getByText("Legacy Missing Auth").closest("tr")!
    expect(
      within(legacyMissingRow).getByText(enAdmin.audit.details.integrityUnknown)
    ).toBeInTheDocument()
    expect(
      within(legacyMissingRow).queryByText(enAdmin.audit.details.integrityLegacyArrayVerified)
    ).not.toBeInTheDocument()

    const unsignedUndefRow = screen.getByText("Unsigned Undef").closest("tr")!
    expect(
      within(unsignedUndefRow).getByText(enAdmin.audit.details.integrityInvalid)
    ).toBeInTheDocument()
    expect(
      within(unsignedUndefRow).queryByText(enAdmin.audit.details.integrityUnsigned)
    ).not.toBeInTheDocument()
  })

  it("keeps Retry and Previous controls visible when a subsequent page fails with 500", async () => {
    let failOffset50 = true
    let offset50Requests = 0
    server.use(
      http.get("*/admin/audit", ({ request }) => {
        const offset = new URL(request.url).searchParams.get("offset") ?? ""
        if (offset === "50") {
          offset50Requests += 1
          if (failOffset50) {
            return HttpResponse.json({ detail: "Server error" }, { status: 500 })
          }
        }
        const offsetNumber = Number(offset)
        return HttpResponse.json({
          items: Array.from({ length: 50 }, (_, index) =>
            makeAuditLog({
              id: `log-${offset}-${index}`,
              actor_name: `Actor ${offsetNumber + index}`,
            })
          ),
          total: 120,
        })
      })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { user } = renderAuditFeature({ queryClient })
    await screen.findByText("Actor 0")
    expect(screen.getByText("Page 1")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Expand audit entry" })).toHaveLength(50)

    await user.click(screen.getByRole("button", { name: "Next" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(enCommon.statuses.error)
    expect(screen.queryByText(/Total:\s*0/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.statuses.tryAgain })).toBeVisible()
    const previousButton = screen.getByRole("button", { name: enAdmin.audit.pagination.previous })
    expect(previousButton).toBeVisible()
    expect(previousButton).toBeEnabled()
    expect(offset50Requests).toBe(1)

    await user.click(previousButton)
    expect(await screen.findByText("Actor 0")).toBeInTheDocument()
    expect(screen.getByText("Page 1")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Next" }))
    await waitFor(() => expect(offset50Requests).toBe(2))
    expect(await screen.findByRole("alert")).toHaveTextContent(enCommon.statuses.error)

    failOffset50 = false
    await user.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))
    expect(await screen.findByText("Actor 50")).toBeInTheDocument()
    expect(screen.getByText("Page 2")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(offset50Requests).toBe(3)
  })

  it("disables Next at the maximum offset so requests never exceed offset 100000", async () => {
    const requestedOffsets: string[] = []
    server.use(
      http.get("*/admin/audit", ({ request }) => {
        const offset = new URL(request.url).searchParams.get("offset") ?? ""
        requestedOffsets.push(offset)
        return HttpResponse.json({
          items: [makeAuditLog({ id: `max-offset-${offset}`, actor_name: `Actor ${offset}` })],
          total: 100_100,
        })
      })
    )

    renderAuditFeature()
    await screen.findByText("Actor 0")

    const initialNextButton = screen.getByRole("button", { name: "Next" })
    act(() => {
      for (let i = 0; i < 2000; i += 1) {
        initialNextButton.click()
      }
    })

    await screen.findByText("Actor 100000")
    expect(screen.getByText("Page 2001")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled()
    expect(requestedOffsets).toEqual(["0", "100000"])
    expect(requestedOffsets).not.toContain("100050")
  })

  it("clamps synchronous double clicks on Next to the maximum offset", async () => {
    const requestedOffsets: string[] = []
    server.use(
      http.get("*/admin/audit", ({ request }) => {
        const offset = new URL(request.url).searchParams.get("offset") ?? ""
        requestedOffsets.push(offset)
        return HttpResponse.json({
          items: [makeAuditLog({ id: `clamp-offset-${offset}`, actor_name: `Actor ${offset}` })],
          total: 100_100,
        })
      })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderAuditFeature({ queryClient })
    await screen.findByText("Actor 0")

    const initialNextButton = screen.getByRole("button", { name: "Next" })
    act(() => {
      for (let i = 0; i < 1999; i += 1) {
        initialNextButton.click()
      }
    })

    await screen.findByText("Actor 99950")
    const nextButton = screen.getByRole("button", { name: "Next" })
    expect(nextButton).toBeEnabled()

    act(() => {
      nextButton.click()
      nextButton.click()
    })

    await screen.findByText("Actor 100000")
    expect(screen.getByText("Page 2001")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled()
    expect(requestedOffsets).toEqual(["0", "99950", "100000"])
    expect(requestedOffsets).not.toContain("100050")
  })
})
