/** Longest zone name the account preferences accept. */
const MAX_TIME_ZONE_LENGTH = 64

/** The IANA time zone this browser is set to, or null where it cannot be read. */
export function getBrowserTimeZone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return zone && zone.length <= MAX_TIME_ZONE_LENGTH ? zone : null
  } catch {
    return null
  }
}
