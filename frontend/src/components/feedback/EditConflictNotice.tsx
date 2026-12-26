import { useEffect, useId, useRef } from "react"
import { useTranslation } from "react-i18next"

import SmartImage from "@/components/media/SmartImage"
import { Button } from "@/components/ui/Button"
import type { EditConflictState } from "@/hooks/useEditConflict"

/** One field of the new version, as the form that shows it would. */
export type ConflictField = {
  label: string
  value: string
  /** The value differs from what the form opened with. */
  changed: boolean
  image?: boolean
}

type EditConflictNoticeProps<Latest> = {
  conflict: Exclude<EditConflictState<Latest>, { status: "none" }>
  /** The fields of the new version, once it is loaded. */
  describe: (latest: Latest) => ConflictField[]
  /** A save is running. */
  busy: boolean
  /** Disables saving over the new version while form input is invalid. */
  saveDisabled?: boolean
  onShow: () => void
  /** Both receive the version the person has just seen. */
  onUseLatest: (latest: Latest) => void
  onSaveAnyway: (latest: Latest) => void
}

export function EditConflictNotice<Latest>({
  conflict,
  describe,
  busy,
  saveDisabled,
  onShow,
  onUseLatest,
  onSaveAnyway,
}: EditConflictNoticeProps<Latest>) {
  const { t } = useTranslation("common")
  const titleId = useId()
  const sectionRef = useRef<HTMLElement>(null)
  const latestRef = useRef<HTMLHeadingElement>(null)
  const step =
    conflict.status === "loading" || conflict.status === "failed" ? "refused" : conflict.status

  // The control that had focus is disabled or gone at each step: move focus to
  // what has to be read next.
  useEffect(() => {
    const target = step === "shown" ? latestRef.current : sectionRef.current
    target!.focus()
  }, [step])

  if (conflict.status === "replaced") {
    return (
      <section ref={sectionRef} tabIndex={-1} className="rounded-xs focus-ring-premium">
        <p role="status" className="text-sm text-text-secondary">
          {t("editConflict.replaced")}
        </p>
      </section>
    )
  }

  const fields = conflict.status === "shown" ? describe(conflict.latest) : []

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-labelledby={titleId}
      className="space-y-3 rounded-xs border border-warning-text/[calc(var(--opacity-medium)*100%)] bg-warning-bg/[calc(var(--opacity-subtle)*100%)] p-4 text-left text-text-primary focus-ring-premium"
    >
      <div role="alert" className="space-y-1">
        <p id={titleId} className="font-semibold">
          {t("editConflict.title")}
        </p>
        <p className="text-sm">{t("editConflict.message")}</p>
        {conflict.status === "failed" ? (
          <p className="text-sm font-medium text-(--error-text)">{t("editConflict.loadFailed")}</p>
        ) : null}
      </div>
      {conflict.status === "shown" ? (
        <>
          <h3 ref={latestRef} tabIndex={-1} className="font-semibold focus-ring-premium">
            {t("editConflict.latestTitle")}
          </h3>
          {fields.some((field) => field.changed) ? null : (
            <p className="text-sm">{t("editConflict.unchanged")}</p>
          )}
          <dl className="space-y-2 text-sm">
            {fields
              .filter((field) => field.value || field.changed)
              .map((field) => (
                <div key={field.label}>
                  <dt className="font-medium text-text-secondary">
                    {field.label}
                    {field.changed ? (
                      <span className="ml-2 font-semibold text-warning-text">
                        ({t("editConflict.changedMark")})
                      </span>
                    ) : null}
                  </dt>
                  <dd className="whitespace-pre-wrap break-words">
                    {!field.value ? (
                      t("editConflict.empty")
                    ) : field.image ? (
                      // Stored paths load through the image proxy, as the form's preview does.
                      <SmartImage
                        srcRaw={field.value}
                        alt={t("editConflict.imageAlt")}
                        className="mt-1 max-h-32 rounded-lg border border-border-subtle"
                      />
                    ) : (
                      field.value
                    )}
                  </dd>
                </div>
              ))}
          </dl>
          <p className="text-sm">{t("editConflict.saveHint")}</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button
              type="button"
              variant="outline"
              onClick={() => onUseLatest(conflict.latest)}
              disabled={busy}
            >
              {t("editConflict.useLatest")}
            </Button>
            <Button
              type="button"
              onClick={() => onSaveAnyway(conflict.latest)}
              disabled={saveDisabled}
              loading={busy}
            >
              {t("editConflict.saveAnyway")}
            </Button>
          </div>
        </>
      ) : (
        <Button
          type="button"
          variant="outline"
          onClick={onShow}
          loading={conflict.status === "loading"}
        >
          {t("editConflict.show")}
        </Button>
      )}
    </section>
  )
}
