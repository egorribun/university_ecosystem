import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { fetchCampusTimezone } from "@/api/hooks/campusConfig"

const CampusTimezoneContext = createContext<string | null>(null)

type ClientTimezoneRefresh = {
  loaderValue: string | null
  refreshedValue: string | null
}

export function CampusTimezoneProvider({
  children,
  timeZone,
}: {
  children: ReactNode
  timeZone: string | null
}) {
  const [clientRefresh, setClientRefresh] = useState<ClientTimezoneRefresh>(() => ({
    loaderValue: timeZone,
    refreshedValue: null,
  }))

  const effectiveTimeZone =
    timeZone ?? (clientRefresh.loaderValue === null ? clientRefresh.refreshedValue : null)

  useEffect(() => {
    if (timeZone !== null) {
      setClientRefresh({ loaderValue: timeZone, refreshedValue: null })
      return
    }

    let active = true
    setClientRefresh({ loaderValue: null, refreshedValue: null })

    void fetchCampusTimezone().then(
      (refreshedValue) => {
        if (active) {
          setClientRefresh({ loaderValue: null, refreshedValue })
        }
      },
      () => {
        if (active) {
          setClientRefresh({ loaderValue: null, refreshedValue: null })
        }
      }
    )

    return () => {
      active = false
    }
  }, [timeZone])

  return (
    <CampusTimezoneContext.Provider value={effectiveTimeZone}>
      {children}
    </CampusTimezoneContext.Provider>
  )
}

/** Returns the server-configured campus zone, or null while it is unavailable. */
export function useCampusTimezone(): string | null {
  return useContext(CampusTimezoneContext)
}

// The browser zone is read per render; there is no change event to subscribe to.
const subscribeToBrowserTimezone = () => () => undefined
const getBrowserTimezone = (): string | null => new Intl.DateTimeFormat().resolvedOptions().timeZone
const getServerBrowserTimezone = (): string | null => null

/**
 * The zone absolute dates and times are displayed in: the campus zone, or,
 * while it is unavailable, the browser's own zone. The server and the
 * hydrating render cannot know the browser zone, so they get null (callers
 * render no date) instead of the host zone, and the first browser render after
 * hydration switches to the browser zone.
 */
export function useCampusDisplayTimezone(): string | null {
  const campusTimeZone = useCampusTimezone()
  const browserTimeZone = useSyncExternalStore(
    subscribeToBrowserTimezone,
    getBrowserTimezone,
    getServerBrowserTimezone
  )
  return campusTimeZone ?? browserTimeZone
}
