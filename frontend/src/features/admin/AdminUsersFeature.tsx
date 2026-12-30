import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { isAxiosError } from "axios"
import { Trash2, X } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { DataTableColumnDef } from "@/components/ui/data-table/dataTableFeatures"
import { useQueryClient } from "@tanstack/react-query"
// Debounce text filters.
import { useDebounced } from "@/hooks/useDebounced"

import api from "@/api/client"
// TanStack Query factories for the admin users + groups
// endpoints. deferral.
import {
  invalidateAllAdminUsers,
  useAdminGroupsQuery,
  useAdminUsersQuery,
  type AdminUser,
  type AdminUserFilters,
  type UserRole,
} from "@/api/hooks/adminUsers"
import { useAuth } from "@/contexts/AuthContext"
import { buildAvatarUrl } from "@/utils/avatar"
import { cn } from "@/utils/cn"
import { SectionCard, Avatar, Alert, Snackbar } from "@/components/settings"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { DataTable } from "@/components/ui/data-table/DataTable"
import { DataTableColumnHeader } from "@/components/ui/data-table/DataTableColumnHeader"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { StepUpDialog } from "@/components/mfa/StepUpDialog"
import { useStepUpAction } from "@/hooks/useStepUpAction"
import {
  captureSessionEpoch,
  getServerSessionIdentitySnapshot,
  getSessionIdentitySnapshot,
  subscribeSessionIdentity,
} from "@/stores/sessionEpoch"
import { TeacherLinksCard } from "./components/TeacherLinksCard"

type UserFilters = AdminUserFilters
type MutationScope = `group:${string}:group_id` | `delete:${string}`

/** Native selects share the flat Input surface, border and focus treatment. */
const selectClassName =
  "min-h-11 rounded-lg border border-border-subtle bg-surface px-3 text-sm text-text-primary transition-colors focus:border-border-focus focus:outline-none input-focus-glow"
const fieldLabelClassName = "text-sm font-medium text-text-secondary"
const roleBadgeClassName =
  "inline-flex items-center rounded-full bg-brand-subtle px-2.5 py-0.5 text-xs font-medium text-brand"
const deleteButtonClassName =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-error-text transition-colors hover:bg-error-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error-text focus-visible:ring-offset-2"

function groupMutationScope(userId: string): MutationScope {
  return `group:${userId}:group_id`
}

function deleteMutationScope(userId: string): MutationScope {
  return `delete:${userId}`
}

/** The API answers 428 when an account mutation needs a fresh MFA verification. */
const isStepUpError = (error: unknown): boolean =>
  isAxiosError(error) && error.response?.status === 428

const userDisplayName = (user: AdminUser) => user.full_name?.trim() || user.email

/**
 * AdminUsersFeature — orchestrator.
 *
 * Migrated from `pages/AdminUsers.tsx` (322 lines) to match the
 * features/activity/ pattern. The page is now a thin
 * <Layout><FeatureErrorBoundary> wrapper; the feature owns content + state.
 *
 * Data layer: TanStack Query factories at @/api/hooks/adminUsers
 * (useAdminUsersQuery + useAdminGroupsQuery + invalidateAllAdminUsers).
 *  (features/admin/ structure migration).
 */
