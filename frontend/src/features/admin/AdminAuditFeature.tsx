import { memo, useMemo, useState } from "react"
import { m, AnimatePresence } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useTranslation } from "react-i18next"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { formatCampusDate } from "@/utils/campusTimezone"
import { presets } from "@/utils/date"
import {
  ChevronDown,
  ChevronUp,
  ShieldCheck,
  ShieldAlert,
  Info,
  Terminal,
  User,
  Activity,
} from "lucide-react"
import { useAdminAuditLogsQuery } from "@/api/hooks/adminAudit"
import { cn } from "@/utils/cn"
import { SectionCard, Button } from "@/components/settings"
import { Select } from "@/components/ui/Select"
import { AuditLog } from "@/types/Admin"
import { AdminTableScroll } from "./components/AdminTableScroll"
import { AUDIT_ACTIONS, AUDIT_RESOURCE_TYPES } from "./auditFilterOptions"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

type SignatureState =
  | "canonicalVerified"
  | "legacyArrayVerified"
  | "legacyPipeVerified"
  | "invalid"
  | "unsigned"
  | "unknown"

const hasStringFields = (fields: unknown): fields is string[] =>
  Array.isArray(fields) && fields.every((field: unknown) => typeof field === "string")

const getSignatureState = (log: AuditLog): SignatureState => {
  switch (log.signature_scheme) {
    case "canonical_v2":
      if (log.is_valid !== true) return "invalid"
      return hasStringFields(log.authenticated_fields) &&
        hasStringFields(log.unauthenticated_fields)
        ? "canonicalVerified"
        : "unknown"
    case "legacy_json_array_v1":
      if (log.is_valid !== true) return "invalid"
      return hasStringFields(log.authenticated_fields) &&
        hasStringFields(log.unauthenticated_fields)
        ? "legacyArrayVerified"
        : "unknown"
    case "legacy_pipe_v1":
      if (log.is_valid !== true) return "invalid"
      return hasStringFields(log.authenticated_fields) &&
        hasStringFields(log.unauthenticated_fields)
        ? "legacyPipeVerified"
        : "unknown"
    case "invalid":
      return "invalid"
    case "unsigned":
      return log.is_valid === false ? "unsigned" : "invalid"
    default:
      return "unknown"
  }
}

const getFieldList = (fields: unknown, unavailable: string, noFields: string) => {
  if (!hasStringFields(fields)) return unavailable
  return fields.length > 0 ? fields.join(", ") : noFields
}

