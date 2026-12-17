import { fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { createInstance, type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import { Select, type SelectOption } from "../Select"

const OPTIONS: SelectOption[] = [
  { value: "apple", label: "Apple" },
  { value: "banana", label: "Banana" },
  { value: "cherry", label: "Cherry" },
]

const createCommonI18n = () => {
  const instance = createInstance()
  const backend: BackendModule = {
    type: "backend",
    init: () => undefined,
    read: (_language, namespace, callback) => {
      if (namespace === "common") {
        callback(null, enCommon)
        return
      }
      callback(new Error(`Unexpected namespace: ${namespace}`), null)
    },
  }
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      initAsync: false,
      ns: [],
      defaultNS: false,
      fallbackLng: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
  return instance
}

describe("Select — timer cleanup", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("clears the pending type-ahead reset timer when unmounted", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const i18n = createCommonI18n()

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
