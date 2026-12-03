import { createFileRoute, redirect } from "@tanstack/react-router"
import * as v from "valibot"
import { profileSearchSchema } from "@/features/profile/schema"
import { SETTINGS_TAB } from "@/features/settings/schema"

// The profile page became the Account tab of Settings. The URL stays as a
// permanent alias so bookmarks, navigation links and `?edit=1` deep links
// keep working: they land on /settings with the Account tab (in edit mode
// when requested). The redirect runs after the parent _auth guard.
export const Route = createFileRoute("/_auth/profile")({
  ssr: true,
  validateSearch: (search: Record<string, unknown>) => v.parse(profileSearchSchema, search),
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/settings",
      search: search.edit
        ? { tab: SETTINGS_TAB.ACCOUNT, edit: search.edit }
        : { tab: SETTINGS_TAB.ACCOUNT },
      replace: true,
    })
  },
})
