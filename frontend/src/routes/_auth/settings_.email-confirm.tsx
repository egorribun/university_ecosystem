import { createFileRoute } from "@tanstack/react-router"
import { lazy } from "react"

const EmailConfirm = lazy(() => import("@/pages/EmailConfirm"))

export const Route = createFileRoute("/_auth/settings_/email-confirm")({
  // The mailed link carries a one-time token in its fragment. It is read and
  // spent in the browser only, so the page is never rendered on the server.
  ssr: false,
  // The token must never reach a Referer header from this page.
  head: () => ({ meta: [{ name: "referrer", content: "no-referrer" }] }),
  component: EmailConfirm,
})
