import * as v from "valibot"
import { describe, expect, it, vi } from "vitest"

import { MAX_IMAGE_UPLOAD_BYTES } from "@/constants/uploads"
import { newsFormResolver, newsFormSchema, type NewsFormValues } from "@/features/news/schema"
import { newsSearchSchema } from "@/features/news/searchSchema"

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
])
const oversizedBytes = (header: Uint8Array) => {
  const bytes = new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)
  bytes.set(header)
  return bytes
}
const emptyJpeg = () => new File([], "empty.jpg", { type: "image/jpeg" })
const fakeHeicAsJpeg = () => new File([HEIC_BYTES], "photo.jpg", { type: "image/jpeg" })
const resolveOptions = { fields: {}, shouldUseNativeValidation: false } as const

const validForm = (overrides: Record<string, unknown> = {}) => ({
  title: "Campus update",
  content: "A short announcement",
  title_en: "",
  content_en: "",
  image: null,
  ...overrides,
})

describe("news public schemas", () => {
  describe("news form values", () => {
    it("trims submitted text and accepts the documented maximum lengths", async () => {
      const parsed = await v.parseAsync(
        newsFormSchema,
        validForm({
          title: `  ${"t".repeat(512)}  `,
          content: ` ${"c".repeat(50_000)} `,
          title_en: "  English title  ",
          content_en: " English content ",
        })
      )

      expect(parsed.title).toBe("t".repeat(512))
      expect(parsed.content).toBe("c".repeat(50_000))
      expect(parsed.title_en).toBe("English title")
      expect(parsed.content_en).toBe("English content")
    })

    it("preserves optional English fields when omitted, undefined, empty, or whitespace", async () => {
      const omitted = await v.parseAsync(newsFormSchema, {
        title: "Campus update",
        content: "A short announcement",
        image: null,
      })
      expect(omitted).not.toHaveProperty("title_en")
      expect(omitted).not.toHaveProperty("content_en")

      const undefinedFields = await v.parseAsync(
        newsFormSchema,
        validForm({ title_en: undefined, content_en: undefined })
      )
      expect(undefinedFields.title_en).toBeUndefined()
      expect(undefinedFields.content_en).toBeUndefined()

      const emptyAndWhitespace = await v.parseAsync(
        newsFormSchema,
        validForm({ title_en: "", content_en: "   " })
      )
      expect(emptyAndWhitespace.title_en).toBe("")
      expect(emptyAndWhitespace.content_en).toBe("")
    })

    it.each([
      {
        field: "title_en" as const,
        max: 512,
        message: "news:form.validation.titleEnMaxLength",
      },
      {
        field: "content_en" as const,
        max: 50_000,
        message: "news:form.validation.contentEnMaxLength",
      },
    ])("preserves the $field length boundary", async ({ field, max, message }) => {
      const atLimit = await v.parseAsync(
        newsFormSchema,
        validForm({ [field]: `${"x".repeat(max)} ` })
      )
      expect(atLimit[field]).toBe("x".repeat(max))

      const overLimit = await v.safeParseAsync(
        newsFormSchema,
        validForm({ [field]: "x".repeat(max + 1) })
      )
      expect(overLimit.success).toBe(false)
      if (overLimit.success) return
      expect(overLimit.issues.map((issue) => issue.message)).toContain(message)
    })

    it.each(["title_en", "content_en"] as const)(
      "rejects null for optional $field text",
      async (field) => {
        expect((await v.safeParseAsync(newsFormSchema, validForm({ [field]: null }))).success).toBe(
          false
        )
      }
    )

    it("accepts news longer than the old 100/3000 UI caps up to the backend limits", async () => {
      // Regression: news created via API/seed with a 3001+ character body or a
      // 101+ character title could not be re-saved from the edit dialog.
      const result = await v.safeParseAsync(
        newsFormSchema,
        validForm({
          title: "t".repeat(101),
          content: "c".repeat(3001),
          title_en: "e".repeat(512),
          content_en: "x".repeat(50_000),
        })
      )

      expect(result.success).toBe(true)
    })

    it("reports the title and content limits when input exceeds them", async () => {
      const result = await v.safeParseAsync(
        newsFormSchema,
        validForm({ title: "t".repeat(513), content: "c".repeat(50_001) })
      )

      expect(result.success).toBe(false)
      if (result.success) return

      expect(result.issues.map((issue) => issue.message)).toEqual(
        expect.arrayContaining([
          "news:form.validation.titleMaxLength",
          "news:form.validation.contentMaxLength",
        ])
      )
    })

    it.each([
      ["image/jpeg", JPEG_BYTES],
      ["image/png", PNG_BYTES],
      ["image/webp", WEBP_BYTES],
    ] as const)("accepts supported image type %s", async (type, bytes) => {
      const result = await v.safeParseAsync(
        newsFormSchema,
        validForm({ image: new File([bytes], "cover", { type }) })
      )

      expect(result.success).toBe(true)
    })

    it("allows the image-size limit and rejects the first byte above it", async () => {
      const atLimitBytes = new Uint8Array(MAX_IMAGE_UPLOAD_BYTES)
      atLimitBytes.set(PNG_BYTES)
      const atLimit = await v.safeParseAsync(
        newsFormSchema,
        validForm({
          image: new File([atLimitBytes], "cover.png", {
            type: "image/png",
          }),
        })
      )
      expect(atLimit.success).toBe(true)

      const overLimit = await v.safeParseAsync(
        newsFormSchema,
        validForm({
          image: new File([oversizedBytes(PNG_BYTES)], "cover.png", {
            type: "image/png",
          }),
        })
      )

      expect(overLimit.success).toBe(false)
      if (overLimit.success) return
      expect(overLimit.issues.map((issue) => issue.message)).toContain(
        "news:form.validation.imageMaxSize"
      )
    })

    it("reports the format error before the size error when an image is unsupported and too large", async () => {
      const result = await v.safeParseAsync(
        newsFormSchema,
        validForm({
          image: new File([new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)], "cover.gif", {
            type: "image/gif",
          }),
        })
      )

      expect(result.success).toBe(false)
      if (result.success) return
      expect(result.issues[0]?.message).toBe("news:form.validation.imageFormats")
    })

    it("rejects an empty image file", async () => {
      const result = await v.safeParseAsync(newsFormSchema, validForm({ image: emptyJpeg() }))

      expect(result.success).toBe(false)
      if (result.success) return
      expect(result.issues[0]?.message).toBe("common:errors.emptyFile")
    })

    it("rejects a renamed non-image file through the schema header check", async () => {
      const result = await v.safeParseAsync(newsFormSchema, validForm({ image: fakeHeicAsJpeg() }))

      expect(result.success).toBe(false)
      if (result.success) return
      expect(result.issues[0]?.message).toBe("news:form.validation.imageFormats")
    })

    it("reports the image format error before the size error when a huge file has an invalid header", async () => {
      const result = await v.safeParseAsync(
        newsFormSchema,
        validForm({
          image: new File([oversizedBytes(HEIC_BYTES)], "big.jpg", { type: "image/jpeg" }),
        }),
        { abortPipeEarly: true }
      )

      expect(result.success).toBe(false)
      if (result.success) return
      expect(result.issues[0]?.message).toBe("news:form.validation.imageFormats")
    })
  })

  describe("news form resolver", () => {
    it.each([
      ["image/jpeg", JPEG_BYTES, "cover.jpg"],
      ["image/png", PNG_BYTES, "cover.png"],
      ["image/webp", WEBP_BYTES, "cover.webp"],
    ] as const)("accepts a valid %s image", async (type, bytes, name) => {
      const file = new File([bytes], name, { type })
      const result = await newsFormResolver(
        validForm({ image: file }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors).toEqual({})
    })

    it("accepts a null image without errors", async () => {
      const result = await newsFormResolver(
        validForm({ image: null }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors).toEqual({})
    })

    it("rejects a HEIC file renamed to .jpg", async () => {
      const result = await newsFormResolver(
        validForm({ image: fakeHeicAsJpeg() }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors.image?.message).toBe("news:form.validation.imageFormats")
    })

    it("reports format before size for an oversized HEIC file renamed to .jpg", async () => {
      const file = new File([oversizedBytes(HEIC_BYTES)], "big.jpg", { type: "image/jpeg" })
      const result = await newsFormResolver(
        validForm({ image: file }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors.image?.message).toBe("news:form.validation.imageFormats")
    })

    it("reports max size for an oversized valid PNG", async () => {
      const file = new File([oversizedBytes(PNG_BYTES)], "big.png", { type: "image/png" })
      const result = await newsFormResolver(
        validForm({ image: file }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors.image?.message).toBe("news:form.validation.imageMaxSize")
    })

    it("reports empty file without reading header bytes", async () => {
      const file = emptyJpeg()
      const sliceSpy = vi.spyOn(file, "slice")
      const result = await newsFormResolver(
        validForm({ image: file }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors.image?.message).toBe("common:errors.emptyFile")
      expect(sliceSpy).not.toHaveBeenCalled()
    })

    it("accepts an undefined image without errors", async () => {
      const result = await newsFormResolver(
        validForm({ image: undefined }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors).toEqual({})
    })

    it("reports format before size for an oversized unsupported MIME type without reading header bytes", async () => {
      const file = new File([new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)], "cover.gif", {
        type: "image/gif",
      })
      const sliceSpy = vi.spyOn(file, "slice")
      const result = await newsFormResolver(
        validForm({ image: file }) as NewsFormValues,
        undefined,
        resolveOptions
      )
      expect(result.errors.image?.message).toBe("news:form.validation.imageFormats")
      expect(sliceSpy).not.toHaveBeenCalled()
    })
  })

  describe("news route search values", () => {
    it.each(["newest", "popular"] as const)("preserves the %s sort in search params", (sort) => {
      expect(v.parse(newsSearchSchema, { q: "campus", cat: "saved", sort })).toEqual({
        q: "campus",
        cat: "saved",
        sort,
      })
    })

    it("drops a sort mode the news route does not support instead of failing the route", () => {
      const result = v.safeParse(newsSearchSchema, { sort: "oldest" })
      expect(result.success).toBe(true)
      expect(result.output).toMatchObject({ sort: undefined })
    })
  })
})
