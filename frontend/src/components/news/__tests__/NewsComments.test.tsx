import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { NewsComments } from "@/components/news/NewsComments"
import type { NewsComment } from "@/hooks/useNewsInteraction"
import type { User } from "@/types/User"
import enNews from "@/i18n/locales/en/news.json"
import ruNews from "@/i18n/locales/ru/news.json"

const SAMPLE_COMMENTS: NewsComment[] = [
  {
    id: "c1",
    content: "Great write-up on the new research center.",
    user_id: "u2",
    user_name: "Anna Petrova",
    created_at: "2026-05-20T09:30:00Z",
  },
  {
    id: "c2",
    content: "Any word on enrollment caps?",
    user_id: "u3",
    user_name: "Ivan Sokolov",
    created_at: "2026-05-21T14:15:00Z",
  },
]

const adminUser = { id: "u1", role: "admin" } as Pick<User, "id" | "role">
const authorUser = { id: "u2", role: "student" } as Pick<User, "id" | "role">
const secondAuthorUser = { id: "u3", role: "student" } as Pick<User, "id" | "role">

const baseProps = {
  comments: SAMPLE_COMMENTS,
  user: adminUser,
  isCommenting: false,
  addComment: vi.fn(),
  updateComment: vi.fn(),
  deleteComment: vi.fn(),
  t: (key: string) => key,
  getMoscowDate: (date: string) => date,
}

