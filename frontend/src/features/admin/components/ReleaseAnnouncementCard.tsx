import { useId, useRef, useState, type ChangeEvent, type FormEvent } from "react"
import { useMutation } from "@tanstack/react-query"
import { isAxiosError } from "axios"
import { useTranslation } from "react-i18next"
import { Megaphone } from "lucide-react"

import {
  announcePlatformRelease,
  isReleaseVersion,
  type ReleaseAnnouncementResult,
} from "@/api/notifications"
import { Alert, Button, SectionCard, StatusMessage, TextField } from "@/components/settings"

type Translate = ReturnType<typeof useTranslation>["t"]

function releaseErrorMessage(error: unknown, t: Translate): string {
  if (isAxiosError(error)) {
    if (error.response?.status === 429) return t("admin:notifications.release.rateLimited")
    const detail = (error.response?.data as { detail?: unknown } | undefined)?.detail
    if (typeof detail === "string" && detail) return detail
    if (detail && typeof detail === "object") {
      const message = (detail as { message?: unknown }).message
      if (typeof message === "string" && message) return message
    }
  }
  return t("admin:notifications.release.error")
}

function releaseOutcome(result: ReleaseAnnouncementResult, t: Translate): string {
  if (!result.already_announced) {
    return t("admin:notifications.release.sent", {
      version: result.version,
      count: result.created,
    })
  }
  if (result.created > 0) {
    return t("admin:notifications.release.caughtUp", {
      version: result.version,
      count: result.created,
    })
  }
  return t("admin:notifications.release.alreadyAnnounced", { version: result.version })
}

/** Admin form announcing a released platform version (topic system.release). */
export function ReleaseAnnouncementCard() {
  const { t } = useTranslation(["admin"])
  const headingId = useId()
  const [version, setVersion] = useState("")
  const [notesRu, setNotesRu] = useState("")
  const [notesEn, setNotesEn] = useState("")
  const [touched, setTouched] = useState(false)

  const inFlightRef = useRef(false)
  const mutation = useMutation({
    mutationFn: announcePlatformRelease,
    onSettled: () => {
      inFlightRef.current = false
    },
  })

  const trimmedVersion = version.trim()
  const versionValid = isReleaseVersion(trimmedVersion)
  const showVersionError = touched && !versionValid

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setTouched(true)
    // The button disables after render; this ref also blocks duplicate submits before that render.
    if (!versionValid || inFlightRef.current) return
    inFlightRef.current = true
    mutation.mutate({ version: trimmedVersion, notesRu, notesEn })
  }

  // Editing the form dismisses the previous outcome (a no-op while idle).
  const resetFeedback = () => mutation.reset()

  return (
    <SectionCard>
      <form onSubmit={handleSubmit} aria-labelledby={headingId} noValidate>
        <h2
          id={headingId}
          className="mb-1 text-base font-semibold tracking-tight text-text-primary"
        >
          {t("admin:notifications.release.title")}
        </h2>
        <p className="mb-6 text-sm text-text-secondary">
          {t("admin:notifications.release.description")}
        </p>

        <div className="flex flex-col gap-4">
          <TextField
            label={t("admin:notifications.release.versionLabel")}
            value={version}
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              setVersion(event.target.value)
              resetFeedback()
            }}
            onBlur={() => setTouched(true)}
            error={showVersionError}
            helperText={
              showVersionError
                ? t("admin:notifications.release.invalidVersion")
                : t("admin:notifications.release.versionHelper")
            }
            disabled={mutation.isPending}
            autoComplete="off"
            required
            // Fills its column on phones and the capped width above.
            fullWidth
            className="sm:max-w-(--min-w-filter)"
          />
          <TextField
            label={t("admin:notifications.release.notesRuLabel")}
            value={notesRu}
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              setNotesRu(event.target.value)
              resetFeedback()
            }}
            multiline
            rows={3}
            maxLength={2000}
            disabled={mutation.isPending}
            fullWidth
          />
          <TextField
            label={t("admin:notifications.release.notesEnLabel")}
            value={notesEn}
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              setNotesEn(event.target.value)
              resetFeedback()
            }}
            multiline
            rows={3}
            maxLength={2000}
            disabled={mutation.isPending}
            fullWidth
          />
          <div>
            <Button
              type="submit"
              disabled={mutation.isPending}
              startIcon={<Megaphone className="h-4 w-4" aria-hidden="true" />}
            >
              {t("admin:notifications.release.submit")}
            </Button>
          </div>
        </div>

        <StatusMessage
          message={mutation.isSuccess ? releaseOutcome(mutation.data, t) : null}
          severity={mutation.data?.already_announced ? "info" : "success"}
          className="mt-4"
        />
        {mutation.isError && (
          <Alert severity="error" className="mt-4">
            {releaseErrorMessage(mutation.error, t)}
          </Alert>
        )}
      </form>
    </SectionCard>
  )
}
