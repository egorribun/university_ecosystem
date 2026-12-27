import { useEffect, useState, type ReactElement } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router"
import { http, HttpResponse } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import type { Chat } from "@/api/chat"
import { EventEditDialog } from "@/components/events/EventEditDialog"
import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"
import { NewChatModal } from "@/components/messenger/NewChatModal"
import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"
import { AddLessonDialog } from "@/components/schedule/dialogs/AddLessonDialog"
import { EditLessonDialog } from "@/components/schedule/dialogs/EditLessonDialog"
import type { Lesson, LessonTypeConfig } from "@/components/schedule/scheduleUtils"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import { NewsFormDialog } from "@/features/news/components/NewsFormDialog"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"
import type { EventEditDraft } from "@/types/Event"

const i18n = createI18nInstance("en")
const t = (key: string) => i18n.t(key)

const initialEventDraft: EventEditDraft = {
  id: "evt-1",
  title: "Мастер-класс",
  title_en: "Workshop",
  description: "Описание",
  description_en: "Description",
  event_type: "Семинар",
  event_type_en: "Seminar",
  location: "ГУК-305",
  location_en: "Main Building",
  starts_at: "2026-06-15T14:00",
  ends_at: "2026-06-15T16:00",
  speaker: "Dr. Ivanova",
  image_url: null,
}

const initialNewsDetail = {
  title: "Campus update",
  content: "Original body text.",
  title_en: "Campus update",
  content_en: "Original body text.",
  image_url: "",
}

const groupChat: Chat = {
  id: "group-1",
  chat_type: "group",
  name: "Project Alpha",
  created_by: testUser.id,
  participants: [
    {
      id: testUser.id,
      email: "",
      full_name: "Test Owner",
      avatar_url: null,
      is_active: true,
    },
    {
      id: "member-2",
      email: "",
      full_name: "Test Member",
      avatar_url: null,
      is_active: true,
    },
  ],
  unread_count: 0,
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
}

const lessonTypeOptions = [
  { value: "lecture", label: "Lecture" },
  { value: "practice", label: "Practice" },
]

const lessonTypeConfigs: LessonTypeConfig[] = [
  { id: "lecture", backend: ["LECTURE"], label: "Lecture", color: "#111" },
  { id: "practice", backend: ["PRACTICE"], label: "Practice", color: "#222" },
]

const sampleLesson: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Ada Lovelace",
  room: "101",
  lesson_type: "lecture",
  group_id: "g1",
}

function EventEditHarness() {
  const [draft, setDraft] = useState<EventEditDraft>(initialEventDraft)
  return (
    <EventEditDialog
      open
      onClose={vi.fn()}
      draft={draft}
      openedDraft={initialEventDraft}
      setDraft={setDraft}
      onSave={vi.fn()}
      loading={false}
      imageLoading={false}
      newImage={null}
      setNewImage={vi.fn()}
      previewUrl={null}
    />
  )
}

function AddLessonHarness() {
  const { openDialog, setAddDay } = useSchedulePage()
  useEffect(() => {
    setAddDay("monday")
    openDialog("add")
  }, [openDialog, setAddDay])

  return (
    <AddLessonDialog
      selectedGroupId="g1"
      defaultLessonType="lecture"
      lessonTypeOptions={lessonTypeOptions}
      lessonTypeConfigs={lessonTypeConfigs}
      refresh={vi.fn()}
    />
  )
}

function EditLessonHarness() {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("edit", sampleLesson)
  }, [openDialog])

  return (
    <EditLessonDialog
      schedule={[sampleLesson]}
      lessonTypeOptions={lessonTypeOptions}
      toBackendLessonType={(value) => value ?? "lecture"}
      applyScheduleUpdate={vi.fn()}
      refresh={vi.fn()}
    />
  )
}

let previousUrl = "/"
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | null = null
let activeQueryClient: QueryClient | null = null

function renderRouter<TRouter extends AnyRouter>(router: TRouter, queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <CampusTimezoneProvider timeZone="America/New_York">
            <SchedulePageProvider>
              <RouterProvider router={router} />
            </SchedulePageProvider>
          </CampusTimezoneProvider>
        </AppShellProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

async function mountOnForm(FormComponent: () => ReactElement) {
  window.history.replaceState({}, "", "/prev")
  const history = createBrowserHistory()
  activeHistory = history
  const queryClient = createTestQueryClient()
  activeQueryClient = queryClient

  const rootRoute = createRootRoute({ component: Outlet })
  const prevRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/prev",
    component: () => <div>previous page</div>,
  })
  const formRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/form",
    component: FormComponent,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([prevRoute, formRoute]),
    history,
  })

  await router.load()
  renderRouter(router, queryClient)
  await screen.findByText("previous page")
  await act(async () => {
    router.history.push("/form", {})
  })
  await screen.findByRole("dialog")

  return router
}

