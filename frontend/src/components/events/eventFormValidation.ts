import * as v from "valibot"

import {
  eventDateErrorTranslationKey,
  resolveCampusEventDateRange,
  type EventDateErrorTranslationKey,
  type EventDateFieldError,
} from "@/utils/eventDateTime"

/** Server column bounds (`app/schemas/events.py`); the inputs stop typing at them. */
export const EVENT_TEXT_MAX_LENGTH = 512
export const EVENT_TYPE_MAX_LENGTH = 128

const EVENT_FORM_REQUIRED_FIELDS = ["title", "starts_at", "ends_at", "location"] as const
export type EventFormRequiredField = (typeof EVENT_FORM_REQUIRED_FIELDS)[number]

export type EventFormErrorKey =
  | "events:form.errors.titleRequired"
  | "events:form.errors.locationRequired"
  | EventDateErrorTranslationKey

export type EventFormErrors = Partial<Record<EventFormRequiredField, EventFormErrorKey>>

/** What the create and edit dialogs validate: required text plus the campus date range. */
export type EventFormInput = {
  /** Localized title, already resolved against its fallback language. */
  title: string
  /** Localized location, already resolved against its fallback language. */
  location: string
  starts_at: string
  ends_at: string
}

export type EventFormContext = {
  timeZone: string | null
  /** Saved instants: an untouched value keeps its exact instant (edit only). */
  originals?: { startsAt?: string | null; endsAt?: string | null }
}

export type EventFormValidation = {
  errors: EventFormErrors
  valid: boolean
  /** Serialized instants to submit; null while the matching field is invalid. */
  startsAt: string | null
  endsAt: string | null
}

/**
 * The value a localized required field submits: the active language's value,
 * else the other language's, never whitespace alone.
 */
export function normalizeLocalizedValue(
  primary: string | null | undefined,
  fallback: string | null | undefined
): string {
  return (primary ?? "").trim() || (fallback ?? "").trim()
}

const TITLE_REQUIRED = "events:form.errors.titleRequired"
const LOCATION_REQUIRED = "events:form.errors.locationRequired"

const ERROR_KEYS: ReadonlySet<string> = new Set<EventFormErrorKey>([
  TITLE_REQUIRED,
  LOCATION_REQUIRED,
  "events:form.errors.startRequired",
  "events:form.errors.endRequired",
  "events:form.errors.endsBeforeStarts",
  "events:form.errors.invalidDateTime",
  "events:form.errors.nonexistentCampusTime",
  "events:form.errors.ambiguousCampusTime",
  "events:form.errors.campusTimezoneUnavailable",
])

const REQUIRED_ERROR_KEYS: ReadonlySet<EventFormErrorKey> = new Set<EventFormErrorKey>([
  TITLE_REQUIRED,
  LOCATION_REQUIRED,
  "events:form.errors.startRequired",
  "events:form.errors.endRequired",
])

const isEventFormErrorKey = (value: string): value is EventFormErrorKey => ERROR_KEYS.has(value)

const isRequiredField = (value: unknown): value is EventFormRequiredField =>
  typeof value === "string" && (EVENT_FORM_REQUIRED_FIELDS as readonly string[]).includes(value)

/**
 * "Fill this in" errors wait until the person has left the field; every other
 * error (a wrong date order, a campus-time gap) is shown as soon as it exists.
 */
export const isRequiredFieldError = (key: EventFormErrorKey): boolean =>
  REQUIRED_ERROR_KEYS.has(key)

const requiredText = (message: EventFormErrorKey) =>
  v.pipe(v.string(), v.trim(), v.nonEmpty(message))

/** The date field's message; empty while the field has no date error. */
const dateFieldMessage = (error: EventDateFieldError | null, field: "start" | "end") =>
  error === null ? "" : eventDateErrorTranslationKey(error, field)

/** Keep the issues the dialogs show: one known message on one known field. */
const isFieldError = (
  entry: readonly [unknown, string]
): entry is readonly [EventFormRequiredField, EventFormErrorKey] =>
  isRequiredField(entry[0]) && isEventFormErrorKey(entry[1])

/** Valibot schema shared by the event create and edit dialogs. */
export function createEventFormSchema({ timeZone, originals }: EventFormContext) {
  const dates = (input: EventFormInput) =>
    resolveCampusEventDateRange(input.starts_at, input.ends_at, timeZone, originals)
  return v.pipe(
    v.object({
      title: requiredText(TITLE_REQUIRED),
      location: requiredText(LOCATION_REQUIRED),
      starts_at: v.string(),
      ends_at: v.string(),
    }),
    v.forward(
      v.check(
        (input) => dateFieldMessage(dates(input).startError, "start") === "",
        (issue) => dateFieldMessage(dates(issue.input).startError, "start")
      ),
      ["starts_at"]
    ),
    v.forward(
      v.check(
        (input) => dateFieldMessage(dates(input).endError, "end") === "",
        (issue) => dateFieldMessage(dates(issue.input).endError, "end")
      ),
      ["ends_at"]
    )
  )
}

/** Validate the dialog values and resolve the instants a valid form submits. */
export function validateEventForm(
  input: EventFormInput,
  context: EventFormContext
): EventFormValidation {
  const result = v.safeParse(createEventFormSchema(context), input)
  // The schema reports at most one issue per field, so the entries never collide.
  const errors: EventFormErrors = Object.fromEntries(
    (result.issues ?? [])
      .map((issue) => [v.getDotPath(issue), issue.message] as const)
      .filter(isFieldError)
  )
  const dates = resolveCampusEventDateRange(
    input.starts_at,
    input.ends_at,
    context.timeZone,
    context.originals
  )
  return {
    errors,
    valid: result.success,
    startsAt: dates.startsAt,
    endsAt: dates.endsAt,
  }
}
