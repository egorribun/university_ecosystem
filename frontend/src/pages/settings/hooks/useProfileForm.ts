import { useCallback, useEffect, useRef, useState } from "react"

import api from "@/api/client"
import { useAuth } from "@/contexts/AuthContext"
import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import type { SnackbarKey, SnackbarState } from "@/components/profile/profileUtils"
import type { User } from "@/types/User"

interface UseProfileFormOptions {
  /** `?edit=1` asked for edit mode (deep link or the legacy /profile?edit=1). */
  editRequested?: boolean
  /** Called whenever edit mode ends so the caller can drop the edit request. */
  onEditEnd?: () => void
}

type ValidationDetail = string | Array<{ msg?: string; message?: string }>

/**
 * Inline profile editing for the Settings Account tab: the draft fields, the
 * `/users/me` save and the copy-contact actions, each bound to the session
 * and account that started it.
 */
export function useProfileForm({ editRequested = false, onEditEnd }: UseProfileFormOptions = {}) {
  const { user, setUser } = useAuth()
  const captureOperation = useProfileSessionGuard()
  const [snackbar, setSnackbar] = useState<SnackbarState | null>(null)
  const [edit, setEdit] = useState(editRequested)
  const [fullName, setFullName] = useState(user?.full_name || "")
  const [email, setEmail] = useState(user?.email || "")
  const [about, setAbout] = useState(user?.profile_detail?.about || "")
  const [recordBookNumber, setRecordBookNumber] = useState(
    user?.education_path?.record_book_number || ""
  )
  const [status, setStatus] = useState(user?.profile_detail?.status || "")
  const [institute, setInstitute] = useState(user?.education_path?.institute || "")
  const [course, setCourse] = useState(user?.education_path?.course || "")
  const [educationLevel, setEducationLevel] = useState(user?.education_path?.education_level || "")
  const [track, setTrack] = useState(user?.education_path?.track || "")
  const [program, setProgram] = useState(user?.education_path?.program || "")
  const [telegram, setTelegram] = useState(user?.profile_detail?.telegram || "")
  const [achievements, setAchievements] = useState(user?.profile_detail?.achievements || "")
  const [department, setDepartment] = useState(user?.profile_detail?.department || "")
  const [position, setPosition] = useState(user?.profile_detail?.position || "")
  const [saving, setSaving] = useState(false)
  const initializedEditorUserIdRef = useRef(user?.id ?? null)

  const initEditFields = useCallback(() => {
    setFullName(user?.full_name || "")
    setEmail(user?.email || "")
    setAbout(user?.profile_detail?.about || "")
    setRecordBookNumber(user?.education_path?.record_book_number || "")
    setStatus(user?.profile_detail?.status || "")
    setInstitute(user?.education_path?.institute || "")
    setCourse(user?.education_path?.course || "")
    setEducationLevel(user?.education_path?.education_level || "")
    setTrack(user?.education_path?.track || "")
    setProgram(user?.education_path?.program || "")
    setTelegram(user?.profile_detail?.telegram || "")
    setAchievements(user?.profile_detail?.achievements || "")
    setDepartment(user?.profile_detail?.department || "")
    setPosition(user?.profile_detail?.position || "")
  }, [user])

  useEffect(() => {
    if (!user) {
      initializedEditorUserIdRef.current = null
      initEditFields()
      return
    }

    // An edit deep link can enter edit mode before authentication finishes.
    // Populate the editor when that user first arrives, while preserving any
    // in-progress edits during background refreshes for the same account.
    if (!edit || initializedEditorUserIdRef.current !== user.id) {
      initEditFields()
      initializedEditorUserIdRef.current = user.id
    }
  }, [user, edit, initEditFields])

  useEffect(() => {
    setSaving(false)
    setSnackbar(null)
  }, [captureOperation])

  useEffect(() => {
    if (editRequested) setEdit(true)
  }, [editRequested])

  const finishEditing = () => {
    setEdit(false)
    onEditEnd?.()
  }

  const handleSave = async () => {
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    setSaving(true)
    try {
      const response = await api.put<User>("/users/me", {
        full_name: fullName.trim(),
        profile_detail: {
          about,
          status,
          telegram,
          achievements,
          department,
          position,
        },
        education_path: {
          record_book_number: recordBookNumber,
          institute,
          course,
          education_level: educationLevel,
          track,
          program,
        },
      })
      if (!isCurrent() || response.data.id !== user?.id) return
      setUser(response.data)
      finishEditing()
      setSnackbar({ key: "profileUpdated", severity: "success" })
    } catch (error: unknown) {
      if (!isCurrent()) return
      let messageKey: SnackbarKey | undefined = "error"
      let messageText: string | undefined

      if (error && typeof error === "object" && "response" in error) {
        const axiosError = error as { response: { data: { detail?: ValidationDetail } } }
        const detail = axiosError.response?.data?.detail

        if (detail) {
          if (typeof detail === "string") {
            messageKey = undefined
            messageText = detail
          } else if (Array.isArray(detail)) {
            messageKey = undefined
            messageText = detail
              .map((validationError) => validationError.msg || validationError.message)
              .filter(Boolean)
              .join("; ")
          }
        }
      }
      setSnackbar({ key: messageKey, message: messageText, severity: "error" })
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  const copyContact = async (value: string | null | undefined) => {
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    setSnackbar(null)
    try {
      if (!value || typeof navigator.clipboard?.writeText !== "function") {
        setSnackbar({ key: "error", severity: "error" })
        return
      }
      await navigator.clipboard.writeText(value)
      if (isCurrent()) setSnackbar({ key: "copied", severity: "success" })
    } catch {
      if (isCurrent()) setSnackbar({ key: "error", severity: "error" })
    }
  }

  const closeSnackbar = useCallback(() => setSnackbar(null), [])

  return {
    user,
    edit,
    startEditing: () => setEdit(true),
    cancelEditing: finishEditing,
    handleSave,
    saving,
    copyContact,
    snackbar,
    closeSnackbar,
    fields: {
      fullName,
      setFullName,
      email,
      setEmail,
      telegram,
      setTelegram,
      about,
      setAbout,
      recordBookNumber,
      setRecordBookNumber,
      status,
      setStatus,
      institute,
      setInstitute,
      course,
      setCourse,
      educationLevel,
      setEducationLevel,
      track,
      setTrack,
      program,
      setProgram,
      achievements,
      setAchievements,
      department,
      setDepartment,
      position,
      setPosition,
    },
  }
}
