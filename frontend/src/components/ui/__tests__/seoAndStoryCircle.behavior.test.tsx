// Behavioral tests for SEO readiness defaults, description trimming, and StoryCircle displayName.
import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"
import { SEO, SeoReadinessProvider, usePageSeoReady } from "@/components/ui/SEO"
import { StoryCircle } from "@/components/ui/StoryCircle"
import enNavigation from "@/i18n/locales/en/navigation.json"
import ruNavigation from "@/i18n/locales/ru/navigation.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18nTestHelper"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"

function ReadinessProbe() {
  const ready = usePageSeoReady()
  return <output data-testid="readiness-state">{ready ? "ready" : "not-ready"}</output>
}

describe("SEO behavior", () => {
  it("returns false from usePageSeoReady outside SeoReadinessProvider and mounts/unmounts standalone SEO cleanly", () => {
    const errors = collectWindowErrors(() => {
      const { rerender, unmount } = render(<ReadinessProbe />)
      expect(screen.getByTestId("readiness-state")).toHaveTextContent("not-ready")

      rerender(
        <>
          <ReadinessProbe />
          <SEO title="Standalone Page" />
        </>
      )
      expect(document.title).toBe("Standalone Page | University Ecosystem")
      expect(screen.getByTestId("readiness-state")).toHaveTextContent("not-ready")

      unmount()
    })

    expect(errors).toEqual([])
  })

  it("keeps SeoReadinessProvider ready across overlapping SEO instances until the final instance unmounts", () => {
    const { rerender } = render(
      <SeoReadinessProvider>
        <ReadinessProbe />
        <SEO title="Primary Route" />
        <SEO title="Secondary Overlay" />
      </SeoReadinessProvider>
    )
    expect(screen.getByTestId("readiness-state")).toHaveTextContent("ready")

    rerender(
      <SeoReadinessProvider>
        <ReadinessProbe />
        <SEO title="Secondary Overlay" />
      </SeoReadinessProvider>
    )
    expect(screen.getByTestId("readiness-state")).toHaveTextContent("ready")

    rerender(
      <SeoReadinessProvider>
        <ReadinessProbe />
      </SeoReadinessProvider>
    )
    expect(screen.getByTestId("readiness-state")).toHaveTextContent("not-ready")
  })

  it.each([
    {
      language: "en",
      navigation: enNavigation,
      brandDescription: enNavigation.brandDescription,
      socialDescription: enNavigation.socialDescription,
    },
    {
      language: "ru",
      navigation: ruNavigation,
      brandDescription: ruNavigation.brandDescription,
      socialDescription: ruNavigation.socialDescription,
    },
  ])(
    "falls back for whitespace descriptions and trims padded descriptions in $language",
    async ({ language, navigation, brandDescription, socialDescription }) => {
      expect(brandDescription).not.toBe(socialDescription)
      const i18n = await createLazyI18n({ navigation }, { lng: language, defaultNS: "navigation" })

      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <SEO title="Campus Portal" description="   " />
        </I18nextProvider>
      )

      expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
        "content",
        brandDescription
      )
      expect(document.head.querySelector('meta[property="og:description"]')).toHaveAttribute(
        "content",
        socialDescription
      )
      expect(document.head.querySelector('meta[name="twitter:description"]')).toHaveAttribute(
        "content",
        socialDescription
      )

      rerender(
        <I18nextProvider i18n={i18n}>
          <SEO title="Campus Portal" description="  Trimmed announcement  " />
        </I18nextProvider>
      )

      expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
        "content",
        "Trimmed announcement"
      )
      expect(document.head.querySelector('meta[property="og:description"]')).toHaveAttribute(
        "content",
        "Trimmed announcement"
      )
      expect(document.head.querySelector('meta[name="twitter:description"]')).toHaveAttribute(
        "content",
        "Trimmed announcement"
      )
    }
  )
})

describe("StoryCircle behavior", () => {
  it("exposes displayName and renders children in a default div container", () => {
    expect(StoryCircle.displayName).toBe("StoryCircle")

    render(
      <StoryCircle data-testid="story-circle">
        <span>Campus Story</span>
      </StoryCircle>
    )

    const circle = screen.getByTestId("story-circle")
    expect(circle.tagName).toBe("DIV")
    expect(circle).toHaveTextContent("Campus Story")
  })
})
