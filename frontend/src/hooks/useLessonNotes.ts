/** Account-scoped offline lesson notes. Legacy lesson-only keys are never read. */
import { useState, useEffect, useCallback, useRef } from "react"
import { get, set, del } from "idb-keyval"
import { logError } from "@/app/logger"
import { getDatabaseLazily } from "@/db/lazy"
import { useAuthStore } from "@/stores/useAuthStore"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { lessonNoteId, lessonNoteKey } from "@/utils/accountLocalData"
import { useDebounced } from "./useDebounced"

export interface LessonNote {
  text: string
  updatedAt: number
}
type ScopedNote = { key: string | null; note: LessonNote | null }
type PendingNoteWrite = {
  key: string
  lessonId: string
  owner: string
  snapshot: ScopedNote
  sessionIsCurrent: () => boolean
}
const noteId = lessonNoteId
const selectOwner = getConfirmedUserId

// Serialize each namespace so a late write can be rolled back without deleting
// a newer note. Different accounts never share a persistence key. A key's set
// holds its writes in queue order until each settles; a load walks the live set,
// so it also waits for a write queued after it started.
const writes = new Map<string, Set<Promise<void>>>()
function writesFor(key: string) {
  const queued = writes.get(key) ?? new Set<Promise<void>>()
  writes.set(key, queued)
  return queued
}
function persistNote(key: string, lesson: string, note: LessonNote | null, owns: () => boolean) {
  const session = captureSessionEpoch()
  const isCurrent = () => session() && owns()
  const queued = writesFor(key)
  const pending = ([...queued].pop() ?? Promise.resolve()).then(async () => {
    if (!isCurrent()) return
    try {
      const db = await getDatabaseLazily()
      if (isCurrent()) {
        if (note?.text.trim()) {
          const saved = await db.notes.upsert({
            id: key,
            lesson_id: lesson,
            text: note.text,
            updated_at: note.updatedAt,
            is_synced: false,
          })
          if (!isCurrent()) await saved.remove()
        } else {
          const row = await db.notes.findOne(key).exec()
          if (isCurrent() && row) await row.remove()
        }
      }
    } catch {
      // idb-keyval remains available when the optional RxDB runtime is offline.
    }
    if (!isCurrent()) return
    try {
      if (note?.text.trim()) {
        await set(lessonNoteKey(key), note)
        if (!isCurrent()) await del(lessonNoteKey(key))
      } else await del(lessonNoteKey(key))
    } catch (err) {
      logError("[schedule:notes]", err)
    }
  })
  queued.add(pending)
  void pending.finally(() => queued.delete(pending))
}

function persistPendingNote(pending: PendingNoteWrite) {
  const owns = () =>
    pending.sessionIsCurrent() && selectOwner(useAuthStore.getState()) === pending.owner
  if (owns()) persistNote(pending.key, pending.lessonId, pending.snapshot.note, owns)
}

