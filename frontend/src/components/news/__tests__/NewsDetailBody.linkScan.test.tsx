import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { hasMarkdownSyntax } from "@/utils/markdownSyntax"

afterEach(() => {
  vi.restoreAllMocks()
})

function isLinkPattern(pattern: RegExp, execFn: typeof RegExp.prototype.exec): boolean {
  const savedLastIndex = pattern.lastIndex
  try {
    pattern.lastIndex = 0
    const matchesShort = execFn.call(pattern, "[label](url)") !== null
    pattern.lastIndex = 0
    const matchesUrl = execFn.call(pattern, "[label](https://example.com)") !== null
    pattern.lastIndex = 0
    const matchesPlain = execFn.call(pattern, "plain text") !== null
    return (matchesShort || matchesUrl) && !matchesPlain
  } finally {
    pattern.lastIndex = savedLastIndex
  }
}

function measureLinkScan(content: string, run: () => boolean) {
  const originalTest = RegExp.prototype.test
  const originalExec = RegExp.prototype.exec
  const originalIndexOf = String.prototype.indexOf
  const linkRegexCalls: string[] = []
  let work = 0

  const testSpy = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
    this: RegExp,
    value: string
  ) {
    if (value === content) {
      work += 1
      if (isLinkPattern(this, originalExec)) {
        linkRegexCalls.push(this.source)
        return false
      }
    }
    return originalTest.call(this, value)
  })
  const execSpy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
    this: RegExp,
    value: string
  ) {
    if (value === content) {
      work += 1
      if (isLinkPattern(this, originalExec)) {
        linkRegexCalls.push(this.source)
        return null
      }
    }
    return originalExec.call(this, value)
  })
  const indexOfSpy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
    this: string,
    searchString: string,
    position?: number
  ) {
    if (this === content) {
      work += 1
    }
    return originalIndexOf.call(this, searchString, position)
  })

  try {
    return { result: run(), linkRegexCalls, work }
  } finally {
    indexOfSpy.mockRestore()
    execSpy.mockRestore()
    testSpy.mockRestore()
  }
}

describe("NewsDetailBody link detection", () => {
  it("scales without running a link regex across the body", () => {
    const smallContent = "[x](".repeat(200)
    const largeContent = "[x](".repeat(400)
    const small = measureLinkScan(smallContent, () => hasMarkdownSyntax(smallContent))
    const large = measureLinkScan(largeContent, () => hasMarkdownSyntax(largeContent))

    expect(small.result).toBe(false)
    expect(large.result).toBe(false)
    expect(small.linkRegexCalls).toEqual([])
    expect(large.linkRegexCalls).toEqual([])
    expect(small.work).toBeGreaterThan(0)
    expect(large.work).toBeLessThanOrEqual(2.5 * small.work)
  })

  it("renders long repeated link prefixes as plain text without running a link regex", () => {
    const content = "[x](".repeat(500)
    const scan = measureLinkScan(content, () => {
      render(<NewsDetailBody content={content} />)
      return true
    })

    expect(screen.getByText(content)).toBeInTheDocument()
    expect(scan.linkRegexCalls).toEqual([])
    expect(scan.work).toBeGreaterThan(0)
  })
})
