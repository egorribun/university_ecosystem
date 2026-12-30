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

export function createStory(payload: StoryCreatePayload) {
  return createStoryApiV1StoriesPost({ body: payload, throwOnError: true })
}

export const updateStory = (id: string, data: StoryUpdatePayload) =>
  updateStoryApiV1StoriesStoryIdPatch({
    path: { story_id: id },
    body: data,
    throwOnError: true,
  })

export const deleteStory = (id: string) =>
  deleteStoryApiV1StoriesStoryIdDelete({
    path: { story_id: id },
    throwOnError: true,
  })

export async function uploadStoryCover(file: File) {
  const { data } = await uploadStoryCoverApiV1StoriesUploadCoverPost({
    body: { file },
    throwOnError: true,
  })
  const raw = (data as { url?: unknown } | undefined)?.url
  const url = typeof raw === "string" ? raw.trim() : ""
  if (!url) throw new StoryCoverUploadError()
  return { url }
}
