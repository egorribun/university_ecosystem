import { memo, useEffect, useState } from "react"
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
import { SectionCard, TextField, Button } from "@/components/settings"
import { AuditLog } from "@/types/Admin"
import { useDebounced } from "@/hooks/useDebounced"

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

const Row = memo(function Row({ log }: { log: AuditLog }) {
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
    if (action.includes("delete"))
      return "text-error-text bg-error-text/[calc(var(--opacity-subtle)*100%)] border-error-text/[calc(var(--opacity-dim)*100%)]"
    if (action.includes("create") || action.includes("add"))
      return "text-brand bg-brand/[calc(var(--opacity-subtle)*100%)] border-brand/[calc(var(--opacity-dim)*100%)]"
    if (action.includes("update") || action.includes("modify"))
      return "text-warning-text bg-warning-text/[calc(var(--opacity-subtle)*100%)] border-warning-text/[calc(var(--opacity-dim)*100%)]"
    return "text-(--text-secondary) bg-(--bg-surface-hover)/[calc(var(--opacity-dim)*100%)] border-glass-border/[calc(var(--opacity-subtle)*100%)]"
  }

  return (
    <>
      <tr
        className={cn(
          "transition-colors group",
          signatureState === "invalid"
            ? "bg-error-text/[calc(var(--opacity-subtle)*100%)] hover:bg-error-text/[calc(var(--opacity-subtle)*100%)]"
            : "hover:bg-(--bg-surface-hover)/[calc(var(--opacity-subtle)*100%)]",
          open && "bg-(--bg-surface-hover)/[calc(var(--opacity-subtle)*100%)]"
        )}
      >
        <td className="px-4 py-4">
          <Button
            id={`audit-row-toggle-${log.id}`}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-label={open ? t("audit.table.collapseRow") : t("audit.table.expandRow")}
            className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center text-(--text-secondary) hover:text-text-primary"
          >
            {open ? (
              <ChevronUp className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            )}
          </Button>
        </td>
        <td className="px-4 py-4">
          <div className="flex flex-col">
            <span className="text-sm font-bold text-text-primary">
              {formatCampusDate(log.created_at, presets.auditDate, "en-US", timeZone)}
            </span>
            <span className="text-xs text-(--text-secondary) opacity-strong">
              {formatCampusDate(log.created_at, presets.auditTime, "en-US", timeZone)}
            </span>
          </div>
        </td>
        <td className="px-4 py-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-brand/[calc(var(--opacity-subtle)*100%)] text-brand">
              <User className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="truncate text-sm font-bold text-text-primary">
                {log.actor_name || t("audit.details.system")}
              </span>
              <span className="truncate text-label-xs uppercase tracking-wider text-(--text-secondary) opacity-medium">
                {log.actor_user_id || "SYSTEM"}
              </span>
            </div>
          </div>
        </td>
        <td className="px-4 py-4">
          <span
            className={cn(
              "inline-flex items-center rounded-lg border px-2 py-0.5 text-micro font-bold uppercase tracking-wider",
              getActionColor(log.action)
            )}
          >
            {log.action.replace(/\./g, " ").toUpperCase()}
          </span>
        </td>
        <td className="px-4 py-4">
          <div className="flex items-center gap-1.5 text-sm text-(--text-secondary)">
            <Activity className="h-3.5 w-3.5 opacity-medium" aria-hidden="true" />
            <span>{log.resource_type}</span>
          </div>
        </td>
        <td className="px-4 py-4 text-center">
          <div className="flex justify-center">
            {signatureVerified ? (
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full bg-brand/[calc(var(--opacity-subtle)*100%)] text-brand"
                title={signatureTitle}
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              </div>
            ) : signatureState === "invalid" ? (
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full bg-error-text/[calc(var(--opacity-subtle)*100%)] text-error-text"
                title={signatureTitle}
              >
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
              </div>
            ) : (
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full bg-(--bg-surface-hover)/[calc(var(--opacity-dim)*100%)] text-(--text-secondary)"
                title={signatureTitle}
              >
                <Info className="h-4 w-4" aria-hidden="true" />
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
                initial={reducedMotion ? false : { height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
                transition={reducedMotion ? { duration: 0 } : { duration: 0.2 }}
                className="overflow-hidden"
              >
                <div className="mx-4 mb-4 mt-2 rounded-md border border-glass-border bg-(--bg-surface)/[calc(var(--opacity-medium)*100%)] p-6 shadow-sm">
                  <div className="mb-4 flex items-center gap-2 text-sm font-bold text-text-primary">
                    <Info className="h-4 w-4 text-brand" aria-hidden="true" />
                    <span>{t("audit.details.title")}</span>
                  </div>

                  <section
                    className="mb-6 rounded-md border border-glass-border/[calc(var(--opacity-subtle)*100%)] bg-(--bg-surface-hover)/[calc(var(--opacity-dim)*100%)] p-4"
                    aria-label={t("audit.details.signatureEvidence")}
                  >
                    <h3 className="text-sm font-bold text-text-primary">
                      {t("audit.details.signatureEvidence")}
                    </h3>
                    <p className="mt-1 text-sm text-(--text-secondary)">{signatureTitle}</p>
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
                        <dt className="font-bold text-(--text-secondary)">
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
                        <dt className="font-bold text-(--text-secondary)">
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
                      <span className="text-label-xs font-bold uppercase tracking-widest text-(--text-secondary) opacity-medium">
                        {t("audit.details.resourceId")}
                      </span>
                      <p className="text-sm font-mono text-text-primary select-all">
                        {log.resource_id || t("audit.details.notAvailable")}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-label-xs font-bold uppercase tracking-widest text-(--text-secondary) opacity-medium">
                        {t("audit.details.subject")}
                      </span>
                      <p className="text-sm text-text-primary">
                        {log.subject_name || t("audit.details.notAvailable")}
                        <span className="ml-1 text-xs opacity-medium">
                          ({log.subject_user_id || t("audit.details.notAvailable")})
                        </span>
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-label-xs font-bold uppercase tracking-widest text-(--text-secondary) opacity-medium">
                        {t("audit.details.ipAddress")}
                      </span>
                      <p className="text-sm font-mono text-text-primary">
                        {log.ip_address || t("audit.details.unknown")}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-label-xs font-bold uppercase tracking-widest text-(--text-secondary) opacity-medium">
                        {t("audit.details.userAgent")}
                      </span>
                      <p className="text-xs text-(--text-secondary) line-clamp-1 hover:line-clamp-none transition-all cursor-help">
                        {log.user_agent || t("audit.details.notAvailable")}
                      </p>
                    </div>
                  </div>

                  {log.context && Object.keys(log.context).length > 0 && (
                    <div className="mt-6">
                      <div className="mb-2 flex items-center gap-2 text-label-xs font-bold uppercase tracking-widest text-(--text-secondary) opacity-medium">
                        <Terminal className="h-3 w-3" aria-hidden="true" />
                        <span>{t("audit.details.executionContext")}</span>
                      </div>
                      <div className="rounded-md border border-glass-border/[calc(var(--opacity-subtle)*100%)] bg-black/[calc(var(--opacity-medium)*100%)] p-4 font-mono text-xs text-white">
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

/** Audit-log table with server-backed filters and offset pagination. */
export function AdminAuditFeature() {
  const [page, setPage] = useState(0)
  const rowsPerPage = 50
  const [rawResourceType, setRawResourceType] = useState("")
  const [rawAction, setRawAction] = useState("")
  const [filters, setFilters] = useState({ resource_type: "", action: "" })

  const debouncedResourceType = useDebounced(rawResourceType, "search")
  const debouncedAction = useDebounced(rawAction, "search")

  useEffect(() => {
    setFilters({ resource_type: debouncedResourceType, action: debouncedAction })
    setPage(0)
  }, [debouncedResourceType, debouncedAction])

  const { t } = useTranslation("admin")
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const {
    data,
    isPending: loading,
    isError,
  } = useAdminAuditLogsQuery(filters, {
    page,
    rowsPerPage,
  })
  const logs: AuditLog[] = data?.items ?? []
  const total = data?.total ?? 0

  return (
    <div className="min-h-screen w-full bg-page/[calc(var(--opacity-medium)*100%)] py-12">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <m.div
          initial={reducedMotion ? false : { opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reducedMotion ? { duration: 0 } : undefined}
          className="mb-8"
        >
          <h1 className="text-4xl font-bold tracking-tight text-text-primary sm:text-5xl">
            {t("audit.title")}
          </h1>
          <p className="mt-2 text-base text-(--text-secondary)">{t("audit.subtitle")}</p>
        </m.div>

        {/* Filters */}
        <SectionCard className="mb-6 flex flex-wrap items-end gap-4 p-6">
          <TextField
            id="resource-type-filter"
            label={t("audit.filters.resourceType")}
            value={rawResourceType}
            onChange={(event) => setRawResourceType(event.target.value)}
            className="min-w-(--min-w-column) flex-1"
          />
          <TextField
            id="action-filter"
            label={t("audit.filters.action")}
            value={rawAction}
            onChange={(event) => setRawAction(event.target.value)}
            className="min-w-(--min-w-column) flex-1"
          />
        </SectionCard>

        <div className="overflow-hidden rounded-lg border border-glass-border bg-(--bg-surface)/[calc(var(--opacity-medium)*100%)] shadow-glass">
          {loading && logs.length === 0 ? (
            <div className="flex justify-center p-20">
              <div className="h-10 w-10 animate-spin rounded-full border-4 border-brand border-t-transparent" />
            </div>
          ) : isError && data === undefined ? (
            <div role="alert" className="p-6 text-center text-sm text-(--error-text)">
              {t("common:statuses.error")}
            </div>
          ) : (
            <>
              {isError && (
                <div role="alert" className="p-4 text-center text-sm text-(--error-text)">
                  {t("common:statuses.error")}
                </div>
              )}
              <div className="overflow-x-auto">
                <table
                  className="w-full text-left border-collapse"
                  aria-label={t("audit.table.aria")}
                >
                  <thead>
                    <tr className="border-b border-glass-border/[calc(var(--opacity-subtle)*100%)] bg-(--bg-surface-hover)/[calc(var(--opacity-dim)*100%)]">
                      <th scope="col" className="w-12 px-4 py-4">
                        <span className="sr-only">{t("audit.table.expandColumn")}</span>
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-4 text-xs font-bold uppercase tracking-wider text-(--text-secondary) opacity-strong"
                      >
                        {t("audit.table.time")}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-4 text-xs font-bold uppercase tracking-wider text-(--text-secondary) opacity-strong"
                      >
                        {t("audit.table.actor")}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-4 text-xs font-bold uppercase tracking-wider text-(--text-secondary) opacity-strong"
                      >
                        {t("audit.table.action")}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-4 text-xs font-bold uppercase tracking-wider text-(--text-secondary) opacity-strong"
                      >
                        {t("audit.table.target")}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-4 text-center text-xs font-bold uppercase tracking-wider text-(--text-secondary) opacity-strong"
                      >
                        {t("audit.table.integrity")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-glass-border/[calc(var(--opacity-subtle)*100%)]">
                    <AnimatePresence mode="popLayout">
                      {logs.map((log) => (
                        <Row key={log.id} log={log} />
                      ))}
                    </AnimatePresence>
                  </tbody>
                </table>
              </div>

              <div className="flex items-center justify-between border-t border-glass-border/[calc(var(--opacity-subtle)*100%)] bg-(--bg-surface)/[calc(var(--opacity-dim)*100%)] px-6 py-4">
                <div className="text-sm text-(--text-secondary)" aria-live="polite">
                  {t("audit.pagination.total", { count: total })}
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
                    onClick={() => setPage((currentPage) => currentPage + 1)}
                    disabled={(page + 1) * rowsPerPage >= total}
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
