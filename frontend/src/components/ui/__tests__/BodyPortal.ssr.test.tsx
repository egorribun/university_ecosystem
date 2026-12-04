/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { BodyPortal } from "@/components/ui/BodyPortal"

// Without a document there is nowhere to portal, and the server renderer cannot
// render a portal at all: the server renders nothing, with or without a wrapper.
describe("BodyPortal on the server", () => {
  it("renders nothing", () => {
    expect(
      renderToString(
        <BodyPortal>
          <div role="dialog" />
        </BodyPortal>
      )
    ).toBe("")
    expect(
      renderToString(
        <BodyPortal className="map-theme">
          <div role="dialog" />
        </BodyPortal>
      )
    ).toBe("")
  })
})
