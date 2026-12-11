import { useTranslation } from "react-i18next"
import { Flag, Info } from "lucide-react"
import { useAdminFeatureFlagsQuery } from "@/api/hooks/adminFeatureFlags"
import { Chip } from "@/components/settings"
import { EmptyState } from "@/components/ui/EmptyState"
import { AdminTableScroll } from "./components/AdminTableScroll"

/**
 * AdminFeatureFlagsFeature — Wave 164 SW2 orchestrator.
 *
 * Migrated from `pages/AdminFeatureFlags.tsx` (194 lines) to match the
 * features/activity/ pattern (W112 SW2). The page is now a thin
 * <Layout><FeatureErrorBoundary> wrapper; the feature owns content + state.
 *
 * This is deliberately a read-only diagnostics surface. Configuration is
 * version-controlled and promoted by GitOps so the UI cannot imply a write
 * succeeded when flagd's ConfigMap was never changed.
 */
export function AdminFeatureFlagsFeature() {
  const { data: flags = [], isPending: loading, isError = false } = useAdminFeatureFlagsQuery()
  const { t } = useTranslation("admin")

  if (loading) {
    return (
      <div
        role="status"
        aria-label={t("common:loading")}
        className="flex min-h-screen items-center justify-center"
      >
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    )
  }

  return (
    <div className="w-full pb-12">
      <div className="mx-auto max-w-(--layout-max-wide) px-fluid-x py-(--fluid-py)">
        <div className="mb-6">
          <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
            {t("featureFlags.title")}
          </h1>
          <p className="mt-1 text-sm text-text-secondary">{t("featureFlags.subtitle")}</p>
        </div>

        <div
          role="note"
          className="mb-6 flex items-start gap-3 rounded-lg border border-border-subtle bg-surface px-4 py-3 text-sm text-text-primary"
        >
          <Info className="mt-0.5 h-5 w-5 shrink-0 text-brand" aria-hidden="true" />
          <p>{t("featureFlags.management.notice")}</p>
        </div>

        {isError ? (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-border-subtle bg-surface p-6 text-center text-sm text-(--error-text)"
          >
            {t("common:statuses.error")}
          </div>
        ) : null}
        {!isError && flags.length === 0 ? (
          <EmptyState
            className="mx-auto"
            icon={<Flag className="h-7 w-7" aria-hidden="true" />}
            title={t("featureFlags.empty.title")}
            description={t("featureFlags.empty.description")}
          />
        ) : flags.length > 0 ? (
          <div className="overflow-hidden rounded-xl border border-border-subtle bg-surface">
            <AdminTableScroll label={t("featureFlags.table.aria")}>
              <table
                className="w-full text-left border-collapse"
                aria-label={t("featureFlags.table.aria")}
              >
                <thead>
                  <tr className="border-b border-border-subtle">
                    <th scope="col" className="px-4 py-3 text-xs font-medium text-text-secondary">
                      {t("featureFlags.table.flag")}
                    </th>
                    <th scope="col" className="px-4 py-3 text-xs font-medium text-text-secondary">
                      {t("featureFlags.table.effective")}
                    </th>
                    <th scope="col" className="px-4 py-3 text-xs font-medium text-text-secondary">
                      {t("featureFlags.table.fallback")}
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3 text-right text-xs font-medium text-text-secondary"
                    >
                      {t("featureFlags.table.management")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {flags.map((flag) => (
                    <tr key={flag.name} className="transition-colors hover:bg-surface-hover">
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-1">
                          <span className="text-sm font-medium text-text-primary">{flag.name}</span>
                          <span className="max-w-xs text-xs text-text-secondary">
                            {flag.description}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Chip
                          label={
                            flag.enabled
                              ? t("featureFlags.values.on")
                              : t("featureFlags.values.off")
                          }
                          color={flag.enabled ? "success" : "default"}
                          className="w-24 justify-center"
                        />
                      </td>
                      <td className="px-4 py-3">
                        <span className="text-sm text-text-secondary">
                          {flag.default
                            ? t("featureFlags.values.on")
                            : t("featureFlags.values.off")}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-text-secondary">
                        <div className="flex flex-col items-end gap-1">
                          <span className="font-medium text-text-primary">{flag.provider}</span>
                          <span>{flag.evaluation_reason}</span>
                          <code className="rounded-md bg-surface-hover px-2 py-1">
                            {flag.config_path}
                          </code>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </AdminTableScroll>
          </div>
        ) : null}
      </div>
    </div>
  )
}
