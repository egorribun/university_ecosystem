/** Account-scoped offline lesson notes. Legacy lesson-only keys are never read. */
import { useState, useEffect } from "react"
import { get } from "idb-keyval"
import { getDatabaseLazily } from "@/db/lazy"
import { useAuthStore } from "@/stores/useAuthStore"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { lessonNoteId, lessonNoteKey } from "@/utils/accountLocalData"

export interface LessonNote {
  text: string
  updatedAt: number
}
const noteId = lessonNoteId
const selectOwner = getConfirmedUserId

export function useLessonNotesMap(lessonIds: string[]) {
  const owner = useAuthStore(selectOwner)
  const depKey = JSON.stringify(lessonIds)
  const [state, setState] = useState<{ scope: string; map: Map<string, boolean> } | null>(null)
  const scope = JSON.stringify([owner, depKey])
  useEffect(() => {
    if (!owner || lessonIds.length === 0) return
    let active = true
    const ownsAccount = () => active && selectOwner(useAuthStore.getState()) === owner
    async function load() {
      const sessionIsCurrent = captureSessionEpoch()
      // True when this pass must stop: its effect is gone or its account changed,
      // or the session was renewed and a new pass has taken over.
      const restartIfStale = () => {
        if (!ownsAccount()) return true
        if (sessionIsCurrent()) return false
        void load()
        return true
      }
      const map = new Map<string, boolean>()
      const ids = lessonIds.map((id) => noteId(owner!, id))
      try {
        const db = await getDatabaseLazily()
        if (restartIfStale()) return
        const rows = await db.notes.find({ selector: { id: { $in: ids } } }).exec()
        rows.forEach((row) => {
          if (row.text?.trim()) map.set(row.lesson_id, true)
        })
      } catch {
        /* fall back to IndexedDB */
      }
      if (restartIfStale()) return
      await Promise.all(
        lessonIds.map(async (id) => {
          if (!map.has(id)) {
            const stored = await get<LessonNote>(lessonNoteKey(noteId(owner!, id))).catch(
              () => undefined
            )
            map.set(id, !!stored?.text.trim())
          }
        })
      )
      if (restartIfStale()) return
      setState({ scope, map })
    }
    void load()
    return () => {
      active = false
    }
  }, [depKey, owner, scope]) // eslint-disable-line react-hooks/exhaustive-deps -- stable serialized lesson IDs
  return state?.scope === scope ? state.map : new Map<string, boolean>()
}
