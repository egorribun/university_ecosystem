import { type ComponentPropsWithRef, type ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import i18next, { type BackendModule, type i18n as I18nInstance } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import scheduleEn from "@/i18n/locales/en/schedule.json"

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

import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"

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

function renderWithLazyI18n(ui: ReactNode) {
  const i18n = createLazyI18n({
    en: {
      schedule: scheduleEn,
    },
  })
  const view = render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
  return {
    ...view,
    rerenderWithI18n: (nextUi: ReactNode) =>
      view.rerender(<I18nextProvider i18n={i18n}>{nextUi}</I18nextProvider>),
  }
}

describe("ScheduleShortcutsOverlay edge behavior", () => {
  beforeEach(() => {
    capturedMotion.divs.length = 0
    vi.stubGlobal("matchMedia", createMatchMediaStub(false))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("loads the schedule namespace lazily and exposes accessible title, description, and shortcut labels", () => {
    renderWithLazyI18n(<ScheduleShortcutsOverlay open onClose={vi.fn()} />)

    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" })
    expect(dialog).toHaveAccessibleDescription("Keyboard shortcuts")
    expect(
      screen.getByRole("heading", { level: 2, name: "Keyboard shortcuts" })
    ).toBeInTheDocument()
    expect(screen.getByText("Navigate cells")).toBeInTheDocument()
    expect(screen.getByText("Open lesson details")).toBeInTheDocument()
    expect(screen.getByText("Close / Deselect")).toBeInTheDocument()
  })

  it("uses the updated onClose callback when focus trap deactivates on Escape after rerender", () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()

    const { rerenderWithI18n } = renderWithLazyI18n(
      <ScheduleShortcutsOverlay open onClose={firstClose} />
    )

    rerenderWithI18n(<ScheduleShortcutsOverlay open onClose={secondClose} />)

    fireEvent.keyDown(document, { key: "Escape" })
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()
  })

  it("disables entry animation and uses zero-duration transitions when reduced motion is preferred", () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub(true))

    renderWithLazyI18n(<ScheduleShortcutsOverlay open onClose={vi.fn()} />)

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
      animate: { scale: 1, y: 0 },
      exit: { opacity: 0 },
      transition: { duration: 0 },
    })
  })

  it("configures fade and spring motion props when reduced motion is not preferred", () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub(false))

    renderWithLazyI18n(<ScheduleShortcutsOverlay open onClose={vi.fn()} />)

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
      initial: { scale: 0.95, y: 8 },
      animate: { scale: 1, y: 0 },
      exit: { scale: 0.95, y: 8 },
      transition: { type: "spring", stiffness: 400, damping: 30 },
    })
  })
})
