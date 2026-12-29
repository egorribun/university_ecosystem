import "@/api/client"
import {
  createStoryApiV1StoriesPost,
  deleteStoryApiV1StoriesStoryIdDelete,
  updateStoryApiV1StoriesStoryIdPatch,
  uploadStoryCoverApiV1StoriesUploadCoverPost,
} from "@/api/generated"
import type { StoryCreate, StoryUpdate } from "@/api/generated"

export type StoryCreatePayload = StoryCreate
export type StoryUpdatePayload = StoryUpdate

export class StoryCoverUploadError extends Error {
  override readonly name = "StoryCoverUploadError"

  constructor() {
    super("Upload failed")
  }
}

type StoryRequestOptions = { signal?: AbortSignal }

export function createStory(payload: StoryCreatePayload, options?: StoryRequestOptions) {
  return createStoryApiV1StoriesPost({
    body: payload,
    ...(options?.signal ? { signal: options.signal } : {}),
    throwOnError: true,
  })
}

export const updateStory = (id: string, data: StoryUpdatePayload, options?: StoryRequestOptions) =>
  updateStoryApiV1StoriesStoryIdPatch({
    path: { story_id: id },
    body: data,
    ...(options?.signal ? { signal: options.signal } : {}),
    throwOnError: true,
  })

export const deleteStory = (id: string, options?: StoryRequestOptions) =>
  deleteStoryApiV1StoriesStoryIdDelete({
    path: { story_id: id },
    ...(options?.signal ? { signal: options.signal } : {}),
    throwOnError: true,
  })

export async function uploadStoryCover(file: File, options?: StoryRequestOptions) {
  const { data } = await uploadStoryCoverApiV1StoriesUploadCoverPost({
    body: { file },
    ...(options?.signal ? { signal: options.signal } : {}),
    throwOnError: true,
  })
  if (!data) throw new StoryCoverUploadError()
  return data
}
