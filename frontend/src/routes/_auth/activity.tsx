import { createFileRoute } from "@tanstack/react-router"
import { lazy } from "react"
import * as v from "valibot"
import { activitySearchSchema } from "@/features/activity/schema"

const UserActivity = lazy(() => import("@/pages/Activity"))

export const Route = createFileRoute("/_auth/activity")({
  // Explicit 'data-only' override under parent `_auth.tsx` (`ssr: true`):
  // /activity uses recharts + Framer Motion + html-to-image + jspdf (lazy via
  // INFRA-100-04). Charts and animations rely on browser-only frame-time APIs
  // not safe for SSR component render, so loader + beforeLoad run server-side
  // while the component mounts on the client.
  ssr: "data-only",
  validateSearch: (search: Record<string, unknown>) => v.parse(activitySearchSchema, search),
  component: UserActivity,
})
