import { useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"

import { AccordionSection, Alert, Button } from "@/components/settings"
import type { SetSnackbar } from "@/pages/settings/types"

const DOWNLOAD_FILE_NAME = "recovery-codes.txt"

interface RecoveryCodesSectionProps {
  setSnackbar: SetSnackbar
  /** Plain codes just generated; shown once and kept in memory only. */
  codes: string[] | null
  codesLeft: number
  busy: boolean
  identityPending: boolean
  error: string | null
  onGenerate: () => void
  onDismiss: () => void
}

function NewRecoveryCodes({
  codes,
  setSnackbar,
  onDismiss,
}: {
  codes: string[]
  setSnackbar: SetSnackbar
  onDismiss: () => void
}) {
  const { t } = useTranslation(["settings", "common"])
  const panelRef = useRef<HTMLDivElement>(null)

  // The button that asked for the codes is replaced by them: keep focus here.
  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"))
      setSnackbar({ text: t("settings:security.recovery.snackbar.copied"), severity: "success" })
    } catch {
      setSnackbar({ text: t("settings:security.recovery.snackbar.copyFailed"), severity: "error" })
    }
  }

  const handleDownload = () => {
    const url = URL.createObjectURL(new Blob([`${codes.join("\n")}\n`], { type: "text/plain" }))
    const link = document.createElement("a")
    link.href = url
    link.download = DOWNLOAD_FILE_NAME
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div
      ref={panelRef}
      role="group"
      tabIndex={-1}
      aria-label={t("settings:security.recovery.title")}
      className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface-raised p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
    >
      <Alert severity="warning">{t("settings:security.recovery.saveNow")}</Alert>
      <ul
        aria-label={t("settings:security.recovery.title")}
        className="grid grid-cols-1 gap-2 font-mono text-sm sm:grid-cols-2"
      >
        {codes.map((code) => (
          <li
            key={code}
            className="rounded-md border border-border-subtle bg-surface px-3 py-2 tracking-wider select-all"
          >
            {code}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button variant="outlined" size="small" onClick={() => void handleCopy()}>
          {t("settings:security.recovery.copy")}
        </Button>
        <Button variant="outlined" size="small" onClick={handleDownload}>
          {t("settings:security.recovery.download")}
        </Button>
        <Button variant="solid" size="small" onClick={onDismiss}>
          {t("common:buttons.done")}
        </Button>
      </div>
    </div>
  )
}

export function RecoveryCodesSection({
  setSnackbar,
  codes,
  codesLeft,
  busy,
  identityPending,
  error,
  onGenerate,
  onDismiss,
}: RecoveryCodesSectionProps) {
  const { t } = useTranslation(["settings"])

  return (
    <AccordionSection
      title={t("settings:security.recovery.title")}
      subtitle={t("settings:security.recovery.description")}
      disableExpansion={identityPending}
    >
      <div className="flex flex-col gap-4">
        {error && !codes ? <Alert severity="error">{error}</Alert> : null}
        {codes ? (
          <NewRecoveryCodes codes={codes} setSnackbar={setSnackbar} onDismiss={onDismiss} />
        ) : (
          <>
            <p className="text-sm text-text-secondary" data-testid="recovery-codes-left">
              {t("settings:security.recovery.left", { count: codesLeft })}
            </p>
            <p className="text-xs text-(--text-tertiary)">
              {t("settings:security.recovery.replacesOld")}
            </p>
            <Button
              variant="outlined"
              onClick={onGenerate}
              disabled={busy || identityPending}
              className="self-start"
            >
              {codesLeft > 0
                ? t("settings:security.recovery.regenerate")
                : t("settings:security.recovery.generate")}
            </Button>
          </>
        )}
      </div>
    </AccordionSection>
  )
}
