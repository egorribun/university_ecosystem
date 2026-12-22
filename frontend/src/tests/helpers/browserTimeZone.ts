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

// Setters whose result depends on the zone. No product code calls them under
// this helper, so they throw instead of being modelled.
const LOCAL_SETTERS = ["setFullYear", "setMonth", "setDate", "setHours", "setMinutes"] as const

const MOCKED_METHODS = [
  ...LOCAL_READERS.map(([local]) => local),
  "getTimezoneOffset" as const,
  ...LOCALE_FORMATTERS,
  ...LOCAL_SETTERS,
]

/**
 * Put the browser in an IANA time zone. Assigning `process.env.TZ` cannot do
 * that everywhere: Stryker runs Vitest in worker threads, where the assignment
 * leaves Date in the host's zone.
 *
 * Covers what the app reads from the browser's zone: Date's local getters, the
 * `toLocale*` methods and the default zone of `Intl.DateTimeFormat`. The local
 * setters throw. Local-time construction (`new Date(y, m, d)`, offset-less
 * strings) keeps the host zone. One zone at a time: `moveTo` changes it.
 */
export function mockBrowserTimeZone(initialZone: string) {
  // A second set of spies would wrap itself and overflow the stack.
  const taken = MOCKED_METHODS.find((name) => vi.isMockFunction(NativeDatePrototype[name]))
  if (taken !== undefined || vi.isMockFunction(Intl.DateTimeFormat)) {
    throw new Error(
      `mockBrowserTimeZone: ${taken ? `Date#${taken}` : "Intl.DateTimeFormat"} is already ` +
        "mocked; call restore() first, or moveTo() to change the zone."
    )
  }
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
  const setters = LOCAL_SETTERS.map((name) =>
    vi.spyOn(NativeDatePrototype, name).mockImplementation(() => {
      throw new Error(`mockBrowserTimeZone does not model Date#${name}: it uses the host zone.`)
    })
  )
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
      for (const spy of [...readers, offset, ...localeFormatters, ...setters, intl]) {
        spy.mockRestore()
      }
    },
  }
}
