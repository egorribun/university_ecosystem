import { describe, expect, it } from "vitest"
import * as v from "valibot"

import { ApiResponseValidationError, ensureValidResponse } from "@/api/validation"

describe("ensureValidResponse and ApiResponseValidationError contracts", () => {
  it("flattens multiple issues on the same nested key with comma-space formatting", () => {
    const schema = v.object({
      code: v.pipe(
        v.string(),
        v.check(() => false, "first issue"),
        v.check(() => false, "second issue")
      ),
    })

    expect(() => ensureValidResponse(schema, { code: "x" })).toThrow(
      "Invalid API response: first issue, second issue"
    )
  })

  it("formats multiple nested fields with context and omits 'for' when context is empty", () => {
    const schema = v.object({
      first: v.pipe(
        v.string(),
        v.check(() => false, "first err")
      ),
      second: v.pipe(
        v.string(),
        v.check(() => false, "second err")
      ),
    })

    expect(() => ensureValidResponse(schema, { first: "a", second: "b" }, "profile")).toThrow(
      "Invalid API response for profile: first err, second err"
    )
    expect(() => ensureValidResponse(schema, { first: "a", second: "b" }, "")).toThrow(
      "Invalid API response: first err, second err"
    )
  })

  it("prefers nested issues over root issues when both are present and falls back on other issues", () => {
    const nestedResult = v.safeParse(
      v.object({
        email: v.pipe(
          v.string(),
          v.check(() => false, "nested msg")
        ),
      }),
      { email: "x" }
    )
    const rootResult = v.safeParse(
      v.pipe(
        v.string(),
        v.check(() => false, "root msg")
      ),
      "x"
    )
    expect(nestedResult.success).toBe(false)
    expect(rootResult.success).toBe(false)
    if (!nestedResult.success && !rootResult.success) {
      const combined = new ApiResponseValidationError(
        [...nestedResult.issues, ...rootResult.issues],
        "mixed"
      )
      expect(combined.message).toBe("Invalid API response for mixed: nested msg")
    }

    let caught: unknown
    try {
      ensureValidResponse(v.set(v.string()), new Set([123]), "tags")
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ApiResponseValidationError)
    if (caught instanceof ApiResponseValidationError) {
      expect(caught.message).toBe("Invalid API response for tags: Validation failed")
      expect(caught.issues).toHaveLength(1)
    }
  })

  it("returns transformed and stripped schema output as well as valid falsy primitives", () => {
    const schema = v.object({
      name: v.pipe(v.string(), v.trim()),
      role: v.optional(v.string(), "student"),
    })
    const parsed = ensureValidResponse(schema, {
      name: "  Ada  ",
      extra: "dropped",
    })
    expect(parsed).toEqual({ name: "Ada", role: "student" })
    expect("extra" in parsed).toBe(false)

    expect(ensureValidResponse(v.boolean(), false)).toBe(false)
    expect(ensureValidResponse(v.number(), 0)).toBe(0)
    expect(ensureValidResponse(v.string(), "")).toBe("")
    expect(ensureValidResponse(v.null(), null)).toBeNull()
  })
})
