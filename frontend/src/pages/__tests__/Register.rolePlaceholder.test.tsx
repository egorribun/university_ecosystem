import { describe, expect, it, vi } from "vitest"

import Register from "../Register"
import i18n from "../../i18n/config"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

const selectProps = vi.hoisted(() => vi.fn())

vi.mock("@/components/ui/Select", () => ({
  Select: (props: { placeholder?: string }) => {
    selectProps(props)
    return null
  },
}))

describe("Register role field", () => {
  it("names the field in the text shown while no role is chosen", async () => {
    await renderWithRouter({ ui: Register, path: "/register", initialPath: "/register" })

    expect(selectProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ placeholder: i18n.t("auth:fields.role") })
    )
  })
})
