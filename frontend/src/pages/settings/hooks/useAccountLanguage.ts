import { useMutation } from "@tanstack/react-query"
import { useRef } from "react"

import api, { type ApiRequestConfig } from "@/api/client"
import type { SupportedLanguage } from "@/contexts/LanguageContext"
import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { captureSessionEpoch } from "@/stores/sessionEpoch"

// Saves of the account share one rate limit: a quick series of switches sends one.
export const ACCOUNT_LANGUAGE_QUIET_MS = 1_000

/**
 * Keep the language chosen here on the account: its mails and pushes use it.
 *
 * Only a choice made in this tab is sent, never a language that was read back,
 * so two tabs cannot answer each other. Nobody waits for the answer: it goes out
 * a moment after the last choice, offline once the connection returns, and a
 * failure says nothing.
 */
export function useAccountLanguage() {
  const captureOperation = useProfileSessionGuard()
  const choicesRef = useRef(0)
  const quietRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const { mutate } = useMutation({
    // One at a time, so that the newest choice is the one that stays.
    scope: { id: "account-language" },
    networkMode: "online",
    meta: { persist: false },
    mutationFn: async ({ language, choice }: { language: SupportedLanguage; choice: number }) => {
      // A choice made while this one waited replaces it.
      if (choice !== choicesRef.current) return
      const background: ApiRequestConfig = { backgroundRequest: true }
      await api.put("/users/me", { notification_language: language }, background)
    },
  })

  return (language: SupportedLanguage) => {
    // Nothing is sent for a visitor who is not signed in.
    if (!captureOperation()()) return
    const isSameSession = captureSessionEpoch()
    const choice = (choicesRef.current += 1)
    clearTimeout(quietRef.current)
    // Not cleared on unmount: leaving the settings must not lose the choice.
    quietRef.current = setTimeout(() => {
      if (isSameSession()) mutate({ language, choice })
    }, ACCOUNT_LANGUAGE_QUIET_MS)
  }
}
