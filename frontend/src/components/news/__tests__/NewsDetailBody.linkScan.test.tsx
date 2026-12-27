import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { NewsDetailBody } from "@/components/news/NewsDetailBody"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("NewsDetailBody link detection", () => {
  it("does not run a pattern that reads a long line again from every position", () => {
    // A link pattern with two wildcards needs cubic time on this.
    const content = "[x](".repeat(500)
    const original = RegExp.prototype.test
    const overTheWholeBody: string[] = []
    vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, value) {
      if (value === content) overTheWholeBody.push(this.source)
      return original.call(this, value)
    })

    render(<NewsDetailBody content={content} />)

    expect(screen.getByText(content)).toBeInTheDocument()
    expect(overTheWholeBody.length).toBeGreaterThan(0)
    expect(overTheWholeBody).not.toContain(String.raw`\[.+\]\(.+\)`)
  })
})
