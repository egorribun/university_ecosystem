import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

const LABELS: Record<string, string> = {
  "news:sections.comments": "Comments",
  "news:notifications.interactionError": "Action failed",
  "news:states.noComments": "No comments yet",
  "news:actions.editComment": "Edit comment",
  "news:actions.deleteComment": "Delete comment",
  "news:actions.postComment": "Post comment",
  "news:form.editCommentAriaLabel": "Edit comment text",
  "news:form.commentPlaceholder": "Write a comment",
  "news:form.commentAriaLabel": "New comment",
  "news:dialogs.deleteComment.title": "Delete comment?",
  "news:dialogs.deleteComment.description": "This action cannot be undone.",
  "common:buttons.cancel": "Cancel",
  "common:buttons.save": "Save",
  "common:buttons.delete": "Delete",
}

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => LABELS[key] ?? key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { NewsComments } from "@/components/news/NewsComments"
import type { NewsComment } from "@/hooks/useNewsInteraction"
import type { User } from "@/types/User"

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

const AUTHOR_USER: Pick<User, "id" | "role"> = { id: "u2", role: "student" }
const ADMIN_USER: Pick<User, "id" | "role"> = { id: "u1", role: "admin" }

const translate = (key: string) => LABELS[key] ?? key

const baseProps = {
  comments: SAMPLE_COMMENTS,
  user: AUTHOR_USER,
  isCommenting: false,
  addComment: vi.fn(),
  updateComment: vi.fn(),
  deleteComment: vi.fn(),
  t: translate,
  getMoscowDate: (date: string) => date,
}

describe("NewsComments interactions and error recovery", () => {
  it("displays an explicit zero commentsCount instead of falling back to loaded comments length", () => {
    render(<NewsComments {...baseProps} commentsCount={0} />)

    const heading = screen.getByRole("heading", { name: "Comments" })
    const header = heading.parentElement
    expect(header).not.toBeNull()
    expect(within(header!).getByText("0")).toBeInTheDocument()
    expect(within(header!).queryByText("2")).not.toBeInTheDocument()
  })

  it("clears a prior posting error and empties the composer when a synchronous post returns a non-thenable value", async () => {
    const user = userEvent.setup()
    let failNext = true
    const posted: string[] = []
    const addComment: (content: string) => void = (content) => {
      if (failNext) {
        failNext = false
        throw new Error("post failed")
      }
      return posted.push(content)
    }

    render(<NewsComments {...baseProps} addComment={addComment} />)

    const composer = screen.getByRole("textbox", { name: "New comment" })
    const postButton = screen.getByRole("button", { name: "Post comment" })
    await user.type(composer, "First try")
    await user.click(postButton)

    expect(screen.getByRole("alert")).toHaveTextContent("Action failed")
    expect(composer).toHaveValue("First try")

    await user.click(postButton)

    expect(posted).toEqual(["First try"])
    expect(composer).toHaveValue("")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears a prior edit error and closes the editor when a synchronous update returns a non-thenable value", async () => {
    const user = userEvent.setup()
    let failNext = true
    const updated: Array<[string, string]> = []
    const updateComment: (id: string, content: string) => void = (id, content) => {
      if (failNext) {
        failNext = false
        throw new Error("update failed")
      }
      return updated.push([id, content])
    }

    render(<NewsComments {...baseProps} updateComment={updateComment} />)

    await user.click(screen.getByRole("button", { name: "Edit comment" }))
    const editor = screen.getByRole("textbox", { name: "Edit comment text" })
    await user.type(editor, " updated")
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(screen.getByRole("alert")).toHaveTextContent("Action failed")
    expect(editor).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(updated).toEqual([["c1", "Great write-up on the new research center. updated"]])
    expect(screen.queryByRole("textbox", { name: "Edit comment text" })).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears a prior delete error when a synchronous deletion returns a non-thenable value", async () => {
    const user = userEvent.setup()
    let failNext = true
    const deleted: string[] = []
    const deleteComment: (id: string) => void = (id) => {
      if (failNext) {
        failNext = false
        throw new Error("delete failed")
      }
      return deleted.push(id)
    }

    render(<NewsComments {...baseProps} user={ADMIN_USER} deleteComment={deleteComment} />)

    await user.click(screen.getAllByRole("button", { name: "Delete comment" })[0]!)
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" })
    )
    expect(screen.getByRole("alert")).toHaveTextContent("Action failed")

    await user.click(screen.getAllByRole("button", { name: "Delete comment" })[0]!)
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" })
    )

    expect(deleted).toEqual(["c1"])
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("restores keyboard focus to the comment Edit button after saving an update", async () => {
    const user = userEvent.setup()
    const updateComment = vi.fn()
    render(<NewsComments {...baseProps} updateComment={updateComment} />)

    const editButton = screen.getByRole("button", { name: "Edit comment" })
    await user.click(editButton)
    const editor = screen.getByRole("textbox", { name: "Edit comment text" })
    await user.type(editor, " edited")
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(updateComment).toHaveBeenCalledExactlyOnceWith(
      "c1",
      "Great write-up on the new research center. edited"
    )
    await waitFor(() => expect(editButton).toHaveFocus())
  })

  it("re-enables inline edit controls after an asynchronous save rejects", async () => {
    const user = userEvent.setup()
    let rejectUpdate!: (error: Error) => void
    const updateComment = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectUpdate = reject
        })
    )

    render(<NewsComments {...baseProps} updateComment={updateComment} />)

    await user.click(screen.getByRole("button", { name: "Edit comment" }))
    const editor = screen.getByRole("textbox", { name: "Edit comment text" })
    await user.type(editor, " revised")
    await user.click(screen.getByRole("button", { name: "Save" }))

    const saveButton = screen.getByRole("button", { name: "Save" })
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    expect(editor).toBeDisabled()
    expect(saveButton).toBeDisabled()
    expect(cancelButton).toBeDisabled()

    await act(async () => {
      rejectUpdate(new Error("network failure"))
    })

    expect(screen.getByRole("alert")).toHaveTextContent("Action failed")
    expect(editor).toBeEnabled()
    expect(saveButton).toBeEnabled()
    expect(cancelButton).toBeEnabled()
    expect(editor).toHaveValue("Great write-up on the new research center. revised")
  })
})
