import { type ComponentPropsWithRef, type ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import i18next, { type BackendModule, type i18n as I18nInstance } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import commonEn from "@/i18n/locales/en/common.json"
import scheduleEn from "@/i18n/locales/en/schedule.json"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

interface MotionRecord {
  role: string | undefined
  initial: unknown
  animate: unknown
  exit: unknown
  transition: unknown
}

const capturedMotion = vi.hoisted(() => ({
  divs: [] as MotionRecord[],
}))

interface MotionDivProps extends ComponentPropsWithRef<"div"> {
  initial?: unknown
  animate?: unknown
  exit?: unknown
  transition?: unknown
}

vi.mock("framer-motion", () => {
  function MotionDiv({ initial, animate, exit, transition, ...rest }: MotionDivProps) {
    capturedMotion.divs.push({
      role: typeof rest.role === "string" ? rest.role : undefined,
      initial,
      animate,
      exit,
      transition,
    })
    return <div {...rest} />
  }

  return {
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
    m: { div: MotionDiv },
  }
})

vi.mock("@/components/schedule/ExportDropdown", () => ({
  ExportDropdown: () => <div />,
}))

import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"

type LocaleResources = Record<string, Record<string, Record<string, unknown>>>

function createLazyI18n(resources: LocaleResources): I18nInstance {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      const bundle = resources[language]?.[namespace]
      if (bundle) {
        callback(null, bundle)
      } else {
        callback(new Error(`Namespace ${language}/${namespace} not found`), null)
      }
    },
  }

  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      initAsync: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
  return instance
}

function createMatchMediaStub(prefersReduced: boolean): typeof window.matchMedia {
  return (query: string): MediaQueryList => ({
    matches: prefersReduced && query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function renderWithLazyI18n(ui: ReactNode) {
  const i18n = createLazyI18n({
    en: {
      schedule: scheduleEn,
      common: commonEn,
    },
  })
  const view = render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
  return {
    ...view,
    rerenderWithI18n: (nextUi: ReactNode) =>
      view.rerender(<I18nextProvider i18n={i18n}>{nextUi}</I18nextProvider>),
  }
}

describe("ScheduleSettingsPanel edge behavior", () => {
  beforeEach(() => {
    capturedMotion.divs.length = 0
    useScheduleUIStore.getState().resetPreferences()
    vi.stubGlobal("matchMedia", createMatchMediaStub(false))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("loads schedule and common namespaces lazily and exposes dialog description and section headings", () => {
    renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    const dialog = screen.getByRole("dialog", { name: "Schedule settings" })
    expect(dialog).toHaveAccessibleDescription("Schedule settings")
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Week navigation" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Week parity" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Export" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Visible days" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Settings" })).toBeInTheDocument()
  })

  it("renders the automatic parity status banner only when currentParity is null", () => {
    const { rerenderWithI18n } = renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="even"
        setCurrentParity={vi.fn()}
      />
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity={null}
        setCurrentParity={vi.fn()}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent(
      "Campus timezone unavailable; showing all parity weeks"
    )
  })

  it("invokes the latest onClose handler after rerender for both close button and Escape", async () => {
    const user = userEvent.setup()
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const thirdClose = vi.fn()

    const { rerenderWithI18n } = renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={firstClose}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={secondClose}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={thirdClose}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    fireEvent.keyDown(document, { key: "Escape" })
    expect(thirdClose).toHaveBeenCalledTimes(1)
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()
  })

  it("disables entry animation and uses zero-duration transitions when reduced motion is preferred", () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub(true))

    renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    expect(capturedMotion.divs.length).toBeGreaterThanOrEqual(2)
    const [overlay, dialog] = capturedMotion.divs.slice(-2)

    expect(overlay).toEqual({
      role: undefined,
      initial: false,
      animate: { opacity: 1 },
      exit: { opacity: 0 },
      transition: { duration: 0 },
    })
    expect(dialog).toEqual({
      role: "dialog",
      initial: false,
      animate: { scale: 1, y: 0, opacity: 1 },
      exit: { opacity: 0 },
      transition: { duration: 0 },
    })
  })

  it("configures fade and spring motion props when reduced motion is not preferred", () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub(false))

    renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    expect(capturedMotion.divs.length).toBeGreaterThanOrEqual(2)
    const [overlay, dialog] = capturedMotion.divs.slice(-2)

    expect(overlay).toEqual({
      role: undefined,
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0 },
      transition: { duration: 0.2 },
    })
    expect(dialog).toEqual({
      role: "dialog",
      initial: { scale: 0.95, y: 8, opacity: 0 },
      animate: { scale: 1, y: 0, opacity: 1 },
      exit: { scale: 0.95, y: 8, opacity: 0 },
      transition: { type: "spring", stiffness: 400, damping: 30 },
    })
  })
})
