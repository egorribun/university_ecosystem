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

export const newsFormSchema = v.objectAsync({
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
  image: v.nullableAsync(
    v.optionalAsync(
      v.pipeAsync(
        v.instance(File),
        v.check(isImageUploadNonEmpty, "common:errors.emptyFile"),
        v.check(isImageUploadType, "news:form.validation.imageFormats"),
        v.checkAsync(readImageUploadHeader, "news:form.validation.imageFormats"),
        v.check(isImageUploadSize, "news:form.validation.imageMaxSize")
      )
    )
  ),
})

export type NewsFormValues = v.InferInput<typeof newsFormSchema>

export const newsFormResolver: Resolver<NewsFormValues> = valibotResolver(newsFormSchema)
