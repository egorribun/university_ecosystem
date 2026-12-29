import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { useLeaveGuard } from "./useLeaveGuard"

interface DiscardConfirmationOptions {
  /** The form is on screen. */
  open: boolean
  /** Something in the form differs from what it opened with. */
  dirty: boolean
  /** A save made from this form is running: closing waits for it, nothing is asked. */
  saving?: boolean
  /** A close or a page leave was asked for while saving. */
  onCloseWhileSaving?: () => void
  onClose: () => void
}

/**
 * Asks before a form dialog throws away what was typed. `requestClose` answers
 * Escape, a click outside and Cancel; `confirmation` is rendered beside the
 * dialog, never inside it, and before it when the form can close while the
 * question is up. While the question is up, closing means "keep editing".
 */
export function useDiscardConfirmation({
  open,
  dirty,
  saving = false,
  onCloseWhileSaving,
  onClose,
}: DiscardConfirmationOptions) {
  const { t } = useTranslation("common")
  const [asking, setAsking] = useState(false)
  // A form closed from outside or locked by a running save takes its question along.
  if (asking && (!open || saving)) setAsking(false)

  const { proceed, cancel } = useLeaveGuard({
    active: open && (dirty || saving),
    // While saving, a leave is dropped without a word: the form stays for the
    // answer, so that a save that fails still has the text.
    onBlock: () => {
      if (!saving) {
        setAsking(true)
        return
      }
      cancel()
      onCloseWhileSaving?.()
    },
  })

  // The form is closed only after the question is gone. Closed in one step, the
  // question's focus trap would cancel the form's return of focus to its opener.
  const askingRef = useRef(false)
  const discardedRef = useRef(false)
  useEffect(() => {
    askingRef.current = asking
    if (!open || saving) {
      cancel()
      discardedRef.current = false
      return
    }
    if (asking || !discardedRef.current) return
    discardedRef.current = false
    onClose()
    proceed()
  }, [asking, cancel, onClose, open, proceed, saving])

  const keepEditing = () => {
    cancel()
    setAsking(false)
  }
  const requestClose = () => {
    if (saving) onCloseWhileSaving?.()
    else if (asking) keepEditing()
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
        if (!askingRef.current) return
        discardedRef.current = true
        setAsking(false)
      }}
      onCancel={keepEditing}
    />
  )

  return { requestClose, confirmation, asking }
}