const Row = memo(function Row({ log, locale }: { log: AuditLog; locale: string }) {
  const [open, setOpen] = useState(false)
  const { t } = useTranslation("admin")
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const timeZone = useCampusDisplayTimezone()
  const signatureState = getSignatureState(log)
  const signatureTitle = (() => {
    switch (signatureState) {
      case "canonicalVerified":
        return t("audit.details.integrityCanonicalVerified")
      case "legacyArrayVerified":
        return t("audit.details.integrityLegacyArrayVerified")
      case "legacyPipeVerified":
        return t("audit.details.integrityLegacyPipeVerified")
      case "invalid":
        return t("audit.details.integrityInvalid")
      case "unsigned":
        return t("audit.details.integrityUnsigned")
      case "unknown":
        return t("audit.details.integrityUnknown")
    }
  })()
  const signatureVerified =
    signatureState === "canonicalVerified" ||
    signatureState === "legacyArrayVerified" ||
    signatureState === "legacyPipeVerified"

  const getActionColor = (action: string) => {
    if (action.includes("delete")) return "bg-error-bg text-error-text"
    if (action.includes("create") || action.includes("add")) return "bg-brand-subtle text-brand"
    if (action.includes("update") || action.includes("modify"))
      return "bg-warning-bg text-warning-text"
    return "bg-surface-hover text-text-secondary"
  }

  return (
    <>
      <tr
        className={cn(
          "transition-colors",
          open && "bg-surface-hover",
          // Later classes win the merge: an invalid signature stays marked.
          signatureState === "invalid" ? "bg-error-bg" : "hover:bg-surface-hover"
        )}
      >
        <td className="px-4 py-3">
          <Button
            id={`audit-row-toggle-${log.id}`}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-label={open ? t("audit.table.collapseRow") : t("audit.table.expandRow")}
            className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center"
          >
            {open ? (
              <ChevronUp className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            )}
          </Button>
        </td>
        <td className="px-4 py-3">
          <div className="flex flex-col">
            <span className="text-sm font-medium text-text-primary">
              {formatCampusDate(log.created_at, presets.auditDate, locale, timeZone)}
            </span>
            <span className="text-xs text-text-secondary">
              {formatCampusDate(log.created_at, presets.auditTime, locale, timeZone)}
            </span>
          </div>
        </td>
        <td className="px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-hover text-text-secondary">
              <User className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="truncate text-sm font-medium text-text-primary">
                {log.actor_name || t("audit.details.system")}
              </span>
              <span className="truncate font-mono text-xs text-text-secondary">
                {log.actor_user_id || t("audit.details.system")}
              </span>
            </div>
          </div>
        </td>
        <td className="px-4 py-3">
          <span
            className={cn(
              "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium",
              getActionColor(log.action)
            )}
          >
            {log.action.replace(/\./g, " ")}
          </span>
        </td>
        <td className="px-4 py-3">
          <div className="flex items-center gap-1.5 text-sm text-text-secondary">
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{log.resource_type}</span>
          </div>
        </td>
        <td className="px-4 py-3 text-center">
          <div className="flex justify-center">
            {signatureVerified ? (
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full text-success-text"
                title={signatureTitle}
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{signatureTitle}</span>
              </div>
            ) : signatureState === "invalid" ? (
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full text-error-text"
                title={signatureTitle}
              >
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{signatureTitle}</span>
              </div>
            ) : (
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full text-text-secondary"
                title={signatureTitle}
              >
                <Info className="h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{signatureTitle}</span>
              </div>
            )}
          </div>
        </td>
      </tr>
      <AnimatePresence>
        {open && (
          <tr>
            <td colSpan={6} className="p-0 border-none">
              <m.div
                initial={reducedMotionInitial(reducedMotion, { height: 0, opacity: 0 })}
                animate={{ height: "auto", opacity: 1 }}
                exit={reducedMotionExit(reducedMotion, { height: 0, opacity: 0 })}
                transition={reducedMotionTransition(reducedMotion, { duration: 0.2 })}
                className="overflow-hidden"
              >
                <div className="mx-4 mb-4 mt-1 rounded-lg border border-border-subtle bg-surface p-5">
                  <div className="mb-4 flex items-center gap-2 text-sm font-semibold text-text-primary">
                    <Info className="h-4 w-4 text-text-secondary" aria-hidden="true" />
                    <span>{t("audit.details.title")}</span>
                  </div>

                  <section
                    className="mb-6 rounded-lg border border-border-subtle bg-surface-hover p-4"
                    aria-label={t("audit.details.signatureEvidence")}
                  >
                    <h3 className="text-sm font-semibold text-text-primary">
                      {t("audit.details.signatureEvidence")}
                    </h3>
                    <p className="mt-1 text-sm text-text-secondary">{signatureTitle}</p>
                    {signatureState === "legacyArrayVerified" && (
                      <p className="mt-2 text-sm text-warning-text">
                        {t("audit.details.legacyArrayTrustLimit")}
                      </p>
                    )}
                    {signatureState === "legacyPipeVerified" && (
                      <p className="mt-2 text-sm text-warning-text">
                        {t("audit.details.legacyPipeTrustLimit")}
                      </p>
                    )}
                    <dl className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
                      <div>
                        <dt className="font-medium text-text-secondary">
                          {t("audit.details.authenticatedFields")}
                        </dt>
                        <dd className="mt-1 break-words font-mono text-text-primary">
                          {getFieldList(
                            log.authenticated_fields,
                            t("audit.details.metadataUnavailable"),
                            t("audit.details.noFields")
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt className="font-medium text-text-secondary">
                          {t("audit.details.unauthenticatedFields")}
                        </dt>
                        <dd className="mt-1 break-words font-mono text-text-primary">
                          {getFieldList(
                            log.unauthenticated_fields,
                            t("audit.details.metadataUnavailable"),
                            t("audit.details.noFields")
                          )}
                        </dd>
                      </div>
                    </dl>
                  </section>

                  <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="space-y-1">
                      <span className="text-xs font-medium text-text-secondary">
                        {t("audit.details.resourceId")}
                      </span>
                      <p className="text-sm font-mono text-text-primary select-all">
                        {log.resource_id || t("audit.details.notAvailable")}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-xs font-medium text-text-secondary">
                        {t("audit.details.subject")}
                      </span>
                      <p className="text-sm text-text-primary">
                        {log.subject_name || t("audit.details.notAvailable")}
                        <span className="ml-1 text-xs text-text-secondary">
                          ({log.subject_user_id || t("audit.details.notAvailable")})
                        </span>
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-xs font-medium text-text-secondary">
                        {t("audit.details.ipAddress")}
                      </span>
                      <p className="text-sm font-mono text-text-primary">
                        {log.ip_address || t("audit.details.unknown")}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-xs font-medium text-text-secondary">
                        {t("audit.details.userAgent")}
                      </span>
                      <p className="text-xs text-text-secondary line-clamp-1 hover:line-clamp-none cursor-help">
                        {log.user_agent || t("audit.details.notAvailable")}
                      </p>
                    </div>
                  </div>

                  {log.context && Object.keys(log.context).length > 0 && (
                    <div className="mt-6">
                      <div className="mb-2 flex items-center gap-2 text-xs font-medium text-text-secondary">
                        <Terminal className="h-3 w-3" aria-hidden="true" />
                        <span>{t("audit.details.executionContext")}</span>
                      </div>
                      <div className="rounded-lg border border-border-subtle bg-surface-hover p-4 font-mono text-xs text-text-primary">
                        <pre className="overflow-x-auto whitespace-pre-wrap">
                          {JSON.stringify(log.context, null, 2)}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              </m.div>
            </td>
          </tr>
        )}
      </AnimatePresence>
    </>
  )
})

const MAX_AUDIT_OFFSET = 100_000

/** Audit-log table with server-backed filters and offset pagination. */
export function AdminAuditFeature() {
  const [page, setPage] = useState(0)
  const rowsPerPage = 50
  const [filters, setFilters] = useState({ resource_type: "", action: "" })

  const { t, i18n } = useTranslation("admin")
  // Only values the API accepts can be chosen: it answers anything else with 400.
  const resourceTypeOptions = useMemo(
    () => [
      { value: "", label: t("audit.filters.all") },
      ...AUDIT_RESOURCE_TYPES.map((value) => ({ value, label: value })),
    ],
    [t]
  )
  const actionOptions = useMemo(
    () => [
      { value: "", label: t("audit.filters.all") },
      ...AUDIT_ACTIONS.map((value) => ({ value, label: value.replace(/\./g, " ") })),
    ],
    [t]
  )
  const changeFilter = (name: "resource_type" | "action") => (value: string) => {
    setFilters((current) => ({ ...current, [name]: value }))
    setPage(0)
  }
  const locale = i18n?.language?.startsWith("ru") ? "ru-RU" : "en-US"
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const {
    data,
    isPending: loading,
    isError,
    refetch,
  } = useAdminAuditLogsQuery(filters, {
    page,
    rowsPerPage,
  })
  const logs: AuditLog[] = data?.items ?? []
  const total = data?.total ?? 0
  const hasErrorWithoutData = isError && data === undefined
  const nextDisabled =
    hasErrorWithoutData ||
    (page + 1) * rowsPerPage >= total ||
    (page + 1) * rowsPerPage > MAX_AUDIT_OFFSET

  return (
    <div className="w-full pb-12">
      <div className="mx-auto max-w-(--layout-max-wide) px-fluid-x py-(--fluid-py)">
        <m.div
          initial={reducedMotionInitial(reducedMotion, { opacity: 0, y: -20 })}
          animate={{ opacity: 1, y: 0 }}
          transition={reducedMotionTransition(reducedMotion, undefined)}
          className="mb-6"
        >
          <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
            {t("audit.title")}
          </h1>
          <p className="mt-1 text-sm text-text-secondary">{t("audit.subtitle")}</p>
        </m.div>

        {/* Filters */}
        <SectionCard className="mb-6 flex-row flex-wrap items-end gap-4">
          <div className="min-w-(--min-w-column) flex-1">
            <label
              id="resource-type-filter-label"
              htmlFor="resource-type-filter-trigger"
              className="mb-2 block text-sm font-medium text-text-primary"
            >
              {t("audit.filters.resourceType")}
            </label>
            <Select
              id="resource-type-filter"
              aria-labelledby="resource-type-filter-label"
              value={filters.resource_type}
              onValueChange={changeFilter("resource_type")}
              options={resourceTypeOptions}
            />
          </div>
          <div className="min-w-(--min-w-column) flex-1">
            <label
              id="action-filter-label"
              htmlFor="action-filter-trigger"
              className="mb-2 block text-sm font-medium text-text-primary"
            >
              {t("audit.filters.action")}
            </label>
            <Select
              id="action-filter"
              aria-labelledby="action-filter-label"
              value={filters.action}
              onValueChange={changeFilter("action")}
              options={actionOptions}
            />
          </div>
        </SectionCard>

        <div className="overflow-hidden rounded-xl border border-border-subtle bg-surface">
          {loading && logs.length === 0 ? (
            <div
              role="status"
              aria-label={t("common:loading")}
              className="flex justify-center p-20"
            >
              <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
            </div>
          ) : (
            <>
              {hasErrorWithoutData ? (
                <div
                  role="alert"
                  className="flex flex-col items-center gap-3 p-6 text-center text-sm text-(--error-text)"
                >
                  <span>{t("common:statuses.error")}</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
                    {t("common:statuses.tryAgain")}
                  </Button>
                </div>
              ) : (
                <>
                  {isError && (
                    <div role="alert" className="p-4 text-center text-sm text-(--error-text)">
                      {t("common:statuses.error")}
                    </div>
                  )}
                  <AdminTableScroll label={t("audit.table.aria")}>
                    <table
                      className="w-full text-left border-collapse"
                      aria-label={t("audit.table.aria")}
                    >
                      <thead>
                        <tr className="border-b border-border-subtle">
                          <th scope="col" className="w-12 px-4 py-3">
                            <span className="sr-only">{t("audit.table.expandColumn")}</span>
                          </th>
                          <th
                            scope="col"
                            className="px-4 py-3 text-xs font-medium text-text-secondary"
                          >
                            {t("audit.table.time")}
                          </th>
                          <th
                            scope="col"
                            className="px-4 py-3 text-xs font-medium text-text-secondary"
                          >
                            {t("audit.table.actor")}
                          </th>
                          <th
                            scope="col"
                            className="px-4 py-3 text-xs font-medium text-text-secondary"
                          >
                            {t("audit.table.action")}
                          </th>
                          <th
                            scope="col"
                            className="px-4 py-3 text-xs font-medium text-text-secondary"
                          >
                            {t("audit.table.target")}
                          </th>
                          <th
                            scope="col"
                            className="px-4 py-3 text-center text-xs font-medium text-text-secondary"
                          >
                            {t("audit.table.integrity")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {logs.length === 0 ? (
                          <tr>
                            <td
                              colSpan={6}
                              className="p-12 text-center text-sm text-text-secondary"
                            >
                              {t("audit.empty")}
                            </td>
                          </tr>
                        ) : (
                          logs.map((log) => <Row key={log.id} log={log} locale={locale} />)
                        )}
                      </tbody>
                    </table>
                  </AdminTableScroll>
                </>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                <div className="text-sm text-text-secondary" aria-live="polite">
                  {hasErrorWithoutData ? null : t("audit.pagination.total", { count: total })}
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage((currentPage) => Math.max(0, currentPage - 1))}
                    disabled={page === 0}
                  >
                    {t("audit.pagination.previous")}
                  </Button>
                  <span className="flex items-center px-4 text-sm font-medium text-text-primary">
                    {t("audit.pagination.page", { current: page + 1 })}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setPage((currentPage) => {
                        const maxOffset = Math.min(total - 1, MAX_AUDIT_OFFSET)
                        const nextPage = currentPage + 1
                        return nextPage * rowsPerPage <= maxOffset ? nextPage : currentPage
                      })
                    }
                    disabled={nextDisabled}
                  >
                    {t("audit.pagination.next")}
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
