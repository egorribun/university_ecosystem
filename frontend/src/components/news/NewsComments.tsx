import { useState } from "react"
import { cn } from "@/utils/cn"
import {
  MessageSquare as CommentIcon,
  Edit2 as EditIcon,
  Trash2 as DeleteIcon,
  Send as SendIcon,
} from "lucide-react"
import { Button } from "@/components/ui/Button"
import { Textarea } from "@/components/ui/Textarea"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { OPTIMISTIC_COMMENT_ID_PREFIX, type NewsComment } from "@/hooks/useNewsInteraction"
import type { User } from "@/types/User"

const COMMENT_MAX_LENGTH = 1000

interface NewsCommentsProps {
  comments: NewsComment[]
  commentsCount?: number
  loadState?: {
    status: "loading" | "error" | "ready"
    retry: () => void
    isRetrying: boolean
  }
  user?: Pick<User, "id" | "role"> | null
  isCommenting: boolean
  addComment: (content: string) => void | Promise<unknown>
  updateComment: (id: string, content: string) => void | Promise<unknown>
  deleteComment: (id: string) => void | Promise<unknown>
  t: (key: string) => string
  /** Formats a comment instant; NewsDetail passes its campus-zone formatter (legacy prop name). */
  getMoscowDate: (date: string) => string
}

