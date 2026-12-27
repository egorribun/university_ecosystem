import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { ActivityExportButton } from "@/features/activity/components/ActivityExportButton"
import i18n, { createI18nInstance } from "@/i18n/config"
import { exportActivityAsPdf, type ExportResult } from "@/utils/activityExport"
import { exportScheduleAsPdf } from "@/utils/scheduleExport"

const { pdf } = vi.hoisted(() => ({
  pdf: {
    internal: {
      pageSize: {
        getWidth: () => 210,
        getHeight: () => 297,
      },
    },
    setFontSize: vi.fn(),
    text: vi.fn(),
    addImage: vi.fn(),
    save: vi.fn(),
  },
}))

const DATA_URL = "data:image/png;base64,test"
const FIXED_NOW = new Date("2026-01-05T15:00:00.000Z")

vi.mock("html-to-image", () => ({
  toPng: vi.fn().mockResolvedValue("data:image/png;base64,test"),
}))

vi.mock("jspdf", () => ({
  jsPDF: vi.fn(function MockJsPdf(this: typeof pdf) {
    Object.assign(this, pdf)
  }),
}))

vi.mock("@/utils/pdfFont", () => ({
  registerPdfFont: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@/app/logger", () => ({
  logError: vi.fn(),
}))

const stubImage = (width: number, height: number) => {
  class FakeImage {
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    readonly width = width
    readonly height = height
    set src(_value: string) {
      queueMicrotask(() => this.onload?.())
    }
  }
  vi.stubGlobal("Image", FakeImage)
}

const dateCases = [
  { language: "en", timeZone: "Pacific/Kiritimati", expectedDate: "1/6/2026" },
  { language: "en", timeZone: "Pacific/Honolulu", expectedDate: "1/5/2026" },
  { language: "ru", timeZone: "Pacific/Kiritimati", expectedDate: "06.01.2026" },
  { language: "ru", timeZone: "Pacific/Honolulu", expectedDate: "05.01.2026" },
]

const defaultLanguageCases = [
  { language: "ru", locale: "ru-RU" },
  { language: "en", locale: "en-US" },
]

type PdfExportFn = (
  element: HTMLElement,
  title?: string,
  filename?: string,
  options?: { language?: string; timeZone?: string | null }
) => Promise<ExportResult>

const exporters: Array<{
  name: string
  exportPdf: PdfExportFn
  defaultFilename: string
}> = [
  {
    name: "exportActivityAsPdf",
    exportPdf: exportActivityAsPdf,
    defaultFilename: "activity.pdf",
  },
  {
    name: "exportScheduleAsPdf",
    exportPdf: exportScheduleAsPdf,
    defaultFilename: "schedule.pdf",
  },
]

const buttonCases: Array<{
  language: "en" | "ru"
  triggerLabel: string
  pdfLabel: string
  successLabel: string
  expectedDate: string
}> = [
  {
    language: "en",
    triggerLabel: "Export",
    pdfLabel: "Export as PDF",
    successLabel: "Exported!",
    expectedDate: "1/6/2026",
  },
  {
    language: "ru",
    triggerLabel: "Экспорт",
    pdfLabel: "Экспорт в PDF",
    successLabel: "Экспортировано!",
    expectedDate: "06.01.2026",
  },
]

describe("PDF export header date formatting", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(FIXED_NOW)
    stubImage(400, 200)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe.each(exporters)("$name", ({ exportPdf, defaultFilename }) => {
    it.each(dateCases)(
      "formats the header date for $language in $timeZone",
      async ({ language, timeZone, expectedDate }) => {
        const result = await exportPdf(document.createElement("div"), "Report", "report.pdf", {
          language,
          timeZone,
        })

        expect(result).toEqual({ success: true })
        expect(pdf.text).toHaveBeenNthCalledWith(2, expectedDate, 10, 17)
      }
    )

    it.each(defaultLanguageCases)(
      "uses the active i18n language $language when options are omitted",
      async ({ language, locale }) => {
        const previousLanguage = i18n.language
        await i18n.changeLanguage(language)

        try {
          const result = await exportPdf(document.createElement("div"))
          const expectedDate = new Intl.DateTimeFormat(locale).format(FIXED_NOW)

          expect(result).toEqual({ success: true })
          expect(pdf.text).toHaveBeenNthCalledWith(2, expectedDate, 10, 17)
          expect(pdf.save).toHaveBeenCalledWith(defaultFilename)
          expect(pdf.addImage).toHaveBeenCalledWith(
            DATA_URL,
            "PNG",
            expect.any(Number),
            expect.any(Number),
            expect.any(Number),
            expect.any(Number)
          )
        } finally {
          await i18n.changeLanguage(previousLanguage)
        }
      }
    )
  })

  describe("ActivityExportButton", () => {
    it.each(buttonCases)(
      "passes the active $language language and campus timezone to PDF export",
      async ({ language, triggerLabel, pdfLabel, successLabel, expectedDate }) => {
        const user = userEvent.setup()
        const contentRef = { current: document.createElement("div") }
        const instance = createI18nInstance(language)

        render(
          <CampusTimezoneProvider timeZone="Pacific/Kiritimati">
            <I18nextProvider i18n={instance}>
              <ActivityExportButton contentRef={contentRef} />
            </I18nextProvider>
          </CampusTimezoneProvider>
        )

        await user.click(screen.getByRole("button", { name: triggerLabel }))
        await user.click(screen.getByRole("menuitem", { name: pdfLabel }))

        await waitFor(() => expect(pdf.save).toHaveBeenCalledWith("activity.pdf"))
        expect(pdf.text).toHaveBeenNthCalledWith(2, expectedDate, 10, 17)
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(successLabel))
      }
    )
  })
})
