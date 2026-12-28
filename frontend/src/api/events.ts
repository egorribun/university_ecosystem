import * as v from "valibot"
import "@/api/client"

import {
  createEventApiV1EventsPost,
  uploadEventImageApiV1EventsUploadImagePost,
} from "@/api/generated"
import type { EventCreate } from "@/api/generated"
import { ensureValidResponse } from "./validation"

export type CreateEventPayload = EventCreate

const uploadResponseSchema = v.object({ url: v.pipe(v.string(), v.trim(), v.minLength(1)) })

/** Create a campus event, throwing on non-2xx API responses. */
export const createEvent = async (payload: CreateEventPayload) => {
  const { data } = await createEventApiV1EventsPost({ body: payload, throwOnError: true })
  return data
}

/** Upload an event cover image, optionally cancellable via an AbortSignal. */
export const uploadEventImage = async (
  file: File,
  eventId?: string | number,
  signal?: AbortSignal
) => {
  const { data } = await uploadEventImageApiV1EventsUploadImagePost({
    body: { file, event_id: eventId ?? 0 },
    ...(signal ? { signal } : {}),
    throwOnError: true,
  })
  const parsed = ensureValidResponse(uploadResponseSchema, data, "POST /api/v1/events/upload_image")
  return parsed.url
}
