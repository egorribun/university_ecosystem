import { useState, useRef, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Pencil as EditIcon, Save as SaveIcon, X as CloseIcon } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { cn } from "@/utils/cn"
import api from "@/api/client"
import { logError } from "@/app/logger"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"
import type { Event } from "@/types/Event"

interface EventAboutEditorProps {
  event: Event
  language: "en" | "ru"
  canEdit: boolean
  onUpdate: () => Promise<void>
  onError: (msg: string) => void
  onSuccess: (msg: string) => void
}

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
  const baseline = useMemo(
    () => (language === "en" ? (event.about_en ?? "") : (event.about ?? "")),
    [language, event.about_en, event.about]
  )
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

  const handleEdit = () => {
    setDraft(baseline)
    setEditing(true)
  }

  // The draft is only rendered while editing, and handleEdit re-seeds it from
  // the baseline, so cancelling only has to leave edit mode.
  const handleCancel = () => {
    setEditing(false)
  }

  const handleSave = async () => {
    const telemetryContext = captureActiveTelemetryContext()
    setSaving(true)
    try {
      const payloadKey = language === "en" ? "about_en" : "about"
      await telemetryContext.run(() =>
        api.patch(`/events/${event.id}`, { [payloadKey]: draft.trim() })
      )
      setEditing(false)
      onSuccess(t("events:detail.messages.aboutUpdated"))
      await telemetryContext.run(onUpdate)
      setTimeout(() => {
        const heading = sectionRef.current
        if (heading === null || heading.ownerDocument.activeElement !== heading.ownerDocument.body)
          return
        heading.focus()
      }, 0)
    } catch (err) {
      logError("[EventAboutEditor] Save failed:", err)
      onError(t("events:detail.messages.aboutUpdateFailed"))
    } finally {
      setSaving(false)
    }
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

      {editing ? (
        <div className="space-y-3">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={saving}
            rows={3}
            className={cn(inputClass, "min-h-(--min-h-textarea) resize-y")}
            aria-label={
              language === "en"
                ? t("events:detail.sections.about.fieldLabel_en")
                : t("events:detail.sections.about.fieldLabel")
            }
            placeholder={
              language === "en"
                ? t("events:detail.sections.about.fieldLabel_en")
                : t("events:detail.sections.about.fieldLabel")
            }
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="solid"
              size="sm"
              leadingIcon={<SaveIcon size={18} />}
              onClick={handleSave}
              disabled={saving || draft.trim() === baseline.trim()}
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
