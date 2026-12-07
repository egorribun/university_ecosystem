import { Component, type ErrorInfo, type ReactNode } from "react"
import * as Sentry from "@sentry/react"
import { withTranslation, type WithTranslation } from "react-i18next"
import { logError } from "@/app/logger"
import { ErrorActionButton } from "@/components/error/ErrorActionButton"

interface ErrorBoundaryProps extends WithTranslation {
  children: ReactNode
  fallback?: ReactNode
  onError?: (error: Error, errorInfo: ErrorInfo) => void
}

interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
  errorInfo: ErrorInfo | null
}

/** Development-only error detail block: the flat error tint with its text colour. */
export const ERROR_BOUNDARY_DETAIL_CLASS =
  "mt-3 overflow-x-auto whitespace-pre-wrap wrap-break-word rounded-md bg-error-bg p-3 text-xs text-error-text"

export const createErrorBoundaryInitialState = () => ({
  hasError: false,
  error: null,
  errorInfo: null,
})

/**
 * Error boundary component that catches JavaScript errors anywhere in the
 * child component tree, logs them to Sentry, and displays a fallback UI.
 */
export class ErrorBoundaryInner extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = createErrorBoundaryInitialState()
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.setState({ errorInfo })

    // Report to Sentry
    Sentry.captureException(error, {
      contexts: {
        react: {
          componentStack: errorInfo.componentStack,
        },
      },
    })

    // Call optional error handler
    this.props.onError?.(error, errorInfo)

    // Log to console in development
    if (import.meta.env.DEV) {
      logError("ErrorBoundary caught an error:", { error, errorInfo })
    }
  }

  handleRetry = (): void => {
    this.setState({
      hasError: false,
      error: null,
      errorInfo: null,
    })
  }

  handleReload = (): void => {
    window.location.reload()
  }

  handleGoHome = (): void => {
    window.location.href = "/"
  }

  render(): ReactNode {
    const { t } = this.props

    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback
      }

      return (
        <div
          role="alert"
          className="flex min-h-(--min-h-hero-sm) items-center justify-center bg-page px-fluid-x"
        >
          <div className="w-full max-w-(--layout-max-modal) rounded-xl border border-border-subtle bg-surface p-6 text-center sm:p-8">
            <h1 className="mb-2 text-2xl font-semibold tracking-tight text-text-primary">
              {t("system:errorBoundary.title")}
            </h1>
            <p className="mb-6 text-base leading-relaxed text-text-secondary">
              {t("system:errorBoundary.description")}
            </p>
            {import.meta.env.DEV && this.state.error && (
              <details className="mb-6 rounded-lg border border-border-subtle bg-surface-hover p-4 text-left">
                <summary className="cursor-pointer text-sm font-medium text-text-secondary">
                  {t("system:errorBoundary.details")}
                </summary>
                <pre className={ERROR_BOUNDARY_DETAIL_CLASS}>{this.state.error.toString()}</pre>
                {this.state.errorInfo && (
                  <pre className={ERROR_BOUNDARY_DETAIL_CLASS}>
                    {this.state.errorInfo.componentStack}
                  </pre>
                )}
              </details>
            )}
            <div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
              <ErrorActionButton variant="solid" onClick={this.handleRetry}>
                {t("system:errorBoundary.retry")}
              </ErrorActionButton>
              <ErrorActionButton variant="outline" onClick={this.handleReload}>
                {t("system:errorBoundary.reload")}
              </ErrorActionButton>
              <ErrorActionButton variant="outline" onClick={this.handleGoHome}>
                {t("system:errorBoundary.goHome")}
              </ErrorActionButton>
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}

export const ErrorBoundary = withTranslation()(ErrorBoundaryInner)
