/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { ConfirmDialog } from "@/components/ui/ConfirmDialog"

// The open dialog is portalled to <body>; without a document there is nowhere to
// portal, so the server renders nothing even for an open dialog.
describe("ConfirmDialog on the server", () => {
  it("renders nothing, even when open", () => {
    expect(
      renderToString(
        <ConfirmDialog
          open
          title="Delete item?"
          message="This cannot be undone."
          confirmText="Delete"
          cancelText="Cancel"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      )
    ).toBe("")
  })
})