async function expectSingleDiscardQuestion(router: AnyRouter) {
  window.history.back()
  const questions = await screen.findAllByRole("alertdialog")
  expect(questions).toHaveLength(1)
  expect(questions[0]).toHaveAccessibleName(t("common:dialogs.unsavedChanges.title"))
  await waitFor(() => {
    expect(router.state.location.pathname).toBe("/form")
    expect(window.location.pathname).toBe("/form")
  })
}

describe("useDiscardConfirmation forms leave guard", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    useAuthStore.setState({ user: testUser })
    server.use(http.get("*/schedule/teacher-accounts", () => HttpResponse.json([])))
  })

  afterEach(() => {
    try {
      cleanup()
      activeHistory?.destroy()
      activeQueryClient?.clear()
    } finally {
      activeHistory = null
      activeQueryClient = null
      window.history.replaceState(previousState, "", previousUrl)
      useAuthStore.setState({ user: null })
      vi.restoreAllMocks()
    }
  })

  it("asks once when back is pressed after typing in EventEditDialog", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(EventEditHarness)

    await user.type(screen.getByLabelText(t("events:form.title_en")), " updated")
    await expectSingleDiscardQuestion(router)
  })

  it("stays on an unchanged form while it saves", async () => {
    const router = await mountOnForm(() => (
      <EventEditDialog
        open
        onClose={vi.fn()}
        draft={initialEventDraft}
        openedDraft={initialEventDraft}
        setDraft={vi.fn()}
        onSave={vi.fn()}
        loading
        imageLoading={false}
        newImage={null}
        setNewImage={vi.fn()}
        previewUrl={null}
      />
    ))

    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    window.history.back()
    await popped

    await waitFor(() => expect(window.location.pathname).toBe("/form"))
    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("asks once when back is pressed after typing in NewsDetailEditDialog", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(() => (
      <NewsDetailEditDialog
        open
        onClose={vi.fn()}
        newsId="news-1"
        language="ru"
        initialData={initialNewsDetail}
        onSuccess={vi.fn()}
        onError={vi.fn()}
      />
    ))

    await user.type(screen.getByLabelText(/^Title\*$/), " updated")
    await expectSingleDiscardQuestion(router)
  })

  it("asks once when back is pressed after typing in NewsFormDialog", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(() => (
      <NewsFormDialog open onClose={vi.fn()} onSuccess={vi.fn()} />
    ))

    await user.type(screen.getByLabelText(/^Title\*$/), "Draft news")
    await expectSingleDiscardQuestion(router)
  })

  it("asks once when back is pressed after typing a new name in GroupInfoPanel", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(() => (
      <GroupInfoPanel
        open
        onClose={vi.fn()}
        chat={groupChat}
        currentUserId={testUser.id}
        presenceMap={{}}
        onRename={vi.fn()}
        onAddMember={vi.fn()}
        onRemoveMember={vi.fn()}
      />
    ))

    await user.click(screen.getByRole("button", { name: t("messenger:renameGroup") }))
    await user.type(screen.getByRole("textbox", { name: t("messenger:groupName") }), " Next")
    await expectSingleDiscardQuestion(router)
  })

  it("asks once when back is pressed after typing a group name in NewChatModal", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(() => (
      <NewChatModal
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onCreateGroup={vi.fn()}
        currentUserId={testUser.id}
      />
    ))

    await user.click(screen.getByRole("tab", { name: t("messenger:modeGroup") }))
    await user.type(screen.getByRole("textbox", { name: t("messenger:groupName") }), "Study Group")
    await expectSingleDiscardQuestion(router)
  })

  it("asks once when back is pressed after typing in AddLessonDialog", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(AddLessonHarness)

    await user.type(screen.getByLabelText(t("schedule:form.subject")), "Algorithms")
    await expectSingleDiscardQuestion(router)
  })

  it("asks once when back is pressed after typing in EditLessonDialog", async () => {
    const user = userEvent.setup()
    const router = await mountOnForm(EditLessonHarness)

    const subjectInput = await screen.findByLabelText(t("schedule:form.subject"))
    await user.type(subjectInput, " II")
    await expectSingleDiscardQuestion(router)
  })
})
