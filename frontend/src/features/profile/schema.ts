import * as v from "valibot"

import { editSearchField } from "@/features/settings/schema"

/** Search params of the legacy `/profile` URL, which redirects to Settings. */
export const profileSearchSchema = v.object({
  edit: editSearchField,
})
