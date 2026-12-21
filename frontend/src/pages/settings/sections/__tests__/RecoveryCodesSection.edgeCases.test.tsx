import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { RecoveryCodesSection } from "../RecoveryCodesSection"

const CODES = ["AAAA-BBBB-CCCC-DDDD", "1111-2222-3333-4444"]

function createProps() {
  return {
    setSnackbar: vi.fn(),
    codes: null as string[] | null,
    codesLeft: 0,
    busy: false,
    identityPending: false,
    error: null as string | null,
    onGenerate: vi.fn(),
    onDismiss: vi.fn(),
  }
}

describe("RecoveryCodesSection edge cases", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads settings and common namespaces lazily across states, renders the description, and keeps the generated panel programmatically focusable only", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const props = createProps()
    const wrap = (nextProps: ReturnType<typeof createProps>) => (
      <LazyMotion features={domAnimation}>
        <I18nextProvider i18n={instance}>
          <RecoveryCodesSection {...nextProps} />
        </I18nextProvider>
      </LazyMotion>
    )

    const { rerender } = render(wrap(props))

    const accordion = await screen.findByRole("button", {
      name: enSettings.security.recovery.title,
    })
    expect(accordion).toHaveAccessibleDescription(enSettings.security.recovery.description)
    expect(screen.getByText(enSettings.security.recovery.description)).toBeInTheDocument()

    fireEvent.click(accordion)

    rerender(wrap({ ...props, codes: CODES }))

    expect(await screen.findByRole("button", { name: enCommon.buttons.done })).toBeInTheDocument()
    const panel = screen.getByRole("group", { name: enSettings.security.recovery.title })
    // The panel takes focus in a passive effect that runs after the commit which inserts it, so
    // the Done button can be found a moment before the focus has moved.
    await waitFor(() => expect(panel).toHaveFocus())
    expect(panel).toHaveAttribute("tabindex", "-1")
    expect(failedNamespaces).toEqual([])
  })

  it("loads the common namespace for the Done button when Suspense is disabled", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces, suspense: false }
    )
    const props = createProps()
    const wrap = (nextProps: ReturnType<typeof createProps>) => (
      <LazyMotion features={domAnimation}>
        <I18nextProvider i18n={instance}>
          <RecoveryCodesSection {...nextProps} />
        </I18nextProvider>
      </LazyMotion>
    )

    const { rerender } = render(wrap(props))

    const accordion = await screen.findByRole("button", {
      name: enSettings.security.recovery.title,
    })
    fireEvent.click(accordion)

    rerender(wrap({ ...props, codes: CODES }))

    expect(await screen.findByRole("button", { name: enCommon.buttons.done })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "buttons.done" })).not.toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("downloads generated recovery codes as a text/plain Blob", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const downloadUrl = window.location.href
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue(downloadUrl)
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)

    render(
      <LazyMotion features={domAnimation}>
        <I18nextProvider i18n={instance}>
          <RecoveryCodesSection {...createProps()} codes={CODES} />
        </I18nextProvider>
      </LazyMotion>
    )

    const accordion = await screen.findByRole("button", {
      name: enSettings.security.recovery.title,
    })
    fireEvent.click(accordion)
    fireEvent.click(
      await screen.findByRole("button", { name: enSettings.security.recovery.download })
    )

    const firstCallArg = createObjectURL.mock.calls[0]?.[0]
    expect(firstCallArg).toBeInstanceOf(Blob)
    if (!(firstCallArg instanceof Blob)) {
      throw new Error("Expected Blob passed to URL.createObjectURL")
    }
    expect(firstCallArg.type).toBe("text/plain")
    expect(await firstCallArg.text()).toBe(`${CODES.join("\n")}\n`)
    expect(revokeObjectURL).toHaveBeenCalledWith(downloadUrl)
    expect(failedNamespaces).toEqual([])
  })
})