describe("NewsComments", () => {
  it("provides localized failure guidance that does not ask users to discard their drafts", () => {
    expect(enNews.notifications.interactionError).toMatch(/check.*result/i)
    expect(ruNews.notifications.interactionError).toMatch(/проверьте результат/i)
    expect(enNews.notifications.interactionError).not.toMatch(/reload|refresh/i)
    expect(ruNews.notifications.interactionError).not.toMatch(/обновите/i)
  })
  it.each(["post", "edit", "delete"] as const)(
    "reports a synchronous %s failure without losing the draft",
    async (action) => {
      const user = userEvent.setup()
      const fail = () => {
        throw new Error("action failed")
      }
      render(
        <NewsComments
          {...baseProps}
          user={action === "edit" ? authorUser : adminUser}
          addComment={fail}
          updateComment={fail}
          deleteComment={fail}
        />
      )
      if (action === "post") {
        const composer = screen.getByLabelText("news:form.commentAriaLabel")
        await user.type(composer, "Unsaved text")
        await user.click(screen.getByRole("button", { name: "news:actions.postComment" }))
        expect(composer).toHaveValue("Unsaved text")
      } else if (action === "edit") {
        await user.click(screen.getAllByLabelText("news:actions.editComment")[0]!)
        const editor = screen.getByLabelText("news:form.editCommentAriaLabel")
        await user.clear(editor)
        await user.type(editor, "Unsaved edit")
        await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
        expect(editor).toHaveValue("Unsaved edit")
      } else {
        await user.click(screen.getAllByLabelText("news:actions.deleteComment")[0]!)
        await user.click(
          within(screen.getByRole("alertdialog")).getByRole("button", {
            name: "common:buttons.delete",
          })
        )
      }
      expect(screen.getByRole("alert")).toHaveTextContent("news:notifications.interactionError")
    }
  )
  it("renders heading, count, and each comment", () => {
    render(<NewsComments {...baseProps} />)
    expect(screen.getByRole("heading", { name: "news:sections.comments" })).toBeInTheDocument()
    expect(screen.getByText("2")).toBeInTheDocument()
    expect(screen.getByText("Anna Petrova")).toBeInTheDocument()
    expect(screen.getByText("Great write-up on the new research center.")).toBeInTheDocument()
    expect(screen.getByText("Any word on enrollment caps?")).toBeInTheDocument()
  })

  it("shows the empty state when there are no comments", () => {
    render(<NewsComments {...baseProps} comments={[]} />)
    expect(screen.getByText("news:states.noComments")).toBeInTheDocument()
  })

  it("hides the comment form when there is no user", () => {
    render(<NewsComments {...baseProps} user={null} />)
    expect(screen.queryByLabelText("news:form.commentAriaLabel")).not.toBeInTheDocument()
  })

  it("posts a new comment", async () => {
    const user = userEvent.setup()
    const addComment = vi.fn()
    render(<NewsComments {...baseProps} addComment={addComment} />)
    const textarea = screen.getByLabelText("news:form.commentAriaLabel")
    await user.type(textarea, "Looking forward to it!")
    await user.click(screen.getByRole("button", { name: "news:actions.postComment" }))
    expect(addComment).toHaveBeenCalledWith("Looking forward to it!")
  })

  it("keeps whitespace comments disabled and supports cancelling an empty edit", async () => {
    const user = userEvent.setup()
    const addComment = vi.fn()
    render(<NewsComments {...baseProps} user={authorUser} addComment={addComment} />)

    const textarea = screen.getByLabelText("news:form.commentAriaLabel")
    await user.type(textarea, "   ")
    const postButton = screen.getByRole("button", { name: "news:actions.postComment" })
    expect(postButton).toBeDisabled()
    await user.click(postButton)
    expect(addComment).not.toHaveBeenCalled()

    await user.click(screen.getAllByLabelText("news:actions.editComment")[0]!)
    const editBox = screen.getByLabelText("news:form.editCommentAriaLabel")
    await user.clear(editBox)
    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    expect(saveButton).toBeDisabled()
    saveButton.removeAttribute("disabled")
    fireEvent.click(saveButton)
    expect(baseProps.updateComment).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByLabelText("news:form.editCommentAriaLabel")).not.toBeInTheDocument()
  })

  it("returns keyboard focus to the same comment's Edit button on cancel", async () => {
    const user = userEvent.setup()
    const updateComment = vi.fn()
    render(<NewsComments {...baseProps} user={secondAuthorUser} updateComment={updateComment} />)

    const editButton = screen.getByRole("button", { name: "news:actions.editComment" })
    editButton.focus()
    await user.keyboard("{Enter}")
    const editor = screen.getByRole("textbox", { name: "news:form.editCommentAriaLabel" })
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue("Any word on enrollment caps?")
    await user.tab()
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(editor).not.toBeInTheDocument()
    expect(screen.getByText("Any word on enrollment caps?")).toBeVisible()
    expect(updateComment).not.toHaveBeenCalled()
    expect(editButton).toHaveFocus()
  })

  it("hides owner actions for a different non-admin user", () => {
    render(<NewsComments {...baseProps} user={{ id: "other", role: "student" }} />)
    expect(screen.queryByLabelText("news:actions.editComment")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("news:actions.deleteComment")).not.toBeInTheDocument()
  })

  it("enters inline edit mode and saves an update", async () => {
    const user = userEvent.setup()
    const updateComment = vi.fn()
    render(<NewsComments {...baseProps} user={authorUser} updateComment={updateComment} />)
    await user.click(screen.getAllByLabelText("news:actions.editComment")[0]!)
    const editBox = screen.getByLabelText("news:form.editCommentAriaLabel")
    await user.type(editBox, " (edited)")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(updateComment).toHaveBeenCalledOnce()
    expect(updateComment.mock.calls[0]![0]).toBe("c1")
  })

  it("confirms before deleting a comment", async () => {
    const user = userEvent.setup()
    const deleteComment = vi.fn()
    render(<NewsComments {...baseProps} deleteComment={deleteComment} />)
    await user.click(screen.getAllByLabelText("news:actions.deleteComment")[0]!)
    let dialog = screen.getByRole("alertdialog")
    await user.click(within(dialog).getByRole("button", { name: "common:buttons.cancel" }))
    expect(deleteComment).not.toHaveBeenCalled()

    await user.click(screen.getAllByLabelText("news:actions.deleteComment")[0]!)
    dialog = screen.getByRole("alertdialog")
    await user.click(within(dialog).getByRole("button", { name: "common:buttons.delete" }))
    expect(deleteComment).toHaveBeenCalledWith("c1")
  })

  it("shows warning and error character-count thresholds for new and edited comments", async () => {
    const user = userEvent.setup()
    render(<NewsComments {...baseProps} user={authorUser} />)

    const newComment = screen.getByLabelText("news:form.commentAriaLabel")
    fireEvent.change(newComment, { target: { value: "x".repeat(800) } })
    expect(screen.getByText("800/1000")).toHaveClass("text-warning-text")
    fireEvent.change(newComment, { target: { value: "x".repeat(950) } })
    expect(screen.getByText("950/1000")).toHaveClass("text-(--error-text)")

    await user.click(screen.getAllByLabelText("news:actions.editComment")[0]!)
    const editBox = screen.getByLabelText("news:form.editCommentAriaLabel")
    fireEvent.change(editBox, { target: { value: "x".repeat(800) } })
    expect(screen.getByText("800/1000")).toHaveClass("text-warning-text")
    fireEvent.change(editBox, { target: { value: "x".repeat(950) } })
    expect(screen.getAllByText("950/1000")).toHaveLength(2)
    expect(
      screen
        .getAllByText("950/1000")
        .every((element) => element.className.includes("text-(--error-text)"))
    ).toBe(true)
  })

  it("keeps comment controls, trimming, and count styles tied to their exact contracts", async () => {
    const user = userEvent.setup()
    const updateComment = vi.fn()
    const t = vi.fn((key: string) => key)
    render(<NewsComments {...baseProps} user={authorUser} updateComment={updateComment} t={t} />)

    const editButton = screen.getAllByLabelText("news:actions.editComment")[0]!
    const deleteButton = screen.getAllByLabelText("news:actions.deleteComment")[0]!
    expect(editButton).toHaveAttribute("title", "news:actions.editComment")
    expect(deleteButton).toHaveAttribute("title", "news:actions.deleteComment")

    await user.click(editButton)
    const editBox = screen.getByLabelText("news:form.editCommentAriaLabel")
    expect(editBox).toHaveClass("min-h-20", "text-sm")
    expect(editBox).toHaveAttribute("maxLength", "1000")
    // An idle counter uses the opaque tertiary text token: the secondary
    // token at medium opacity fell below 4.5:1 on the surface.
    expect(screen.getByText("42/1000")).toHaveClass("text-text-tertiary")
    expect(screen.getByText("42/1000").className).not.toMatch(/opacity|\/\[/u)

    // The edit path caps input at the public maximum and does not allow whitespace-only saves.
    fireEvent.change(editBox, { target: { value: "x".repeat(1001) } })
    expect(editBox).toHaveValue("x".repeat(1000))
    fireEvent.change(editBox, { target: { value: "   " } })
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()

    fireEvent.change(editBox, { target: { value: "x".repeat(800) } })
    expect(screen.getByText("800/1000")).toHaveClass("text-warning-text", "font-medium")
    fireEvent.change(editBox, { target: { value: "x".repeat(950) } })
    expect(screen.getByText("950/1000")).toHaveClass("text-(--error-text)", "font-medium")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(updateComment).toHaveBeenCalledWith("c1", "x".repeat(950))
    expect(screen.queryByLabelText("news:form.editCommentAriaLabel")).not.toBeInTheDocument()

    const newComment = screen.getByLabelText("news:form.commentAriaLabel")
    expect(newComment).toHaveAttribute("placeholder", "news:form.commentPlaceholder")
    expect(newComment).toHaveClass("min-h-24")
    fireEvent.change(newComment, { target: { value: "x".repeat(10) } })
    expect(screen.getByText("10/1000")).toHaveClass("text-text-tertiary")
    expect(screen.getByText("10/1000").className).not.toMatch(/opacity|\/\[/u)
    fireEvent.change(newComment, { target: { value: "x".repeat(800) } })
    expect(screen.getByText("800/1000")).toHaveClass("text-warning-text", "font-medium")
    fireEvent.change(newComment, { target: { value: "x".repeat(950) } })
    expect(screen.getByText("950/1000")).toHaveClass("text-(--error-text)", "font-medium")
  })

  it("accepts a new comment up to the backend NewsCommentCreate limit of 1000 characters", async () => {
    const user = userEvent.setup()
    const addComment = vi.fn()
    render(<NewsComments {...baseProps} user={authorUser} addComment={addComment} />)

    const newComment = screen.getByLabelText("news:form.commentAriaLabel")
    expect(newComment).toHaveAttribute("maxLength", "1000")
    fireEvent.change(newComment, { target: { value: "x".repeat(1000) } })
    expect(screen.getByText("1000/1000")).toHaveClass("text-(--error-text)")
    await user.click(screen.getByRole("button", { name: "news:actions.postComment" }))
    expect(addComment).toHaveBeenCalledWith("x".repeat(1000))
  })

  it("closes the delete confirmation and clears the composer after actions", async () => {
    const user = userEvent.setup()
    const addComment = vi.fn()
    const deleteComment = vi.fn()
    render(<NewsComments {...baseProps} addComment={addComment} deleteComment={deleteComment} />)

    const composer = screen.getByLabelText("news:form.commentAriaLabel")
    await user.type(composer, "A new comment")
    await user.click(screen.getByRole("button", { name: "news:actions.postComment" }))
    expect(addComment).toHaveBeenCalledWith("A new comment")
    expect(composer).toHaveValue("")

    await user.click(screen.getAllByLabelText("news:actions.deleteComment")[0]!)
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("news:dialogs.deleteComment.title")
    expect(dialog).toHaveTextContent("news:dialogs.deleteComment.description")
    await user.click(within(dialog).getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(deleteComment).not.toHaveBeenCalled()
  })

  it("lets a non-admin author manage only their own comment", () => {
    render(<NewsComments {...baseProps} user={{ id: "u2", role: "student" }} />)

    expect(screen.getAllByLabelText("news:actions.editComment")).toHaveLength(1)
    expect(screen.getAllByLabelText("news:actions.deleteComment")).toHaveLength(1)
  })

  it("closes the confirmation once a deletion is confirmed", async () => {
    const user = userEvent.setup()
    const deleteComment = vi.fn()
    render(<NewsComments {...baseProps} deleteComment={deleteComment} />)

    await user.click(screen.getAllByLabelText("news:actions.deleteComment")[1]!)
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "common:buttons.delete" })
    )

    expect(deleteComment).toHaveBeenCalledExactlyOnceWith("c2")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("prefers a valid non-negative integer commentsCount and falls back otherwise", () => {
    const { rerender } = render(<NewsComments {...baseProps} commentsCount={17} />)
    expect(screen.getByText("17")).toBeInTheDocument()

    rerender(<NewsComments {...baseProps} commentsCount={-1} />)
    expect(screen.getByText("2")).toBeInTheDocument()
  })

  it("renders loading and error load states with retry controls", async () => {
    const user = userEvent.setup()
    const retry = vi.fn()
    const { rerender } = render(
      <NewsComments
        {...baseProps}
        comments={[]}
        loadState={{ status: "loading", retry, isRetrying: false }}
      />
    )

    expect(screen.getByRole("status")).toHaveTextContent("news:states.loadingComments")
    expect(screen.queryByText("news:states.noComments")).not.toBeInTheDocument()

    rerender(
      <NewsComments
        {...baseProps}
        comments={[]}
        loadState={{ status: "error", retry, isRetrying: false }}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent("news:states.commentsLoadError")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    const retryButton = screen.getByRole("button", { name: "common:statuses.tryAgain" })
    expect(retryButton).toBeEnabled()
    expect(retryButton).toHaveAttribute("aria-busy", "false")
    await user.click(retryButton)
    expect(retry).toHaveBeenCalledOnce()

    rerender(
      <NewsComments
        {...baseProps}
        comments={[]}
        loadState={{ status: "error", retry, isRetrying: true }}
      />
    )
    const busyRetryButton = screen.getByRole("button", { name: "common:statuses.tryAgain" })
    expect(busyRetryButton).toBeDisabled()
    expect(busyRetryButton).toHaveAttribute("aria-busy", "true")
  })

  it("hides the Edit button for non-author admins while keeping Delete moderation", () => {
    render(<NewsComments {...baseProps} user={adminUser} />)

    expect(screen.queryByLabelText("news:actions.editComment")).not.toBeInTheDocument()
    expect(screen.getAllByLabelText("news:actions.deleteComment")).toHaveLength(2)
  })
})
