import { render, screen } from "@testing-library/react"
import { Suspense } from "react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/pages/EmailConfirm", () => ({
  default: () => <div data-testid="email-confirm-page" />,
}))

import { getRouter } from "@/router"
import { Route } from "../_auth/settings_.email-confirm"

type HeadMetadata = { meta?: Array<Record<string, string>> }

describe("email change confirmation route", () => {
  it("is served at the path the confirmation mail links to, outside the settings tabs", () => {
    const route = getRouter().routesByPath["/settings/email-confirm"]

    expect(route.id).toBe("/_auth/settings_/email-confirm")
    // It is a sibling of /settings: the settings page has no outlet for a child.
    expect(route.parentRoute.id).toBe("/_auth")
  })

  it("is rendered in the browser only, because it spends a one-time token", () => {
    expect(Route.options.ssr).toBe(false)
  })

  it("declares no-referrer so the token never leaves in a Referer header", () => {
    const head = Route.options.head as (context: unknown) => HeadMetadata
    expect(head({}).meta).toContainEqual({ name: "referrer", content: "no-referrer" })
  })

  it("loads its page lazily", async () => {
    const Component = Route.options.component!

    const view = render(
      <Suspense fallback={<div data-testid="route-loading" />}>
        <Component />
      </Suspense>
    )

    expect(await screen.findByTestId("email-confirm-page")).toBeInTheDocument()
    view.unmount()
  })
})
