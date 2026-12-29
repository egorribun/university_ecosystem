import { valibotResolver } from "@hookform/resolvers/valibot"
import type { Resolver } from "react-hook-form"
import * as v from "valibot"

import {
  isImageUploadNonEmpty,
  isImageUploadSize,
  isImageUploadType,
  readImageUploadHeader,
} from "@/constants/uploads"

/** Mirrors the backend `_NewsInput` bounds in `app/schemas/news.py`. */
export const NEWS_TITLE_MAX_LENGTH = 512
export const NEWS_CONTENT_MAX_LENGTH = 50_000

export const newsFormSchema = v.object({
  title: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1, "news:form.validation.titleRequired"),
    v.maxLength(NEWS_TITLE_MAX_LENGTH, "news:form.validation.titleMaxLength")
  ),
  content: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1, "news:form.validation.contentRequired"),
    v.maxLength(NEWS_CONTENT_MAX_LENGTH, "news:form.validation.contentMaxLength")
  ),
  title_en: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(NEWS_TITLE_MAX_LENGTH, "news:form.validation.titleEnMaxLength")
    )
  ),
  content_en: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(NEWS_CONTENT_MAX_LENGTH, "news:form.validation.contentEnMaxLength")
    )
  ),
  image: v.nullable(
    v.optional(
      v.pipe(
        v.instance(File),
        v.check(isImageUploadNonEmpty, "common:errors.emptyFile"),
        v.check(isImageUploadType, "news:form.validation.imageFormats"),
        v.check(isImageUploadSize, "news:form.validation.imageMaxSize")
      )
    )
  ),
})

export type NewsFormValues = v.InferInput<typeof newsFormSchema>

const baseNewsFormResolver = valibotResolver(newsFormSchema)

export const newsFormResolver: Resolver<NewsFormValues> = async (values, context, options) => {
  const result = await baseNewsFormResolver(values, context, options)
  if (
    values.image instanceof File &&
    isImageUploadNonEmpty(values.image) &&
    isImageUploadType(values.image) &&
    !(await readImageUploadHeader(values.image))
  ) {
    return {
      values: {},
      errors: {
        ...result.errors,
        image: { type: "check", message: "news:form.validation.imageFormats" },
      },
    }
  }
  return result
}
