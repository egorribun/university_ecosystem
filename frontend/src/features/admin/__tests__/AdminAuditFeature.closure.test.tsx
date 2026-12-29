import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { AuditLog } from "@/types/Admin"
import { AUDIT_ACTIONS, AUDIT_RESOURCE_TYPES } from "../auditFilterOptions"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const motion = vi.hoisted(() => ({ reduced: false }))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => motion.reduced,
}))

const i18nState = vi.hoisted(() => ({ language: "en" }))
const formatCampusDateSpy = vi.hoisted(() =>
  vi.fn((value: string, preset: string, locale: string) => `${value}|${preset}|${locale}`)
)
vi.mock("@/utils/campusTimezone", () => ({
  formatCampusDate: formatCampusDateSpy,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: { count?: number; current?: number }) =>
      values ? `${key}:${values.count ?? values.current ?? ""}` : key,
    i18n: {
      get language() {
        return i18nState.language
      },
      changeLanguage: () => Promise.resolve(),
    },
  }),
}))

vi.mock("@/utils/date", () => ({
  formatDate: (value: string) => value,
  presets: { auditDate: "date", auditTime: "time" },
}))

vi.mock("@/components/settings", () => ({
  SectionCard: ({ children, ...props }: HTMLAttributes<HTMLElement> & { children?: ReactNode }) => (
    <section {...props}>{children}</section>
  ),
  Button: ({
    children,
    disabled,
    onClick,
    id,
    "aria-label": ariaLabel,
    "aria-expanded": ariaExpanded,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { children?: ReactNode }) => (
    <button
      type="button"
      id={id}
      disabled={disabled}
      onClick={onClick}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      {...props}
    >
      {children}
    </button>
  ),
}))

const auditQuery = vi.hoisted(() => ({
  result: {
    data: undefined as { items: AuditLog[]; total: number } | undefined,
    isPending: false,
  },
  calls: [] as Array<{
    filters: { resource_type: string; action: string }
    pagination: { page: number; rowsPerPage: number }
  }>,
}))

vi.mock("@/api/hooks/adminAudit", () => ({
  useAdminAuditLogsQuery: vi.fn(
    (
      filters: { resource_type: string; action: string },
      pagination: { page: number; rowsPerPage: number }
    ) => {
      auditQuery.calls.push({ filters, pagination })
      return auditQuery.result
    }
  ),
}))

import { AdminAuditFeature } from "@/features/admin/AdminAuditFeature"

const makeLog = (overrides: Partial<AuditLog> = {}): AuditLog => ({
  id: "1",
  actor_user_id: "10",
  actor_name: "Audit actor",
  subject_user_id: "20",
  subject_name: "Audit subject",
  resource_type: "user",
  resource_id: "resource-1",
  action: "user.login",
  context: { request_id: "req-1" },
  ip_address: "127.0.0.1",
  user_agent: "Test browser",
  created_at: "2026-07-31T12:00:00Z",
  is_valid: true,
  signature_scheme: "canonical_v2",
  authenticated_fields: [
    "id",
    "actor_user_id",
    "subject_user_id",
    "resource_type",
    "resource_id",
    "action",
    "context",
    "ip_address",
    "user_agent",
    "created_at",
  ],
  unauthenticated_fields: ["actor_name", "subject_name"],
  ...overrides,
})

const renderFeature = () => render(<AdminAuditFeature />)

beforeEach(() => {
  motion.reduced = false
  i18nState.language = "en"
  formatCampusDateSpy.mockClear()
  auditQuery.result = {
    data: undefined,
    isPending: false,
  }
  auditQuery.calls = []
})

describe("AdminAuditFeature closure", () => {
  it("renders the initial loading state when no page data exists", () => {
    auditQuery.result = { data: undefined, isPending: true }

    renderFeature()

    expect(screen.getByText("audit.title")).toBeInTheDocument()
    expect(screen.queryByRole("table")).not.toBeInTheDocument()
    expect(document.querySelector(".animate-spin")).toBeInTheDocument()
  })

  it("covers action colors, integrity states, fallbacks, context and both motion modes", async () => {
    const logs = [
      makeLog({ id: "1", action: "user.delete" }),
      makeLog({
        id: "2",
        action: "user.create",
        actor_name: undefined,
        actor_user_id: undefined,
        subject_name: undefined,
        subject_user_id: undefined,
        resource_id: undefined,
        ip_address: undefined,
        user_agent: undefined,
        context: {},
        is_valid: false,
      }),
      makeLog({ id: "3", action: "user.modify", context: undefined }),
      makeLog({ id: "4", action: "user.add" }),
      makeLog({ id: "5", action: "user.login" }),
    ]
    auditQuery.result = { data: { items: logs, total: logs.length }, isPending: false }

    const user = userEvent.setup()
    const { rerender } = renderFeature()

    expect(screen.getAllByRole("row")).toHaveLength(6)
    expect(screen.getAllByText("audit.details.system")).toHaveLength(2)
    expect(screen.getByTitle("audit.details.integrityInvalid")).toBeInTheDocument()
    expect(
      screen.getByTitle("audit.details.integrityInvalid").querySelector(".sr-only")
    ).toHaveTextContent("audit.details.integrityInvalid")
    expect(
      screen.getAllByTitle("audit.details.integrityCanonicalVerified")[0]?.querySelector(".sr-only")
    ).toHaveTextContent("audit.details.integrityCanonicalVerified")
    expect(formatCampusDateSpy).toHaveBeenCalledWith(
      "2026-07-31T12:00:00Z",
      "date",
      "en-US",
      expect.any(String)
    )

    i18nState.language = "ru"
    formatCampusDateSpy.mockClear()
    rerender(<AdminAuditFeature />)
    expect(formatCampusDateSpy).toHaveBeenCalledWith(
      "2026-07-31T12:00:00Z",
      "date",
      "ru-RU",
      expect.any(String)
    )
    expect(formatCampusDateSpy).toHaveBeenCalledWith(
      "2026-07-31T12:00:00Z",
      "time",
      "ru-RU",
      expect.any(String)
    )
    i18nState.language = "en"
    expect(screen.getByText("user delete")).toBeInTheDocument()
    expect(screen.getByText("user create")).toBeInTheDocument()
    expect(screen.getByText("user modify")).toBeInTheDocument()
    expect(screen.getByText("user add")).toBeInTheDocument()
    expect(screen.getByText("user login")).toBeInTheDocument()

    const expandButtons = screen.getAllByRole("button", { name: "audit.table.expandRow" })
    await user.click(expandButtons[0]!)
    expect(screen.getByText(/request_id/)).toBeInTheDocument()
    expect(screen.getByText("Audit subject")).toBeInTheDocument()

    await user.click(document.getElementById("audit-row-toggle-2")!)
    expect(screen.getAllByText("audit.details.notAvailable").length).toBeGreaterThanOrEqual(3)
    expect(screen.getByText("audit.details.unknown")).toBeInTheDocument()

    motion.reduced = true
    rerender(<AdminAuditFeature />)
    await user.click(document.getElementById("audit-row-toggle-3")!)
    expect(screen.getAllByText("audit.details.title").length).toBeGreaterThanOrEqual(2)

    fireEvent.click(document.getElementById("audit-row-toggle-1")!)
    expect(document.getElementById("audit-row-toggle-1")).toHaveAttribute("aria-expanded", "false")
  })

  it("tints a row by its state: hover wash when valid, wash when open, error fill when the signature is invalid", async () => {
    const logs = [makeLog({ id: "40" }), makeLog({ id: "41", is_valid: false })]
    auditQuery.result = { data: { items: logs, total: logs.length }, isPending: false }

    const user = userEvent.setup()
    renderFeature()
    const toggle = (id: string) => document.getElementById(`audit-row-toggle-${id}`)!
    const row = (id: string) => toggle(id).closest("tr")!

    // A closed row with a verified signature only washes on hover.
    expect(row("40")).toHaveClass("hover:bg-surface-hover")
    expect(row("40")).not.toHaveClass("bg-surface-hover")
    expect(row("40")).not.toHaveClass("bg-error-bg")
    // An invalid signature stays marked with the error fill and no hover wash.
    expect(row("41")).toHaveClass("bg-error-bg")
    expect(row("41")).not.toHaveClass("hover:bg-surface-hover")
    expect(row("41")).not.toHaveClass("bg-surface-hover")

    // Opening a verified row keeps the wash on it.
    await user.click(toggle("40"))
    expect(row("40")).toHaveClass("bg-surface-hover", "hover:bg-surface-hover")
    expect(row("40")).not.toHaveClass("bg-error-bg")
    // Opening an invalid row does not hide the invalid mark.
    await user.click(toggle("41"))
    expect(row("41")).toHaveClass("bg-error-bg")
    expect(row("41")).not.toHaveClass("bg-surface-hover")

    await user.click(toggle("40"))
    expect(row("40")).not.toHaveClass("bg-surface-hover")
    expect(row("40")).toHaveClass("hover:bg-surface-hover")
  })

  it("shows the trust limits for canonical and both legacy signature schemes", async () => {
    const logs = [
      makeLog({ id: "10" }),
      makeLog({
        id: "11",
        signature_scheme: "legacy_json_array_v1",
        authenticated_fields: ["actor_user_id", "context", "user_agent"],
        unauthenticated_fields: ["id", "actor_name", "subject_name"],
      }),
      makeLog({
        id: "12",
        signature_scheme: "legacy_pipe_v1",
        authenticated_fields: ["id", "actor_user_id", "ip_address"],
        unauthenticated_fields: ["context", "user_agent", "actor_name", "subject_name"],
        context: undefined,
        user_agent: undefined,
      }),
    ]
    auditQuery.result = { data: { items: logs, total: logs.length }, isPending: false }

    const user = userEvent.setup()
    renderFeature()

    expect(screen.getByTitle("audit.details.integrityCanonicalVerified")).toBeInTheDocument()
    expect(screen.getByTitle("audit.details.integrityLegacyArrayVerified")).toBeInTheDocument()
    expect(screen.getByTitle("audit.details.integrityLegacyPipeVerified")).toBeInTheDocument()

    await user.click(document.getElementById("audit-row-toggle-10")!)
    expect(screen.getByText("audit.details.authenticatedFields")).toBeInTheDocument()
    expect(screen.getByText("audit.details.unauthenticatedFields")).toBeInTheDocument()
    expect(screen.getByText("actor_name, subject_name")).toBeInTheDocument()

    await user.click(document.getElementById("audit-row-toggle-10")!)
    await user.click(document.getElementById("audit-row-toggle-11")!)
    expect(screen.getByText("audit.details.legacyArrayTrustLimit")).toBeInTheDocument()
    expect(screen.getByText("id, actor_name, subject_name")).toBeInTheDocument()

    await user.click(document.getElementById("audit-row-toggle-11")!)
    await user.click(document.getElementById("audit-row-toggle-12")!)
    expect(screen.getByText("audit.details.legacyPipeTrustLimit")).toBeInTheDocument()
  })

  it("distinguishes invalid, unsigned and unavailable signature metadata", () => {
    const logs = [
      makeLog({ id: "20", signature_scheme: "invalid", is_valid: false }),
      makeLog({ id: "21", signature_scheme: "unsigned", is_valid: false }),
      makeLog({ id: "22", signature_scheme: undefined, is_valid: true }),
      makeLog({ id: "23", signature_scheme: "future_scheme", is_valid: true }),
      makeLog({ id: "24", signature_scheme: "canonical_v2", authenticated_fields: undefined }),
    ]
    auditQuery.result = { data: { items: logs, total: logs.length }, isPending: false }

    renderFeature()

    expect(screen.getByTitle("audit.details.integrityInvalid")).toBeInTheDocument()
    expect(screen.getByTitle("audit.details.integrityUnsigned")).toBeInTheDocument()
    expect(
      screen.getByTitle("audit.details.integrityUnsigned").querySelector(".sr-only")
    ).toHaveTextContent("audit.details.integrityUnsigned")
    expect(screen.getAllByTitle("audit.details.integrityUnknown")).toHaveLength(3)
  })

  it("fails closed for malformed legacy metadata and shows empty-field details", async () => {
    const logs = [
      makeLog({ id: "25", signature_scheme: "legacy_json_array_v1", is_valid: false }),
      makeLog({
        id: "26",
        signature_scheme: "legacy_json_array_v1",
        unauthenticated_fields: undefined,
      }),
      makeLog({ id: "27", signature_scheme: "legacy_pipe_v1", is_valid: false }),
      makeLog({
        id: "28",
        signature_scheme: "legacy_pipe_v1",
        authenticated_fields: undefined,
      }),
      makeLog({ id: "29", signature_scheme: "unsigned", is_valid: true }),
      makeLog({
        id: "30",
        signature_scheme: "canonical_v2",
        authenticated_fields: [],
        unauthenticated_fields: [],
      }),
    ]
    auditQuery.result = { data: { items: logs, total: logs.length }, isPending: false }

    const user = userEvent.setup()
    renderFeature()

    expect(screen.getAllByTitle("audit.details.integrityInvalid")).toHaveLength(3)
    expect(screen.getAllByTitle("audit.details.integrityUnknown")).toHaveLength(2)
    expect(screen.queryByTitle("audit.details.integrityUnsigned")).not.toBeInTheDocument()

    await user.click(document.getElementById("audit-row-toggle-30")!)
    expect(screen.getAllByText("audit.details.noFields")).toHaveLength(2)
    await user.click(document.getElementById("audit-row-toggle-26")!)
    expect(screen.getAllByText("audit.details.metadataUnavailable").length).toBeGreaterThanOrEqual(
      1
    )
  })

  it("keeps the table visible while refreshing a populated page", () => {
    const logs = [makeLog()]
    auditQuery.result = { data: { items: logs, total: 101 }, isPending: true }

    renderFeature()

    expect(screen.getByRole("table")).toBeInTheDocument()
    expect(screen.getByText("audit.pagination.total:101")).toBeInTheDocument()
  })

  it("updates filters and pagination query inputs", async () => {
    const user = userEvent.setup()
    const logs = [makeLog()]
    auditQuery.result = { data: { items: logs, total: 101 }, isPending: false }

    renderFeature()

    expect(screen.getByRole("button", { name: "audit.pagination.previous" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "audit.pagination.next" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "audit.pagination.next" }))
    expect(auditQuery.calls[auditQuery.calls.length - 1]!.pagination.page).toBe(1)

    await user.click(screen.getByLabelText("audit.filters.resourceType"))
    await user.click(screen.getByRole("option", { name: "profile" }))

    let latestCall = auditQuery.calls[auditQuery.calls.length - 1]!
    expect(latestCall.filters).toEqual({ resource_type: "profile", action: "" })
    expect(latestCall.pagination).toEqual({ page: 0, rowsPerPage: 50 })

    await user.click(screen.getByRole("button", { name: "audit.pagination.next" }))
    expect(auditQuery.calls[auditQuery.calls.length - 1]!.pagination).toEqual({
      page: 1,
      rowsPerPage: 50,
    })

    await user.click(screen.getByLabelText("audit.filters.action"))
    await user.click(screen.getByRole("option", { name: "export" }))
    latestCall = auditQuery.calls[auditQuery.calls.length - 1]!
    expect(latestCall.filters).toEqual({ resource_type: "profile", action: "export" })
    expect(latestCall.pagination).toEqual({ page: 0, rowsPerPage: 50 })

    await user.click(screen.getByRole("button", { name: "audit.pagination.next" }))
    expect(screen.getByRole("button", { name: "audit.pagination.previous" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "audit.pagination.previous" }))
    expect(auditQuery.calls[auditQuery.calls.length - 1]!.pagination.page).toBe(0)
  })

  it("offers an unfiltered choice plus exactly the values the API accepts", async () => {
    const user = userEvent.setup()
    auditQuery.result = { data: { items: [], total: 0 }, isPending: false }
    renderFeature()

    await user.click(screen.getByLabelText("audit.filters.resourceType"))
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "audit.filters.all",
      ...AUDIT_RESOURCE_TYPES,
    ])
    expect(screen.queryByRole("option", { name: "event" })).not.toBeInTheDocument()
    await user.keyboard("{Escape}")

    await user.click(screen.getByLabelText("audit.filters.action"))
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "audit.filters.all",
      ...AUDIT_ACTIONS.map((action) => action.replace(/\./g, " ")),
    ])
    expect(screen.queryByRole("option", { name: "data view" })).not.toBeInTheDocument()
  })

  it("clears a filter through the unfiltered choice and never sends free text", async () => {
    const user = userEvent.setup()
    auditQuery.result = { data: { items: [], total: 0 }, isPending: false }
    renderFeature()

    await user.click(screen.getByLabelText("audit.filters.resourceType"))
    await user.click(screen.getByRole("option", { name: "profile" }))
    expect(auditQuery.calls[auditQuery.calls.length - 1]!.filters.resource_type).toBe("profile")

    await user.click(screen.getByLabelText("audit.filters.resourceType"))
    await user.click(screen.getByRole("option", { name: "audit.filters.all" }))
    expect(auditQuery.calls[auditQuery.calls.length - 1]!.filters).toEqual({
      resource_type: "",
      action: "",
    })
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })

  it("renders an empty non-loading page and disables both pagination controls", () => {
    auditQuery.result = { data: { items: [], total: 0 }, isPending: false }

    renderFeature()

    expect(screen.getByRole("table")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "audit.pagination.previous" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "audit.pagination.next" })).toBeDisabled()
  })

  it.each([
    ["user.delete", ["bg-error-bg", "text-error-text"]],
    ["user.create", ["bg-brand-subtle", "text-brand"]],
    ["group.add", ["bg-brand-subtle", "text-brand"]],
    ["user.update", ["bg-warning-bg", "text-warning-text"]],
    ["profile.modify", ["bg-warning-bg", "text-warning-text"]],
    ["user.login", ["bg-surface-hover", "text-text-secondary"]],
  ] as const)("colours the %s action by what it does to the record", (action, expected) => {
    const colours = ["bg-error-bg", "bg-brand-subtle", "bg-warning-bg", "bg-surface-hover"] as const
    auditQuery.result = { data: { items: [makeLog({ action })], total: 1 }, isPending: false }

    renderFeature()

    const badge = screen.getByText(action.replace(".", " "))
    expect(badge).toHaveClass(...expected)
    const [background] = expected
    for (const other of colours.filter((colour) => colour !== background)) {
      expect(badge).not.toHaveClass(other)
    }
  })

  it.each([
    [
      "audit.details.integrityCanonicalVerified",
      { signature_scheme: "canonical_v2" },
      "lucide-shield-check",
      "text-success-text",
    ],
    [
      "audit.details.integrityLegacyArrayVerified",
      { signature_scheme: "legacy_json_array_v1" },
      "lucide-shield-check",
      "text-success-text",
    ],
    [
      "audit.details.integrityLegacyPipeVerified",
      { signature_scheme: "legacy_pipe_v1" },
      "lucide-shield-check",
      "text-success-text",
    ],
    [
      "audit.details.integrityInvalid",
      { signature_scheme: "canonical_v2", is_valid: false },
      "lucide-shield-alert",
      "text-error-text",
    ],
    [
      "audit.details.integrityUnsigned",
      { signature_scheme: "unsigned", is_valid: false },
      "lucide-info",
      "text-text-secondary",
    ],
    [
      "audit.details.integrityUnknown",
      { signature_scheme: "future_scheme" },
      "lucide-info",
      "text-text-secondary",
    ],
  ] as const)(
    "marks the %s integrity state with its own icon and tone",
    (title, overrides, icon, tone) => {
      auditQuery.result = {
        data: { items: [makeLog({ ...overrides })], total: 1 },
        isPending: false,
      }

      renderFeature()

      const marker = screen.getByTitle(title)
      expect(marker.querySelector("svg")).toHaveClass(icon)
      expect(marker).toHaveClass(tone)
    }
  )
})
