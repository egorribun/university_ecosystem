/**
 * FeatureErrorBoundary
 *
 * Error boundary for feature-level errors.
 * Shows a compact error UI within the page without disrupting other features.
 * Supports graceful degradation with custom fallback.
 *
 * @example
 * ```tsx
 * <FeatureErrorBoundary
 *   fallback={<ScheduleUnavailable />}
 *   featureName="schedule"
 * >
 *   <ScheduleWidget />
 * </FeatureErrorBoundary>
 * ```
 */

import { Component, type ErrorInfo, type ReactNode } from "react"
import { AlertTriangle } from "lucide-react"
import * as Sentry from "@sentry/react"
import { useTranslation } from "react-i18next"
import { logError } from "@/app/logger"

interface FeatureErrorBoundaryProps {
  children: ReactNode
  /** Feature name for error context */
  featureName?: string
  /** Custom fallback when error occurs */
  fallback?: ReactNode
  /** Callback when error occurs */
  onError?: (error: Error, errorInfo: ErrorInfo) => void
  /** Whether to report to Sentry (default: true) */
  reportToSentry?: boolean
}

interface FeatureErrorBoundaryState {
  hasError: boolean
  error: Error | null
}

/** The section title of each slug that the pages pass as `featureName`. */
const SECTION_TITLE_KEYS = new Map<string, string>([
  ["activity", "navigation:menu.activity"],
  ["admin-audit", "navigation:menu.audit"],
  ["admin-feature-flags", "navigation:menu.featureFlags"],
  ["admin-notifications", "navigation:menu.notificationsAdmin"],
  ["admin-users", "navigation:menu.users"],
  ["map", "navigation:menu.map"],
  ["messenger", "messenger:title"],
  ["news-detail", "navigation:menu.news"],
  ["schedule", "navigation:menu.schedule"],
])

/** Default fallback for feature errors */
function FeatureErrorFallback({
  onRetry,
  featureName,
}: {
  onRetry: () => void
  featureName?: string
}) {
  const { t } = useTranslation(["common", "navigation", "messenger"])
  const sectionTitleKey = SECTION_TITLE_KEYS.get(featureName ?? "")

  return (
    <div
      role="alert"
      className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-subtle bg-surface p-6 text-center"
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-warning-bg text-warning-text">
        <AlertTriangle className="h-5 w-5 text-warning-text" aria-hidden="true" />
      </div>
      <div>
        <h3 className="text-sm font-semibold text-text-primary">
          {sectionTitleKey
            ? t("common:errors.featureUnavailable", { feature: t(sectionTitleKey) })
            : t("common:errors.sectionUnavailable")}
        </h3>
        <p className="text-xs text-text-secondary">{t("common:statuses.error")}</p>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex min-h-11 items-center justify-center rounded-lg px-3 text-xs font-medium text-brand transition-colors hover:bg-surface-hover"
      >
        {t("common:statuses.tryAgain")}
      </button>
    </div>
  )
}

export class FeatureErrorBoundary extends Component<
  FeatureErrorBoundaryProps,
  FeatureErrorBoundaryState
> {
  constructor(props: FeatureErrorBoundaryProps) {
    super(props)
    this.state = {
      hasError: false,
      error: null,
    }
  }

  static getDerivedStateFromError(error: Error): Partial<FeatureErrorBoundaryState> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    const { featureName, onError, reportToSentry = true } = this.props

    // Report to Sentry
    if (reportToSentry) {
      Sentry.captureException(error, {
        contexts: {
          react: {
            componentStack: errorInfo.componentStack,
          },
          feature: {
            name: featureName,
          },
        },
        tags: {
          errorBoundary: "feature",
          feature: featureName,
        },
        level: "warning", // Lower severity than page errors
      })
    }

    // Call error callback
    onError?.(error, errorInfo)

    if (import.meta.env.DEV) {
      logError("[FeatureErrorBoundary]", { error, errorInfo, feature: featureName })
    }
  }

  handleReset = (): void => {
    this.setState({
      hasError: false,
      error: null,
    })
  }

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback
      }

      return (
        <FeatureErrorFallback onRetry={this.handleReset} featureName={this.props.featureName} />
      )
    }

    return this.props.children
  }
}
