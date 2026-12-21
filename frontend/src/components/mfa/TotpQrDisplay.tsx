import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from "react"
import { Copy, Check } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useAnnouncer } from "@/components/ui/LiveRegionProvider"

const QRCodeSVG = lazy(() => import("qrcode.react").then((m) => ({ default: m.QRCodeSVG })))

type TotpQrDisplayProps = {
  otpauthUrl: string
  secret: string
  label?: string | null
}

const QR_SIZE = 192
const COPY_FEEDBACK_MS = 2500

export const TotpQrDisplay = ({ otpauthUrl, secret, label }: TotpQrDisplayProps) => {
  const { t } = useTranslation("auth")
  const { announce } = useAnnouncer()
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [showTooltip, setShowTooltip] = useState(false)
  // Unset until the mount effect runs: every reader is an async clipboard callback that can only
  // fire after mount, so the initial value is never observed.
  const mountedRef = useRef<boolean | null>(null)
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = null
    }
  }, [])

  const normalizedSecret = useMemo(
    () =>
      Array.from(secret)
        .filter((character) => character.trim().length > 0)
        .join("")
        .toUpperCase(),
    [secret]
  )

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(normalizedSecret)
      if (!mountedRef.current) return
      if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current)
      setCopied(true)
      setCopyFailed(false)
      announce(t("mfa.totp.copied"))
      feedbackTimerRef.current = setTimeout(() => {
        feedbackTimerRef.current = null
        setCopied(false)
      }, COPY_FEEDBACK_MS)
    } catch {
      // Ignored after this display has unmounted.
      if (!mountedRef.current) return
      if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = null
      setCopied(false)
      setCopyFailed(true)
      announce(t("mfa.totp.copyFailed"))
    }
  }, [announce, normalizedSecret, t])

  return (
    <div className="flex flex-col gap-4 items-center text-center">
      <h3 className="text-lg font-semibold text-text-primary">{t("mfa.totp.scanHeading")}</h3>
      {label ? (
        <p className="text-sm text-(--text-secondary)">{t("mfa.totp.accountLabel", { label })}</p>
      ) : null}
      <div
        className="p-4 rounded-lg border border-border-subtle bg-surface min-h-56 flex items-center justify-center"
        role="img"
        aria-label={t("mfa.totp.qrAriaLabel")}
      >
        <Suspense
          fallback={
            <div
              aria-busy="true"
              className="w-48 h-48 animate-pulse motion-reduce:animate-none bg-(--border-subtle) rounded"
            />
          }
        >
          {/*
            QR codes require high-contrast colors for reliable scanning.
            These values are accessibility-compliant and scanner-tested.
          */}
          <QRCodeSVG
            value={otpauthUrl}
            size={QR_SIZE}
            includeMargin
            bgColor="#FFFFFF"
            fgColor="#0F172A"
          />
        </Suspense>
      </div>
      <div className="flex flex-row items-end gap-2 w-full max-w-xs">
        <div className="relative flex-1">
          <label
            htmlFor="totp-manual-code"
            className="mb-1 block px-1 text-xs font-medium text-text-secondary"
          >
            {t("mfa.totp.manualHeading")}
          </label>
          <input
            id="totp-manual-code"
            type="text"
            readOnly
            value={normalizedSecret}
            className="min-h-11 w-full px-3 py-1.5 text-sm rounded-lg border border-border-subtle bg-surface text-text-primary font-mono tracking-wider text-center select-all cursor-text"
          />
        </div>
        <div className="relative">
          <button
            type="button"
            onClick={() => void handleCopy()}
            onMouseEnter={() => setShowTooltip(true)}
            onMouseLeave={() => setShowTooltip(false)}
            onFocus={() => setShowTooltip(true)}
            onBlur={() => setShowTooltip(false)}
            aria-label={t("mfa.totp.copySecret") ?? ""}
            className={`
              inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg transition-colors
              ${copied ? "text-success-text hover:bg-success-bg" : "text-brand hover:bg-surface-hover"}
            `}
          >
            {copied ? (
              <Check className="w-5 h-5" aria-hidden="true" />
            ) : (
              <Copy className="w-5 h-5" aria-hidden="true" />
            )}
          </button>
          {showTooltip && (
            <div className="absolute bottom-full right-0 mb-2 px-2 py-1 text-xs text-inverse-text bg-text-primary rounded-md whitespace-nowrap pointer-events-none">
              {copied ? t("mfa.totp.copied") : t("mfa.totp.copySecret")}
            </div>
          )}
        </div>
      </div>
      {copyFailed && <p className="text-sm text-error-text">{t("mfa.totp.copyFailed")}</p>}
      <p className="text-sm text-(--text-secondary)">{t("mfa.totp.instructions")}</p>
    </div>
  )
}
