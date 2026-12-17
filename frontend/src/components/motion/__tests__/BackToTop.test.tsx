import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"
import { createOnDemandI18n } from "@/components/__tests__/onDemandI18n"
import BackToTop from "@/components/motion/BackToTop"

describe("BackToTop translation namespace loading", () => {
  it("loads the common translation namespace on demand for its accessible label", () => {
    const i18n = createOnDemandI18n(
      { common: { buttons: { backToTop: "Back to top" } } },
      "navigation"
    )

    render(
      <I18nextProvider i18n={i18n}>
        <BackToTop />
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: "Back to top", hidden: true })).toBeInTheDocument()
  })
})
