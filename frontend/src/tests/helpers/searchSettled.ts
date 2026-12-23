import { screen, waitFor } from "@testing-library/react"
import { expect } from "vitest"
import i18n from "@/i18n/config"

/**
 * Waits until the open search dialog has nothing pending for the typed query of
 * two characters or more: the typing pause is over (the hint is gone) and no
 * source is still searching. A test that goes on earlier can let the lazily
 * loaded campus data arrive outside `act`.
 */
export const searchSettled = () =>
  waitFor(() => {
    expect(screen.queryByText(i18n.t("common:search.hint"))).not.toBeInTheDocument()
    expect(screen.queryByLabelText(i18n.t("common:search.searching"))).not.toBeInTheDocument()
  })
