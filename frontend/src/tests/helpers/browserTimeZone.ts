import { vi } from "vitest"

const NativeDateTimeFormat = Intl.DateTimeFormat
// Fake timers subclass Date: spying on the native prototype covers their dates
// and the ones created before them.
const NativeDatePrototype = Date.prototype

const LOCAL_READERS = [
  ["getFullYear", "getUTCFullYear"],
  ["getMonth", "getUTCMonth"],
  ["getDate", "getUTCDate"],
  ["getDay", "getUTCDay"],
  ["getHours", "getUTCHours"],
  ["getMinutes", "getUTCMinutes"],
  ["getSeconds", "getUTCSeconds"],
] as const

const LOCALE_FORMATTERS = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"] as const

/**
 * Put the browser in an IANA time zone. Assigning `process.env.TZ` cannot do
 * that everywhere: Stryker runs Vitest in worker threads, where the assignment
 * leaves Date in the host's zone.
 *
 * Covers what the app reads from the browser's zone: Date's local getters, the
 * `toLocale*` methods and the default zone of `Intl.DateTimeFormat`. Local-time
 * construction (`new Date(y, m, d)`, offset-less strings) keeps the host zone.
 */
export function mockBrowserTimeZone(initialZone: string) {
  let zone = initialZone
  const formatters = new Map<string, Intl.DateTimeFormat>()

  /** A date whose UTC fields are the wall-clock fields of `instant` in the zone. */
  const wallClock = (instant: Date): Date => {
    if (Number.isNaN(instant.getTime())) return instant
    let formatter = formatters.get(zone)
    if (!formatter) {
      formatter = new NativeDateTimeFormat("en-US", {
        timeZone: zone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hourCycle: "h23",
      })
      formatters.set(zone, formatter)
    }
    const parts = formatter.formatToParts(instant)
    const read = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((part) => part.type === type)?.value)
    return new Date(
      Date.UTC(
        read("year"),
        read("month") - 1,
        read("day"),
        read("hour"),
        read("minute"),
        read("second"),
        instant.getUTCMilliseconds()
      )
    )
  }

  const inZone = (options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions => ({
    ...options,
    timeZone: options?.timeZone ?? zone,
  })

  const readers = LOCAL_READERS.map(([local, utc]) =>
    vi.spyOn(NativeDatePrototype, local).mockImplementation(function (this: Date) {
      return wallClock(this)[utc]()
    })
  )
  const offset = vi.spyOn(NativeDatePrototype, "getTimezoneOffset").mockImplementation(function (
    this: Date
  ) {
    return Math.round((this.getTime() - wallClock(this).getTime()) / 60_000)
  })
  const localeFormatters = LOCALE_FORMATTERS.map((name) => {
    const native = NativeDatePrototype[name]
    return vi.spyOn(NativeDatePrototype, name).mockImplementation(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      return native.call(this, locales, inZone(options))
    })
  })
  // Whatever is installed now: fake timers may have put their own in place.
  const InstalledDateTimeFormat = Intl.DateTimeFormat
  const intl = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions
  ) {
    return new InstalledDateTimeFormat(locales, inZone(options))
  } as typeof Intl.DateTimeFormat)

  return {
    moveTo(nextZone: string) {
      zone = nextZone
    },
    restore() {
      for (const spy of [...readers, offset, ...localeFormatters, intl]) spy.mockRestore()
    },
  }
}
