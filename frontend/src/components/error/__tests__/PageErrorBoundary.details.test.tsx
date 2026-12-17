import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PageErrorFallback } from "@/components/error/PageErrorBoundary"

describe("PageErrorFallback development details summary", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("labels the expandable error diagnostics summary in development", () => {
    vi.stubEnv("DEV", true)

    render(
      <PageErrorFallback
        error={new Error("diagnostic failure")}
        onRetry={vi.fn()}
        onGoHome={vi.fn()}
      />
    )

    const summary = screen.getByText("Error Details")
    expect(summary).toBeInTheDocument()
    expect(summary.tagName).toBe("SUMMARY")
  })
})
