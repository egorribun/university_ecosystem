import { useQueryClient } from "@tanstack/react-query"
import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { useSessionProfileRefresh } from "./useSessionProfileRefresh"
import { useState, useCallback, useRef, useMemo, useEffect } from "react"
import { useTranslation } from "react-i18next"

import api from "@/api/client"
import { useAuth } from "@/contexts/AuthContext"
import { resolveMediaUrl, addVersionParam } from "@/utils/media"
import type { SetSnackbar } from "@/pages/settings/types"
import { useObjectUrlPreview } from "./useObjectUrlPreview"
import { checkImageUpload } from "@/constants/uploads"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"

// Served by the app itself: img-src allows no third-party avatar service.
const DEFAULT_AVATAR = AVATAR_PLACEHOLDER_URL

const PROFILE_DEPENDENT_QUERY_KEYS = [
  ["chats"],
  ["messages"],
  ["admin", "users"],
  ["users", "search"],
  ["schedule", "teacher-accounts"],
  ["news"],
] as const

export function useAvatarUpload(setSnackbar: SetSnackbar) {
  const { t } = useTranslation(["settings", "common"])
  const { user } = useAuth()
  const queryClient = useQueryClient()
  const captureOperation = useProfileSessionGuard()
  const refreshUser = useSessionProfileRefresh()
  const refreshFailedMessage = t("settings:media.avatar.savedRefreshFailed")

  const invalidateProfileQueries = useCallback(() => {
    for (const queryKey of PROFILE_DEPENDENT_QUERY_KEYS) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }, [queryClient])

  const inputRef = useRef<HTMLInputElement | null>(null)
  const activeUploadRef = useRef<(() => boolean) | null>(null)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(Date.now())
  const { previewUrl, beginPreview, clearPreview } = useObjectUrlPreview()

  useEffect(() => {
    activeUploadRef.current = null
    clearPreview()
    setBusy(false)
  }, [captureOperation, clearPreview])

  const avatarUrl = user?.avatar_url ?? undefined

  const avatarSrc = useMemo(() => {
    const resolved = resolveMediaUrl(avatarUrl)
    return previewUrl ?? (resolved ? addVersionParam(resolved, version) : DEFAULT_AVATAR)
  }, [avatarUrl, previewUrl, version])

  const triggerPick = useCallback(() => {
    inputRef.current?.click()
  }, [])

  const upload = useCallback(
    async (file: File) => {
      const isCurrent = captureOperation()
      if (!isCurrent() || activeUploadRef.current?.()) return
      activeUploadRef.current = isCurrent
      setBusy(true)
      try {
        const refusal = await checkImageUpload(file)
        if (!isCurrent()) return
        if (refusal) {
          setSnackbar({
            text:
              refusal === "common:errors.emptyFile"
                ? t("common:errors.emptyFile")
                : refusal === "news:form.validation.imageFormats"
                  ? t("settings:media.validation.supportedFormats")
                  : t("settings:media.validation.fileTooLarge"),
            severity: "error",
          })
          return
        }

        beginPreview(file)
        const formData = new FormData()
        formData.append("file", file)
        await api.post("/users/me/avatar", formData, {
          headers: { "Content-Type": "multipart/form-data" },
        })
        if (!isCurrent()) return
        invalidateProfileQueries()
        // The refresh refuses an operation that is no longer current.
        let refreshedUser
        try {
          refreshedUser = await refreshUser(isCurrent)
        } catch {
          // A failed refresh is reported below, like a profile that did not come back.
        }
        if (!isCurrent()) return
        if (!refreshedUser) {
          setSnackbar({ text: refreshFailedMessage, severity: "warning" })
          return
        }
        // Keep cache-busting monotonic even when an upload and the initial
        // render happen within the same clock tick.  A repeated timestamp
        // would leave the browser serving the stale avatar URL.
        setVersion((current) => Math.max(Date.now(), current + 1))
        setSnackbar({
          text: t("settings:media.avatar.updated"),
          severity: "success",
        })
      } catch {
        if (!isCurrent()) return
        setSnackbar({
          text: t("settings:media.avatar.uploadFailed"),
          severity: "error",
        })
      } finally {
        if (activeUploadRef.current === isCurrent) activeUploadRef.current = null
        if (isCurrent()) {
          clearPreview()
          setBusy(false)
        }
      }
    },
    [
      beginPreview,
      captureOperation,
      clearPreview,
      invalidateProfileQueries,
      refreshFailedMessage,
      refreshUser,
      setSnackbar,
      t,
    ]
  )

  const remove = useCallback(async () => {
    const isCurrent = captureOperation()
    if (!isCurrent() || activeUploadRef.current?.()) return
    activeUploadRef.current = isCurrent
    setBusy(true)
    try {
      await api.delete("/users/me/avatar")
      if (!isCurrent()) return
      invalidateProfileQueries()
      let refreshedUser
      try {
        refreshedUser = await refreshUser(isCurrent)
      } catch {
        // A failed refresh is reported below, like a profile that did not come back.
      }
      if (!isCurrent()) return
      if (!refreshedUser) {
        setSnackbar({ text: refreshFailedMessage, severity: "warning" })
        return
      }
      setVersion((current) => Math.max(Date.now(), current + 1))
      setSnackbar({
        text: t("settings:media.avatar.deleted"),
        severity: "success",
      })
    } catch {
      if (!isCurrent()) return
      setSnackbar({
        text: t("settings:media.avatar.deleteFailed"),
        severity: "error",
      })
    } finally {
      if (activeUploadRef.current === isCurrent) activeUploadRef.current = null
      if (isCurrent()) setBusy(false)
    }
  }, [
    captureOperation,
    invalidateProfileQueries,
    refreshFailedMessage,
    refreshUser,
    setSnackbar,
    t,
  ])

  const handleError = useCallback((event: React.SyntheticEvent<HTMLImageElement>) => {
    const img = event.currentTarget
    img.onerror = null
    img.src = DEFAULT_AVATAR
  }, [])

  return {
    inputRef,
    busy,
    avatarSrc,
    triggerPick,
    upload,
    remove,
    handleError,
  }
}
