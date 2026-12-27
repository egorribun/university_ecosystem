import type { Event, EventEditDraft } from "@/types/Event"
import { formatEventDateInput } from "@/utils/eventDateTime"

/** What an event edit form holds, with the edit version it was filled from. */
export type EventFormDraft = EventEditDraft & { version?: string | null }

export function eventFormDraft(event: Partial<Event>): EventFormDraft {
  return {
    title: event.title ?? "",
    title_en: event.title_en ?? "",
    description: event.description ?? "",
    description_en: event.description_en ?? "",
    event_type: event.event_type ?? "",
    event_type_en: event.event_type_en ?? "",
    location: event.location ?? "",
    location_en: event.location_en ?? "",
    starts_at: event.starts_at ?? "",
    ends_at: event.ends_at ?? "",
    speaker: event.speaker ?? "",
    image_url: event.image_url ?? "",
    version: event.version,
  }
}

/**
 * The draft with its dates as the fields show them: an untouched instant and the
 * same wall time typed again are no change.
 */
export function draftAsShown<Draft extends EventEditDraft>(
  draft: Draft,
  timeZone: string | null
): Draft {
  return {
    ...draft,
    starts_at: formatEventDateInput(draft.starts_at, timeZone),
    ends_at: formatEventDateInput(draft.ends_at, timeZone),
  }
}
