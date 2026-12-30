import { useQueryClient } from "@tanstack/react-query"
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

/** The editable values of an account, each field as its input shows it. */
const profileValues = (user: User | null) => ({
  full_name: user?.full_name || "",
  profile_detail: {
    about: user?.profile_detail?.about || "",
    status: user?.profile_detail?.status || "",
    telegram: user?.profile_detail?.telegram || "",
    achievements: user?.profile_detail?.achievements || "",
    department: user?.profile_detail?.department || "",
    position: user?.profile_detail?.position || "",
  },
  education_path: {
    record_book_number: user?.education_path?.record_book_number || "",
    institute: user?.education_path?.institute || "",
    course: user?.education_path?.course || "",
    education_level: user?.education_path?.education_level || "",
    track: user?.education_path?.track || "",
    program: user?.education_path?.program || "",
  },
})

/**
 * What the editor changed since it was filled. `/users/me` keeps every key it
 * is not sent, so an untouched field cannot write an older value over one that
 * was changed elsewhere in the meantime.
 */
const profileChanges = (
  filled: ReturnType<typeof profileValues>,
  draft: ReturnType<typeof profileValues>
) => {
  const changed = (before: Record<string, string>, after: Record<string, string>) => {
    const entries = Object.entries(after).filter(([key, value]) => value !== before[key])
    return entries.length > 0 ? Object.fromEntries(entries) : undefined
  }
  const name = draft.full_name.trim()
  return {
    full_name: name === filled.full_name.trim() ? undefined : name,
    profile_detail: changed(filled.profile_detail, draft.profile_detail),
    education_path: changed(filled.education_path, draft.education_path),
  }
}

export const PROFILE_DEPENDENT_QUERY_KEYS = [
  ["chats"],
  ["messages"],
  ["admin", "users"],
  ["users", "search"],
  ["schedule", "teacher-accounts"],
  ["news"],
] as const

/**
 * Inline profile editing for the Settings Account tab: the draft fields, the
 * `/users/me` save and the copy-contact actions, each bound to the session
 * and account that started it.
 */
export function useProfileForm({ editRequested = false, onEditEnd }: UseProfileFormOptions = {}) {
  const { user, setUser } = useAuth()
  const queryClient = useQueryClient()
  const captureOperation = useProfileSessionGuard()
  const [snackbar, setSnackbar] = useState<SnackbarState | null>(null)
  const [edit, setEdit] = useState(editRequested)
  // The account the editor was filled from: a save is compared with it.
  const filledFromRef = useRef(user)
  const [initial] = useState(() => profileValues(user))
  const [fullName, setFullName] = useState(initial.full_name)
  const [email, setEmail] = useState(user?.email || "")
  const [about, setAbout] = useState(initial.profile_detail.about)
  const [recordBookNumber, setRecordBookNumber] = useState(
    initial.education_path.record_book_number
  )
  const [status, setStatus] = useState(initial.profile_detail.status)
  const [institute, setInstitute] = useState(initial.education_path.institute)
  const [course, setCourse] = useState(initial.education_path.course)
  const [educationLevel, setEducationLevel] = useState(initial.education_path.education_level)
  const [track, setTrack] = useState(initial.education_path.track)
  const [program, setProgram] = useState(initial.education_path.program)
  const [telegram, setTelegram] = useState(initial.profile_detail.telegram)
  const [achievements, setAchievements] = useState(initial.profile_detail.achievements)
  const [department, setDepartment] = useState(initial.profile_detail.department)
  const [position, setPosition] = useState(initial.profile_detail.position)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const saveOpRef = useRef(0)
  const editSessionRef = useRef(0)
  const initializedEditorUserIdRef = useRef(user?.id ?? null)

  const initEditFields = useCallback(() => {
    filledFromRef.current = user
    const values = profileValues(user)
    setFullName(values.full_name)
    setEmail(user?.email || "")
    setAbout(values.profile_detail.about)
    setRecordBookNumber(values.education_path.record_book_number)
    setStatus(values.profile_detail.status)
    setInstitute(values.education_path.institute)
    setCourse(values.education_path.course)
    setEducationLevel(values.education_path.education_level)
    setTrack(values.education_path.track)
    setProgram(values.education_path.program)
    setTelegram(values.profile_detail.telegram)
    setAchievements(values.profile_detail.achievements)
    setDepartment(values.profile_detail.department)
    setPosition(values.profile_detail.position)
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
    saveOpRef.current += 1
    editSessionRef.current += 1
    savingRef.current = false
    setSaving(false)
    setSnackbar(null)
  }, [captureOperation])

  useEffect(() => {
    if (editRequested) setEdit(true)
  }, [editRequested])

  const finishEditing = () => {
    editSessionRef.current += 1
    setEdit(false)
    onEditEnd?.()
  }

  const handleSave = async () => {
    const isCurrent = captureOperation()
    if (!isCurrent() || savingRef.current) return
    savingRef.current = true
    const op = ++saveOpRef.current
    const saveSession = editSessionRef.current
    setSaving(true)
    try {
      const draft = {
        full_name: fullName,
        profile_detail: { about, status, telegram, achievements, department, position },
        education_path: {
          record_book_number: recordBookNumber,
          institute,
          course,
          education_level: educationLevel,
          track,
          program,
        },
      }
      const changes = profileChanges(profileValues(filledFromRef.current), draft)
      const response = await api.put<User>("/users/me", changes)
      if (!isCurrent() || response.data.id !== user?.id) return
      setUser(response.data)
      for (const queryKey of PROFILE_DEPENDENT_QUERY_KEYS) {
        void queryClient.invalidateQueries({ queryKey })
      }
      if (editSessionRef.current === saveSession) {
        finishEditing()
      }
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
      if (saveOpRef.current === op) {
        savingRef.current = false
        if (isCurrent()) setSaving(false)
      }
    }
  }

  const copyContact = async (value: string | null | undefined) => {
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    setSnackbar(null)
    try {
      if (!value) {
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
    startEditing: () => {
      editSessionRef.current += 1
      setEdit(true)
    },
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
