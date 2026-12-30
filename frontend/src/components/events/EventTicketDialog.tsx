import { useId } from "react"
import { useTranslation } from "react-i18next"
import { QRCodeSVG } from "qrcode.react"

import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import { Button } from "@/components/ui/Button"
import { isMissingEventTicket, useEventTicketQuery } from "@/api/hooks/eventTicket"

type EventTicketDialogProps = {
  open: boolean
  onClose: () => void
  eventId: string
  eventTitle: string
}

const TRANSLATION_NAMESPACES = ["events", "common"] as const
const QR_SIZE = 232

/**
 * The attendee's check-in ticket: a QR code the organizer scans and the same
 * registration's short code for manual entry. Loaded on demand with its QR
 * renderer, so neither reaches the initial bundle.
 */
export function EventTicketDialog({ open, onClose, eventId, eventTitle }: EventTicketDialogProps) {
  const { t } = useTranslation(TRANSLATION_NAMESPACES)
  const titleId = useId()
  const descriptionId = useId()
  const ticket = useEventTicketQuery(eventId, { enabled: open })

  const failure = ticket.isError
    ? isMissingEventTicket(ticket.error)
      ? t("events:ticket.notRegistered")
      : t("events:ticket.loadFailed")
    : null

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="xs"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descriptionId}
    >
      <DialogTitle id={titleId}>{t("events:ticket.title")}</DialogTitle>
      <DialogContent className="flex flex-col items-center gap-4 text-center">
        <p className="m-0 text-sm font-medium text-text-primary">{eventTitle}</p>
        <p id={descriptionId} className="m-0 text-sm text-text-secondary">
          {t("events:ticket.description")}
        </p>

        {ticket.data ? (
          <>
            <div
              role="img"
              aria-label={t("events:ticket.qrLabel")}
              // Scanners need dark modules on a light field in either theme.
              className="max-w-full rounded-md border border-border-subtle bg-white p-3"
            >
              <QRCodeSVG
                value={ticket.data.qr_token}
                size={QR_SIZE}
                level="M"
                aria-hidden="true"
                className="block h-auto max-w-full"
              />
            </div>
            <dl className="m-0 flex flex-col items-center gap-1">
              <dt className="text-xs font-medium text-text-secondary">
                {t("events:ticket.codeLabel")}
              </dt>
              <dd
                translate="no"
                className="m-0 select-all font-mono text-2xl font-semibold tracking-widest text-text-primary tabular-nums"
              >
                {ticket.data.short_code}
              </dd>
            </dl>
            <p className="m-0 text-xs text-text-secondary">{t("events:ticket.refreshHint")}</p>
          </>
        ) : failure ? (
          <div className="flex flex-col items-center gap-3">
            <p role="alert" className="m-0 text-sm text-error-text">
              {failure}
            </p>
            {!isMissingEventTicket(ticket.error) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void ticket.refetch()}
              >
                {t("common:statuses.tryAgain")}
              </Button>
            )}
          </div>
        ) : (
          <div
            role="status"
            aria-busy="true"
            className="flex w-full flex-col items-center gap-3 text-sm text-text-secondary"
          >
            <div
              aria-hidden="true"
              className="aspect-square w-full max-w-64 animate-pulse rounded-md border border-border-subtle bg-surface-hover"
            />
            <span>{t("events:ticket.loading")}</span>
          </div>
        )}
      </DialogContent>
      <DialogActions>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t("common:buttons.done")}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
