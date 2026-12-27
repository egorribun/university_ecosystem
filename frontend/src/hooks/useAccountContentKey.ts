import { useState } from "react"

import { useAuth } from "@/contexts/AuthContext"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { getConfirmedUserId } from "@/stores/authIdentity"

type Options = {
  /** Also start empty for a new browser session of the same account. */
  perSession?: boolean
}

/**
 * The key of content that holds what a signed-in person typed or opened, under
 * a route that stays mounted while the account changes. The key changes when the
 * content must start empty, so that nothing of the previous person is shown or
 * sent: the confirmed account it has served is gone (another account, or a
 * sign-out), or this tab's session stops being the browser's.
 *
 * A first load shows a placeholder user until `/users/me` answers, and the
 * session epoch moves when that account is confirmed. Neither is a change of
 * account, so the open section and the typed text stay.
 */
export function useAccountContentKey({ perSession = false }: Options = {}): number {
  const { user } = useAuth()
  const [epoch, generation, sessionIsCurrent] = useSessionIdentity()
  const account = getConfirmedUserId({ user, loading: false })
  const session = perSession ? JSON.stringify([epoch, generation]) : null
  const [content, setContent] = useState({ account, sessionIsCurrent, session, key: 0 })
  if (
    content.account !== account ||
    content.sessionIsCurrent !== sessionIsCurrent ||
    content.session !== session
  ) {
    // Adjusted during render, so no child is rendered with the retired key.
    const servedAccountEnded =
      content.account !== null && (content.account !== account || content.session !== session)
    const retired = servedAccountEnded || (content.sessionIsCurrent && !sessionIsCurrent)
    setContent({ account, sessionIsCurrent, session, key: content.key + (retired ? 1 : 0) })
  }
  return content.key
}