export function AdminUsersFeature() {
  const queryClient = useQueryClient()
  const [filters, setFilters] = useState<UserFilters>({ full_name: "", group_id: "", role: "" })
  // Debounce text filter to prevent API spam on every keystroke.
  // Admin filters use validation preset (350ms).
  const debouncedFilters = useDebounced(filters, "validation")
  // UseAdminUsersQuery + useAdminGroupsQuery replace previous
  // useCallback fetchUsers/fetchGroups + useState + useEffect chain. Cache
  // identity preserved via factory queryKey ["admin", "users", filters] +
  // ["admin", "groups"]. Mutation paths invalidate via invalidateAllAdminUsers.
  const usersQuery = useAdminUsersQuery(debouncedFilters)
  const users = usersQuery.data ?? []
  // A failed first load is not an empty result: it gets its own message.
  const usersUnavailable = usersQuery.isError && usersQuery.data === undefined
  const groupsQuery = useAdminGroupsQuery()
  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data])
  const groupsUnavailable = groupsQuery.isError && groupsQuery.data === undefined
  const { user: userContext } = useAuth()
  const { dialogId, openStepUpFor, closeStepUp, completeStepUp } = useStepUpAction()
  const actingUserId = userContext?.id
  const sessionIdentity = useSyncExternalStore(
    subscribeSessionIdentity,
    getSessionIdentitySnapshot,
    getServerSessionIdentitySnapshot
  )
  const { t } = useTranslation("admin")
  const [userToDelete, setUserToDelete] = useState<AdminUser | null>(null)
  const [confirmDeleteName, setConfirmDeleteName] = useState("")
  const [deletingMutationScope, setDeletingMutationScope] = useState<MutationScope | null>(null)
  const [mutationErrors, setMutationErrors] = useState<Map<MutationScope, true>>(() => new Map())
  const latestMutationRequestIds = useRef(new Map<MutationScope, number>())
  const nextMutationRequestId = useRef(0)
  const inFlightDeletesRef = useRef<Set<string>>(new Set())
  const isDeleting =
    userToDelete !== null && deletingMutationScope === deleteMutationScope(userToDelete.id)

  useEffect(() => {
    latestMutationRequestIds.current.clear()
    inFlightDeletesRef.current.clear()
    setMutationErrors(new Map())
    setUserToDelete(null)
    setConfirmDeleteName("")
    setDeletingMutationScope(null)
  }, [actingUserId, sessionIdentity])

  const clearMutationError = useCallback(() => setMutationErrors(new Map()), [])
  const clearMutationErrorFor = useCallback((scope: MutationScope) => {
    setMutationErrors((currentErrors) => {
      const nextErrors = new Map(currentErrors)
      nextErrors.delete(scope)
      return nextErrors
    })
  }, [])
  const beginMutation = useCallback(
    (scope: MutationScope) => {
      const requestId = nextMutationRequestId.current + 1
      nextMutationRequestId.current = requestId
      latestMutationRequestIds.current.set(scope, requestId)
      clearMutationErrorFor(scope)
      return requestId
    },
    [clearMutationErrorFor]
  )
  const reportMutationError = useCallback((scope: MutationScope) => {
    setMutationErrors((currentErrors) => {
      const nextErrors = new Map(currentErrors)
      nextErrors.set(scope, true)
      return nextErrors
    })
  }, [])

  const roleOptions: Record<UserRole, string> = useMemo(
    () => ({
      student: t("users.roles.student"),
      teacher: t("users.roles.teacher"),
      admin: t("users.roles.admin"),
    }),
    [t]
  )

  const handleGroupChange = useCallback(
    async (userId: string, groupId: string, options?: { skipStepUp?: boolean }) => {
      const scope = groupMutationScope(userId)
      const requestId = beginMutation(scope)
      const ownsSession = captureSessionEpoch()
      const nextGroup = groupId || null
      try {
        await api.patch(`/users/${userId}`, { group_id: nextGroup })
        // A superseded change that the server took still has to show in the list.
        if (ownsSession()) void invalidateAllAdminUsers(queryClient)
      } catch (error) {
        if (!ownsSession() || latestMutationRequestIds.current.get(scope) !== requestId) return
        if (!options?.skipStepUp && isStepUpError(error)) {
          // Verify MFA first, then send the same change once. A superseded change
          // must not take the dialog over and be sent after the newer one.
          openStepUpFor(() => handleGroupChange(userId, groupId, { skipStepUp: true }))
          return
        }
        reportMutationError(scope)
      }
    },
    [beginMutation, openStepUpFor, queryClient, reportMutationError]
  )

  const handleDelete = useCallback((user: AdminUser) => {
    setConfirmDeleteName(userDisplayName(user))
    setUserToDelete(user)
  }, [])

  const executeDelete = useCallback(
    async (userId: string, options?: { skipStepUp?: boolean }) => {
      if (inFlightDeletesRef.current.has(userId)) return
      inFlightDeletesRef.current.add(userId)
      const scope = deleteMutationScope(userId)
      const requestId = beginMutation(scope)
      const ownsSession = captureSessionEpoch()
      setDeletingMutationScope(scope)
      try {
        await api.delete(`/users/${userId}`)
        if (!ownsSession() || latestMutationRequestIds.current.get(scope) !== requestId) return
        void invalidateAllAdminUsers(queryClient)
        setUserToDelete((currentUser) => (currentUser?.id === userId ? null : currentUser))
      } catch (error) {
        if (!ownsSession() || latestMutationRequestIds.current.get(scope) !== requestId) return
        if (!options?.skipStepUp && isStepUpError(error)) {
          // The deletion was already confirmed: close that dialog, verify MFA,
          // then send it once more without asking again. A late refusal of a
          // previous administrator must not close the dialog now open.
          setUserToDelete((currentUser) => (currentUser?.id === userId ? null : currentUser))
          openStepUpFor(() => executeDelete(userId, { skipStepUp: true }))
          return
        }
        reportMutationError(scope)
      } finally {
        if (ownsSession() && latestMutationRequestIds.current.get(scope) === requestId) {
          inFlightDeletesRef.current.delete(userId)
          setDeletingMutationScope((currentScope) => (currentScope === scope ? null : currentScope))
        }
      }
    },
    [beginMutation, openStepUpFor, queryClient, reportMutationError]
  )

  const handleFilterChange = useCallback(
    (field: keyof UserFilters) => (event: React.ChangeEvent<HTMLInputElement>) => {
      setFilters((previousFilters) => ({ ...previousFilters, [field]: event.target.value }))
    },
    []
  )

  const handleRoleChange = (value: UserRole | "") => {
    setFilters((previousFilters) => ({ ...previousFilters, role: value }))
  }

  const handleGroupFilterChange = (value: string) => {
    setFilters((previousFilters) => ({ ...previousFilters, group_id: value }))
  }

  const columns = useMemo<DataTableColumnDef<AdminUser>[]>(
    () => [
      {
        accessorKey: "avatar_url",
        enableSorting: false,
        header: t("users.table.avatar"),
        cell: ({ row }) => (
          <Avatar
            src={buildAvatarUrl(row.original.avatar_url, row.original.id)}
            alt={userDisplayName(row.original)}
            className="h-10 w-10"
          />
        ),
      },
      {
        accessorKey: "full_name",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("users.table.fullName")} />
        ),
        cell: ({ row }) => (
          <div className="font-medium text-text-primary">{userDisplayName(row.original)}</div>
        ),
      },
      {
        accessorKey: "email",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("users.table.email")} />
        ),
        cell: ({ row }) => <div className="text-text-secondary">{row.getValue("email")}</div>,
      },
      {
        accessorKey: "role",
        enableSorting: false,
        header: t("users.table.role"),
        cell: ({ row }) => (
          <span className={roleBadgeClassName}>{roleOptions[row.original.role]}</span>
        ),
      },
      {
        accessorKey: "group_id",
        enableSorting: false,
        header: t("users.table.group"),
        cell: ({ row }) => {
          const user = row.original
          if (user.role === "teacher" || user.role === "admin") return null

          return (
            <select
              value={user.group_id ? String(user.group_id) : ""}
              onChange={(event) => void handleGroupChange(user.id, event.target.value)}
              disabled={groupsUnavailable}
              className={selectClassName}
              aria-label={t("users.table.groupFor", { name: userDisplayName(user) })}
            >
              <option value="">-</option>
              {groupsUnavailable && user.group_id ? (
                <option value={String(user.group_id)}>{t("users.table.groupUnavailable")}</option>
              ) : null}
              {groups.map((group) => (
                <option value={String(group.id)} key={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          )
        },
      },
      {
        id: "actions",
        header: t("users.table.actions"),
        cell: ({ row }) => {
          if (row.original.id === userContext?.id) return null
          return (
            <div className="text-right">
              <button
                type="button"
                onClick={() => void handleDelete(row.original)}
                className={deleteButtonClassName}
                aria-label={t("users.table.deleteUserFor", { name: userDisplayName(row.original) })}
                title={t("users.table.deleteUserFor", { name: userDisplayName(row.original) })}
              >
                <Trash2 className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
          )
        },
      },
    ],
    [t, roleOptions, groups, groupsUnavailable, handleGroupChange, handleDelete, userContext?.id]
  )

  return (
    <>
      <div className="w-full pb-12">
        <div className="mx-auto max-w-(--layout-max-wide) px-fluid-x py-(--fluid-py)">
          <div className="mb-6 flex flex-col gap-6">
            <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
              {t("users.title")}
            </h1>

            <SectionCard className="flex-row flex-wrap items-end gap-4">
              {/* Same label, height and surface as the two select filters. */}
              <div className="flex flex-col gap-1.5 min-w-(--min-w-sidebar) flex-1">
                <label htmlFor="full-name-filter" className={fieldLabelClassName}>
                  {t("users.filters.fullName")}
                </label>
                <Input
                  id="full-name-filter"
                  type="search"
                  size="sm"
                  fullWidth
                  autoComplete="off"
                  value={filters.full_name}
                  onChange={handleFilterChange("full_name")}
                />
              </div>
              <div className="flex flex-col gap-1.5 min-w-(--min-w-field) flex-1">
                <label htmlFor="group-filter" className={fieldLabelClassName}>
                  {t("users.filters.group")}
                </label>
                <select
                  id="group-filter"
                  value={filters.group_id}
                  onChange={(e) => handleGroupFilterChange(e.target.value)}
                  disabled={groupsUnavailable}
                  className={selectClassName}
                >
                  <option value="">{t("users.filters.all")}</option>
                  {groups.map((group) => (
                    <option value={String(group.id)} key={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1.5 min-w-(--min-w-field) flex-1">
                <label htmlFor="role-filter" className={fieldLabelClassName}>
                  {t("users.filters.role")}
                </label>
                <select
                  id="role-filter"
                  value={filters.role}
                  onChange={(e) => handleRoleChange(e.target.value as UserRole | "")}
                  className={selectClassName}
                >
                  <option value="">{t("users.filters.all")}</option>
                  <option value="student">{roleOptions.student}</option>
                  <option value="teacher">{roleOptions.teacher}</option>
                  <option value="admin">{roleOptions.admin}</option>
                </select>
              </div>
            </SectionCard>
            {groupsUnavailable ? (
              <Alert severity="error">{t("users.groupsLoadError")}</Alert>
            ) : null}
          </div>

          {usersQuery.isPending ? (
            <p role="status" className="py-8 text-center text-sm text-text-secondary">
              {t("common:loading")}
            </p>
          ) : usersUnavailable ? (
            <Alert severity="error">{t("users.loadError")}</Alert>
          ) : (
            <>
              {/* Desktop Table - Hidden on mobile, valid since we have cards for mobile */}
              <div className="hidden md:block">
                <DataTable
                  columns={columns}
                  data={users}
                  autoResetPageIndex={false}
                  resetKey={JSON.stringify(debouncedFilters)}
                />
              </div>

              {/* Mobile Cards */}
              <div className="grid grid-cols-1 gap-4 md:hidden">
                {users.length === 0 ? (
                  <p className="py-8 text-center text-sm text-text-secondary">
                    {t("common:noResults")}
                  </p>
                ) : null}
                {users.map((user) => (
                  <SectionCard
                    key={user.id}
                    className="relative flex-row items-center gap-4 px-4 py-4"
                  >
                    <Avatar
                      src={buildAvatarUrl(user.avatar_url, user.id)}
                      alt={userDisplayName(user)}
                      className="h-12 w-12"
                    />
                    <div className="flex flex-1 flex-col min-w-0 pr-11">
                      {/* A truncated value stays readable on hover. */}
                      <h3
                        className="truncate text-sm font-medium text-text-primary"
                        title={userDisplayName(user)}
                      >
                        {userDisplayName(user)}
                      </h3>
                      <p className="truncate text-sm text-text-secondary" title={user.email}>
                        {user.email}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className={roleBadgeClassName}>{roleOptions[user.role]}</span>
                        {user.role !== "teacher" && user.role !== "admin" && (
                          <select
                            value={user.group_id ? String(user.group_id) : ""}
                            onChange={(event) =>
                              void handleGroupChange(user.id, event.target.value)
                            }
                            disabled={groupsUnavailable}
                            className={cn(selectClassName, "max-w-full min-w-0")}
                            aria-label={t("users.table.groupFor", { name: userDisplayName(user) })}
                          >
                            <option value="">-</option>
                            {groupsUnavailable && user.group_id ? (
                              <option value={String(user.group_id)}>
                                {t("users.table.groupUnavailable")}
                              </option>
                            ) : null}
                            {groups.map((group) => (
                              <option value={String(group.id)} key={group.id}>
                                {group.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    </div>
                    {user.id !== userContext?.id && (
                      <button
                        type="button"
                        onClick={() => void handleDelete(user)}
                        className={cn(deleteButtonClassName, "absolute top-3 right-3")}
                        aria-label={t("users.table.deleteUserFor", { name: userDisplayName(user) })}
                        title={t("users.table.deleteUserFor", { name: userDisplayName(user) })}
                      >
                        <Trash2 className="h-5 w-5" aria-hidden="true" />
                      </button>
                    )}
                  </SectionCard>
                ))}
              </div>

              {/* The list is paged by the API; further pages load on request. */}
              {usersQuery.isFetchNextPageError ? (
                <div className="mt-4">
                  <Alert severity="error">{t("common:errors.generic")}</Alert>
                </div>
              ) : null}
              {usersQuery.hasNextPage ? (
                <div className="mt-4 flex justify-center">
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    loading={usersQuery.isFetchingNextPage}
                    onClick={() => void usersQuery.fetchNextPage()}
                  >
                    {t("common:buttons.loadMore")}
                  </Button>
                </div>
              ) : null}
            </>
          )}

          <TeacherLinksCard key={`${actingUserId ?? "none"}:${sessionIdentity}`} />
        </div>
      </div>
      <ConfirmDialog
        open={userToDelete !== null}
        title={t("users.confirmDelete")}
        message={t("users.confirmDeleteDescription", {
          name: userToDelete ? userDisplayName(userToDelete) : confirmDeleteName,
        })}
        confirmText={t("common:buttons.delete")}
        cancelText={t("common:buttons.cancel")}
        variant="danger"
        onConfirm={() => {
          if (userToDelete) void executeDelete(userToDelete.id)
        }}
        onCancel={() => setUserToDelete(null)}
        isLoading={isDeleting}
      />
      {dialogId !== null && (
        <StepUpDialog
          key={dialogId}
          open
          onClose={() => closeStepUp(dialogId)}
          onCompleted={() => completeStepUp(dialogId)}
        />
      )}
      <Snackbar
        open={mutationErrors.size > 0}
        message={t("common:errors.generic")}
        severity="error"
        onClose={clearMutationError}
        autoHideDuration={5000}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        <Alert severity="error">
          <span className="flex items-center justify-between gap-3">
            <span>{t("common:errors.generic")}</span>
            <button
              type="button"
              onClick={clearMutationError}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors hover:bg-error-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error-text focus-visible:ring-offset-2"
              aria-label={t("common:buttons.close")}
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </span>
        </Alert>
      </Snackbar>
    </>
  )
}
