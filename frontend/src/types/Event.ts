import type { EventOut, EventUpdate } from "@/api/generated"

export type Event = EventOut

export type EventEditDraft = EventUpdate & {
  id?: string
}
