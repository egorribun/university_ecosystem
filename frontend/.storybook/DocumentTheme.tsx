import { useEffect, type ReactNode } from "react"

/**
 * Dark mode for stories of overlays portalled to <body>. ThemeContext puts the
 * `dark` class on the document root; a wrapper class in the decorator does not
 * reach a portalled overlay.
 */
export function DocumentTheme({ dark, children }: { dark: boolean; children: ReactNode }) {
  useEffect(() => {
    if (!dark) return
    document.documentElement.classList.add("dark")
    return () => document.documentElement.classList.remove("dark")
  }, [dark])
  return <>{children}</>
}
