import { useState, useRef, useMemo, useCallback, useEffect } from "react"
import { useTranslation } from "react-i18next"
import { Pencil as EditIcon, Save as SaveIcon, X as CloseIcon } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { cn } from "@/utils/cn"
import api from "@/api/client"
import { logError } from "@/app/logger"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"
import type { Event } from "@/types/Event"
import { EditConflictNotice, type ConflictField } from "@/components/feedback/EditConflictNotice"
import { blocksSaving, useEditConflict } from "@/hooks/useEditConflict"
import { ifMatch, isEditConflict, rebaseOnto } from "@/utils/editConflict"

interface EventAboutEditorProps {
  event: Event
  language: "en" | "ru"
  canEdit: boolean
  onUpdate: () => Promise<void>
  onError: (msg: string) => void
  onSuccess: (msg: string) => void
}

type AboutText = { text: string; version?: string | null }

const aboutText = (event: Event, language: "en" | "ru") =>
  language === "en" ? (event.about_en ?? "") : (event.about ?? "")

const inputClass =
  "w-full rounded-lg border border-border-subtle bg-surface px-4 py-3 text-input text-text-primary transition-colors duration-fast focus:border-border-focus focus:outline-none focus-visible:ring-2 focus-visible:ring-brand placeholder:text-text-tertiary"

