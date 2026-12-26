import { useState } from "react"
import { useTranslation } from "react-i18next"

import { ConfirmDialog } from "@/components/ui/ConfirmDialog"

interface DiscardConfirmationOptions {
  /** The form is on screen. */
  open: boolean
  /** Something in the form differs from what it opened with. */
  dirty: boolean
  /** The dialog may not be closed now: a save it has to wait for is running. */
  locked?: boolean
  onClose: () => void
}

/**
 * Asks before a form dialog throws away what was typed. `requestClose` answers
 * Escape, a click outside and Cancel; `confirmation` is rendered beside the
 * dialog, never inside it. While the question is up, closing means "keep editing".
 */
export function useDiscardConfirmation({
  open,
  dirty,
  locked = false,
  onClose,
}: DiscardConfirmationOptions) {
  const { t } = useTranslation("common")
  const [asking, setAsking] = useState(false)
  // A form closed from outside takes its question along.
  if (asking && !open) setAsking(false)

  const keepEditing = () => setAsking(false)
  const requestClose = () => {
    if (locked) return
    if (asking) keepEditing()
    else if (dirty) setAsking(true)
    else onClose()
  }

  const confirmation = (
    <ConfirmDialog
      open={asking}
      title={t("common:dialogs.unsavedChanges.title")}
      message={t("common:dialogs.unsavedChanges.description")}
      confirmText={t("common:buttons.discardChanges")}
      cancelText={t("common:buttons.keepEditing")}
      onConfirm={() => {
        setAsking(false)
        onClose()
      }}
      onCancel={keepEditing}
    />
  )

  return { requestClose, confirmation }
}