export function NewsComments({
  comments,
  commentsCount,
  loadState,
  user,
  isCommenting,
  addComment,
  updateComment,
  deleteComment,
  t,
  getMoscowDate,
}: NewsCommentsProps) {
  const [editingComment, setEditingComment] = useState<{
    id: string
    trigger: HTMLButtonElement
  } | null>(null)
  // Use the platform empty-string initializer so this state cannot drift from
  // the empty editor contract before the first comment is selected.
  const [editingCommentText, setEditingCommentText] = useState<string>(String)
  const [commentText, setCommentText] = useState("")
  const [deleteConfirmationId, setDeleteConfirmationId] = useState<string | null>(null)
  const [interactionError, setInteractionError] = useState(false)
  const [editPending, setEditPending] = useState(false)
  const commentsStatus = loadState?.status ?? "ready"
  const displayedCount =
    typeof commentsCount === "number" && Number.isSafeInteger(commentsCount) && commentsCount >= 0
      ? commentsCount
      : comments.length

  const handlePostComment = () => {
    setInteractionError(false)
    const submittedText = commentText
    let result: void | Promise<unknown>
    try {
      result = addComment(submittedText)
    } catch {
      setInteractionError(true)
      return
    }
    const clearSubmittedDraft = () =>
      setCommentText((current) => (current === submittedText ? "" : current))

    if (result && typeof result.then === "function") {
      void result.then(clearSubmittedDraft, () => setInteractionError(true))
      return
    }

    clearSubmittedDraft()
  }

  const handleUpdateComment = (id: string, triggerToRestore: HTMLButtonElement) => {
    setInteractionError(false)
    const closeAndRestoreFocus = () => {
      setEditingComment(null)
      requestAnimationFrame(() => triggerToRestore.focus())
    }
    try {
      const result = updateComment(id, editingCommentText)
      if (result && typeof result.then === "function") {
        setEditPending(true)
        void result.then(
          () => {
            setEditPending(false)
            closeAndRestoreFocus()
          },
          () => {
            setEditPending(false)
            setInteractionError(true)
          }
        )
      } else {
        closeAndRestoreFocus()
      }
    } catch {
      setInteractionError(true)
    }
  }

  return (
    <section
      aria-labelledby="comments-heading"
      className="w-full rounded-xl border border-border-subtle bg-surface p-6 shadow-xs sm:p-8"
    >
      {/* ── Section header ── */}
      <div className="flex items-center gap-3 mb-8">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-subtle text-brand">
          <CommentIcon size={20} />
        </div>
        <h2
          id="comments-heading"
          className="text-xl sm:text-2xl font-semibold tracking-tight text-text-primary"
        >
          {t("news:sections.comments")}
        </h2>
        <span className="px-2.5 py-0.5 rounded-full bg-brand-subtle text-xs font-medium tabular-nums text-brand">
          {displayedCount}
        </span>
      </div>

      {/* ── Comments list ── */}
      {interactionError && (
        <p role="alert" className="mb-4 text-sm text-(--error-text)">
          {t("news:notifications.interactionError")}
        </p>
      )}
      {loadState?.status === "loading" && (
        <p role="status" className="mb-4 text-sm text-(--text-secondary)">
          {t("news:states.loadingComments")}
        </p>
      )}
      {loadState?.status === "error" && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-(--error-text)">
            {t("news:states.commentsLoadError")}
          </p>
          <Button
            variant="outline"
            onClick={loadState.retry}
            disabled={loadState.isRetrying}
            aria-busy={loadState.isRetrying}
          >
            {t("common:statuses.tryAgain")}
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-3 mb-8">
        {comments.length === 0
          ? commentsStatus === "ready" && (
              <p className="text-(--text-secondary) italic py-6 text-center text-sm">
                {t("news:states.noComments")}
              </p>
            )
          : comments.map((comment) => (
              <div
                key={comment.id}
                className="flex flex-col gap-2 p-4 rounded-lg border border-border-subtle bg-surface transition-colors hover:border-border-strong"
              >
                {/* Comment header */}
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-sm text-text-primary truncate">
                    {comment.user_name}
                  </span>

                  <div className="flex items-center gap-2 shrink-0">
                    <time className="text-xs font-medium text-(--text-secondary)">
                      {getMoscowDate(comment.created_at)}
                    </time>

                    {/* Owner / admin actions (backend allows author-only edit and author/admin delete) */}
                    {(user?.id === comment.user_id || user?.role === "admin") && (
                      <div className="flex items-center gap-0.5">
                        {user?.id === comment.user_id && (
                          <button
                            type="button"
                            disabled={
                              editPending || comment.id.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX)
                            }
                            onClick={(event) => {
                              setEditingComment({ id: comment.id, trigger: event.currentTarget })
                              setEditingCommentText(comment.content)
                            }}
                            className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-surface-hover text-(--text-secondary) hover:text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/[calc(var(--opacity-medium)*100%)]"
                            title={t("news:actions.editComment")}
                            aria-label={t("news:actions.editComment")}
                          >
                            <EditIcon size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={
                            editPending || comment.id.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX)
                          }
                          onClick={() => setDeleteConfirmationId(comment.id)}
                          className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-(--error-text)/[calc(var(--opacity-subtle)*100%)] text-(--error-text) transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--error-text)/[calc(var(--opacity-medium)*100%)]"
                          title={t("news:actions.deleteComment")}
                          aria-label={t("news:actions.deleteComment")}
                        >
                          <DeleteIcon size={14} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Comment body — inline edit or display */}
                {editingComment?.id === comment.id ? (
                  <div className="flex flex-col gap-3 mt-1">
                    <Textarea
                      value={editingCommentText}
                      onChange={(event) =>
                        setEditingCommentText(event.target.value.slice(0, COMMENT_MAX_LENGTH))
                      }
                      aria-label={t("news:form.editCommentAriaLabel")}
                      disabled={editPending}
                      className="min-h-20 text-sm"
                      maxLength={COMMENT_MAX_LENGTH}
                      // eslint-disable-next-line jsx-a11y/no-autofocus
                      autoFocus
                    />
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "text-[11px] tabular-nums transition-colors",
                          editingCommentText.length >= COMMENT_MAX_LENGTH * 0.95
                            ? "text-(--error-text) font-medium"
                            : editingCommentText.length >= COMMENT_MAX_LENGTH * 0.8
                              ? "text-warning-text font-medium"
                              : "text-text-tertiary"
                        )}
                      >
                        {editingCommentText.length}/{COMMENT_MAX_LENGTH}
                      </span>
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setEditingComment(null)
                          editingComment.trigger.focus()
                        }}
                        disabled={editPending}
                      >
                        {t("common:buttons.cancel")}
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => handleUpdateComment(comment.id, editingComment.trigger)}
                        disabled={!editingCommentText.trim() || editPending}
                      >
                        {t("common:buttons.save")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm sm:text-base leading-relaxed whitespace-pre-wrap text-text-primary">
                    {comment.content}
                  </p>
                )}
              </div>
            ))}
      </div>

      {/* ── New comment form ── */}
      {user && (
        <div className="flex flex-col gap-4 p-4 rounded-lg border border-border-subtle bg-surface">
          <Textarea
            value={commentText}
            onChange={(event) => setCommentText(event.target.value)}
            placeholder={t("news:form.commentPlaceholder")}
            aria-label={t("news:form.commentAriaLabel")}
            maxLength={COMMENT_MAX_LENGTH}
            className="min-h-24"
          />
          <div className="flex justify-end">
            <span
              className={cn(
                "text-[11px] tabular-nums transition-colors",
                commentText.length >= COMMENT_MAX_LENGTH * 0.95
                  ? "text-(--error-text) font-medium"
                  : commentText.length >= COMMENT_MAX_LENGTH * 0.8
                    ? "text-warning-text font-medium"
                    : "text-text-tertiary"
              )}
            >
              {commentText.length}/{COMMENT_MAX_LENGTH}
            </span>
          </div>
          <div className="flex justify-end">
            <Button
              onClick={handlePostComment}
              disabled={!commentText.trim() || isCommenting}
              loading={isCommenting}
              leadingIcon={<SendIcon size={16} />}
            >
              {t("news:actions.postComment")}
            </Button>
          </div>
        </div>
      )}

      {/* ── Delete confirmation ── */}
      <ConfirmDialog
        open={deleteConfirmationId !== null}
        title={t("news:dialogs.deleteComment.title")}
        message={t("news:dialogs.deleteComment.description")}
        confirmText={t("common:buttons.delete")}
        cancelText={t("common:buttons.cancel")}
        variant="danger"
        onConfirm={() => {
          setInteractionError(false)
          try {
            const result = deleteComment(deleteConfirmationId!)
            if (result && typeof result.then === "function") {
              void result.catch(() => setInteractionError(true))
            }
          } catch {
            setInteractionError(true)
          }
          setDeleteConfirmationId(null)
        }}
        onCancel={() => setDeleteConfirmationId(null)}
      />
    </section>
  )
}