export function EventAboutEditor({
  event,
  language,
  canEdit,
  onUpdate,
  onError,
  onSuccess,
}: EventAboutEditorProps) {
  const { t } = useTranslation(["events", "common"])
  const [sessionEpoch, sessionGeneration, sessionCurrent] = useSessionIdentity()
  const sessionKey = JSON.stringify([sessionEpoch, sessionGeneration, sessionCurrent])
  const prevSessionKeyRef = useRef(sessionKey)
  const baseline = useMemo(() => aboutText(event, language), [language, event])
  // `description` is the event's short summary (also on its card) and `about`
  // the long text this section edits. The section shows each once: the summary
  // leads when it differs from the long text and stands in when there is none,
  // so the empty state appears only when the event has no description at all.
  const paragraphs = [...new Set([event.description?.trim(), baseline.trim()])].filter(Boolean)
  const [editing, setEditing] = useState(false)
  // Initialise the draft from the current localized value.  Editing still
  // refreshes it from `baseline`, but deriving the initial value avoids an
  // unreachable magic placeholder and keeps state safe for the first render.
  const [draft, setDraft] = useState(baseline)
  const [saving, setSaving] = useState(false)
  const sectionRef = useRef<HTMLHeadingElement | null>(null)
  const focusTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedRef = useRef<{
    eventId: string
    baseVersion: string | null | undefined
    nextVersion: string
    texts: Partial<Record<"en" | "ru", string>>
  } | null>(null)
  // What the textarea was filled from: the text and the version it was read at.
  const [opened, setOpened] = useState<AboutText>({ text: baseline, version: event.version })

  const loadLatest = useCallback(async (): Promise<AboutText> => {
    const { data } = await api.get<Event>(`/events/${event.id}`, { params: { lang: language } })
    return { text: aboutText(data, language), version: data.version }
  }, [event.id, language])
  const conflict = useEditConflict(loadLatest)
  const clearConflict = conflict.clear
  const [prevCanEdit, setPrevCanEdit] = useState(canEdit)
  const prevCanEditRef = useRef(canEdit)
  const canEditVersionRef = useRef(0)
  if (prevCanEdit !== canEdit) {
    setPrevCanEdit(canEdit)
    if (!canEdit) {
      setEditing(false)
      setSaving(false)
    }
  }
  useIsomorphicLayoutEffect(() => {
    if (prevCanEditRef.current === canEdit) return
    prevCanEditRef.current = canEdit
    canEditVersionRef.current += 1
    if (!canEdit) clearConflict()
  }, [canEdit, clearConflict])

  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return
    prevSessionKeyRef.current = sessionKey
    setSaving(false)
    setEditing(false)
    clearConflict()
  }, [sessionKey, clearConflict])

  useEffect(
    () => () => {
      if (focusTimeoutRef.current !== null) {
        clearTimeout(focusTimeoutRef.current)
        focusTimeoutRef.current = null
      }
    },
    []
  )

  // What this editor saved while the page still shows the version from before.
  const savedSinceRefresh = () => {
    const saved = savedRef.current
    return saved?.eventId === event.id && saved.baseVersion === event.version ? saved : null
  }

  const handleEdit = () => {
    const saved = savedSinceRefresh()
    const next = {
      text: saved?.texts[language] ?? baseline,
      version: saved ? saved.nextVersion : event.version,
    }
    setDraft(next.text)
    setOpened(next)
    conflict.clear()
    setEditing(true)
  }

  // The draft is only rendered while editing, and handleEdit re-seeds it from
  // the baseline, so cancelling only has to leave edit mode.
  const handleCancel = () => {
    conflict.clear()
    setEditing(false)
  }

  const save = async (text: string, version: string | null | undefined) => {
    const startCanEditVersion = canEditVersionRef.current
    const isSessionCurrent = captureSessionEpoch()
    const isActive = () => isSessionCurrent() && canEditVersionRef.current === startCanEditVersion
    const telemetryContext = captureActiveTelemetryContext()
    setSaving(true)
    try {
      const payloadKey = language === "en" ? "about_en" : "about"
      const response = await telemetryContext.run(() =>
        api.patch<Partial<Event>>(
          `/events/${event.id}`,
          { [payloadKey]: text.trim() },
          { headers: ifMatch(version) }
        )
      )
      if (!isActive()) return
      if (typeof response?.data?.version === "string" && response.data.version.length > 0) {
        savedRef.current = {
          eventId: event.id,
          baseVersion: event.version,
          nextVersion: response.data.version,
          texts: { ...savedSinceRefresh()?.texts, [language]: text.trim() },
        }
      }
      setEditing(false)
      onSuccess(t("events:detail.messages.aboutUpdated"))
      await telemetryContext.run(onUpdate)
      if (!isActive()) return
      focusTimeoutRef.current = setTimeout(() => {
        focusTimeoutRef.current = null
        const heading = sectionRef.current
        if (heading === null || heading.ownerDocument.activeElement !== heading.ownerDocument.body)
          return
        if (!isActive()) return
        heading.focus()
      }, 0)
    } catch (err) {
      if (!isActive()) return
      logError("[EventAboutEditor] Save failed:", err)
      if (isEditConflict(err)) conflict.report(version)
      else onError(t("events:detail.messages.aboutUpdateFailed"))
    } finally {
      if (isActive()) setSaving(false)
    }
  }

  const fieldLabel =
    language === "en"
      ? t("events:detail.sections.about.fieldLabel_en")
      : t("events:detail.sections.about.fieldLabel")

  const describeLatest = (latest: AboutText): ConflictField[] => [
    { label: fieldLabel, value: latest.text, changed: latest.text !== opened.text },
  ]

  const takeLatest = (latest: AboutText) => {
    setDraft(latest.text)
    setOpened(latest)
    conflict.accept()
  }

  const saveOverLatest = (latest: AboutText) => {
    const { text } = rebaseOnto({ text: draft }, { text: opened.text }, { text: latest.text })
    setDraft(text)
    setOpened(latest)
    conflict.clear()
    void save(text, latest.version)
  }

  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <h2
          id="event-about-heading"
          ref={sectionRef}
          tabIndex={-1}
          className="text-fluid-h2 font-semibold text-text-primary"
        >
          {t("events:detail.sections.about.title")}
        </h2>
        {canEdit && !editing && (
          <button
            type="button"
            aria-label={t("events:detail.sections.about.editAria")}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full p-1 text-(--text-secondary) transition-colors hover:text-(--primary-main)"
            onClick={handleEdit}
          >
            <EditIcon size={20} />
          </button>
        )}
      </div>

      {canEdit && editing ? (
        <div className="space-y-3">
          {conflict.state.status !== "none" ? (
            <EditConflictNotice
              conflict={conflict.state}
              describe={describeLatest}
              busy={saving}
              onShow={() => void conflict.show()}
              onUseLatest={takeLatest}
              onSaveAnyway={saveOverLatest}
            />
          ) : null}
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={saving}
            rows={3}
            className={cn(inputClass, "min-h-(--min-h-textarea) resize-y")}
            aria-label={fieldLabel}
            placeholder={fieldLabel}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="solid"
              size="sm"
              leadingIcon={<SaveIcon size={18} />}
              onClick={() => void save(draft, opened.version)}
              disabled={
                saving || draft.trim() === opened.text.trim() || blocksSaving(conflict.state)
              }
            >
              {saving ? t("events:detail.sections.about.savePending") : t("common:buttons.save")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              leadingIcon={<CloseIcon size={18} />}
              onClick={handleCancel}
              disabled={saving}
            >
              {t("common:buttons.cancel")}
            </Button>
          </div>
        </div>
      ) : paragraphs.length > 0 ? (
        <div className="space-y-4">
          {paragraphs.map((text) => (
            <p key={text} className="whitespace-pre-line text-lg leading-relaxed text-text-primary">
              {text}
            </p>
          ))}
        </div>
      ) : (
        <p className="whitespace-pre-line text-lg leading-relaxed text-(--text-secondary)">
          {t("events:detail.sections.about.empty")}
        </p>
      )}
    </div>
  )
}
