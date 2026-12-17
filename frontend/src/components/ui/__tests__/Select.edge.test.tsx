import { fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { Select, type SelectOption } from "../Select"

const OPTIONS: SelectOption[] = [
  { value: "apple", label: "Apple" },
  { value: "banana", label: "Banana" },
  { value: "cherry", label: "Cherry" },
]

describe("Select — timer cleanup", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("clears the pending type-ahead reset timer when unmounted", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const i18n = createLazyI18n({ common: enCommon })

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <LazyMotion features={domAnimation}>
          <Select id="fruit" aria-label="Fruit" options={OPTIONS} />
        </LazyMotion>
      </I18nextProvider>
    )

    const trigger = screen.getByRole("combobox", { name: "Fruit" })
    fireEvent.click(trigger)
    expect(vi.getTimerCount()).toBe(0)

    fireEvent.keyDown(trigger, { key: "b" })

    expect(trigger).toHaveAttribute("aria-activedescendant", "fruit-option-1")
    expect(vi.getTimerCount()).toBe(1)

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
