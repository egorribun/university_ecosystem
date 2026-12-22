/** Queries behind the link between a lesson and its teacher's account. */
import type { QueryFunctionContext } from "@tanstack/react-query"

import api from "@/api/client"
import type { TeacherAccountOut, UnlinkedTeacherOut } from "@/api/generated"
import type { Lesson } from "@/components/schedule/scheduleUtils"

const STALE_TIME_MS = 60_000

const listOf = <T>(data: unknown): T[] => (Array.isArray(data) ? (data as T[]) : [])

export const OWN_LESSONS_QUERY_KEY = ["schedule", "own-lessons"] as const

/** The lessons linked to the signed-in teacher, each named by its group. */
export const ownLessonsQueryOptions = (userId: string | null, language: string) => ({
  queryKey: [...OWN_LESSONS_QUERY_KEY, userId, language] as const,
  queryFn: async ({ signal }: QueryFunctionContext): Promise<Lesson[]> =>
    listOf<Lesson>((await api.get("/schedule/mine", { signal })).data),
  staleTime: STALE_TIME_MS,
  networkMode: "online" as const,
})

// Account addresses stay out of the persisted cache.
export const teacherAccountsQueryOptions = (userId: string | null) => ({
  queryKey: ["schedule", "teacher-accounts", userId] as const,
  queryFn: async ({ signal }: QueryFunctionContext): Promise<TeacherAccountOut[]> =>
    listOf<TeacherAccountOut>((await api.get("/schedule/teacher-accounts", { signal })).data),
  staleTime: STALE_TIME_MS,
  meta: { persist: false },
})

export const unlinkedTeachersQueryOptions = (userId: string | null) => ({
  queryKey: ["schedule", "unlinked-teachers", userId] as const,
  queryFn: async ({ signal }: QueryFunctionContext): Promise<UnlinkedTeacherOut[]> =>
    listOf<UnlinkedTeacherOut>((await api.get("/schedule/unlinked-teachers", { signal })).data),
  staleTime: STALE_TIME_MS,
  meta: { persist: false },
})