export function useLessonNotes(lessonId: string | null | undefined) {
  const owner = useAuthStore(selectOwner)
  const key = owner && lessonId ? noteId(owner, lessonId) : null
  const [state, setState] = useState<ScopedNote>({ key: null, note: null })
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const debounced = useDebounced(state, "default")
  const lastSavedRef = useRef<ScopedNote | null>(null)
  const pendingWriteRef = useRef<PendingNoteWrite | null>(null)
  const editRevisionRef = useRef(0)
  const editSessionRef = useRef<(() => boolean) | null>(null)

  useEffect(() => {
    let editRevisionAtStart = editRevisionRef.current
    let active = true
    const ownsAccount = () => active && selectOwner(useAuthStore.getState()) === owner
    const pending = pendingWriteRef.current
    if (
      pending &&
      pending.key === key &&
      pending.lessonId === lessonId &&
      pending.owner === owner &&
      pending.sessionIsCurrent() &&
      selectOwner(useAuthStore.getState()) === owner
    ) {
      // A layout-effect edit precedes this passive load; keep the newer edit.
      setState(pending.snapshot)
      lastSavedRef.current = null
      setLoadingKey(null)
      return
    }
    setState({ key, note: null })
    lastSavedRef.current = null
    setLoadingKey(key)
    if (!key) return
    async function load() {
      const sessionIsCurrent = captureSessionEpoch()
      const owns = () => ownsAccount() && sessionIsCurrent()
      // True when this pass must stop: its effect is gone or its account changed,
      // or the session was renewed and a new pass has taken over.
      const restartIfStale = () => {
        if (!ownsAccount()) return true
        if (sessionIsCurrent()) return false
        // A draft typed under the session that has ended is dropped.
        if (editSessionRef.current && !editSessionRef.current()) {
          if (pendingWriteRef.current?.key === key) pendingWriteRef.current = null
          editRevisionAtStart = editRevisionRef.current
          setState({ key, note: null })
        }
        void load()
        return true
      }
      for (const pendingWrite of writesFor(key!)) {
        if (!owns()) break
        await pendingWrite
      }
      if (restartIfStale()) return
      let loaded: LessonNote | null = null
      try {
        const db = await getDatabaseLazily()
        if (restartIfStale()) return
        const row = await db.notes.findOne(key!).exec()
        if (row) loaded = { text: row.text, updatedAt: row.updated_at }
      } catch {
        /* fall back to IndexedDB */
      }
      if (restartIfStale()) return
      if (!loaded)
        loaded = (await get<LessonNote>(lessonNoteKey(key!)).catch(() => undefined)) ?? null
      if (restartIfStale()) return
      if (editRevisionRef.current !== editRevisionAtStart) {
        setLoadingKey(null)
        return
      }
      const next = { key, note: loaded }
      lastSavedRef.current = next
      setState(next)
      setLoadingKey(null)
    }
    void load()
    return () => {
      active = false
    }
  }, [key, lessonId, owner])

  useEffect(() => {
    const effectKey = key
    const effectLessonId = lessonId
    const effectOwner = owner
    return () => {
      const pending = pendingWriteRef.current
      if (
        !pending ||
        pending.key !== effectKey ||
        pending.lessonId !== effectLessonId ||
        pending.owner !== effectOwner
      )
        return
      pendingWriteRef.current = null
      persistPendingNote(pending)
    }
  }, [key, lessonId, owner])

  useEffect(() => {
    const pending = pendingWriteRef.current
    // Without an account or a lesson the key is null, while a pending write's
    // snapshot always carries one, so the key and snapshot checks stop that pass.
    if (
      loadingKey === key ||
      debounced.key !== key ||
      // A slow load can make the empty loading state the debounced value.
      // Persist only if that value still describes the current state.
      debounced !== state ||
      debounced === lastSavedRef.current ||
      pending?.snapshot !== debounced
    )
      return
    lastSavedRef.current = debounced
    pendingWriteRef.current = null
    persistPendingNote(pending)
  }, [debounced, state, key, loadingKey])

  const setNote = useCallback(
    (text: string) => {
      if (owner && key && lessonId && selectOwner(useAuthStore.getState()) === owner) {
        const snapshot = { key, note: { text, updatedAt: Date.now() } }
        const previous = pendingWriteRef.current
        if (previous && previous.key !== key) {
          pendingWriteRef.current = null
          persistPendingNote(previous)
        }
        const sessionIsCurrent = captureSessionEpoch()
        editRevisionRef.current += 1
        editSessionRef.current = sessionIsCurrent
        pendingWriteRef.current = {
          key,
          lessonId,
          owner,
          snapshot,
          sessionIsCurrent,
        }
        setState(snapshot)
      }
    },
    [key, lessonId, owner]
  )

  const clearNote = useCallback(() => {
    if (!key || !lessonId || selectOwner(useAuthStore.getState()) !== owner) return
    editRevisionRef.current += 1
    editSessionRef.current = captureSessionEpoch()
    if (pendingWriteRef.current?.key === key) pendingWriteRef.current = null
    const next = { key, note: null }
    lastSavedRef.current = next
    setState(next)
    persistNote(key, lessonId, null, () => selectOwner(useAuthStore.getState()) === owner)
  }, [key, lessonId, owner])

  const note = state.key === key ? state.note : null
  return {
    note,
    isLoading: key !== null && loadingKey === key,
    setNote,
    clearNote,
    hasNote: !!note?.text.trim(),
  }
}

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
      const owns = () => ownsAccount() && sessionIsCurrent()
      const restartIfStale = () => {
        if (owns()) return false
        if (ownsAccount()) void load()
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
