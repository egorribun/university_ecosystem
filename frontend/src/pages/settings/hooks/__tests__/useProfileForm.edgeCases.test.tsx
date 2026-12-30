import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, renderHook } from "@testing-library/react"
import { useLayoutEffect, useRef, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  loading: false,
  setUser: vi.fn(),
  put: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: mocks.loading, setUser: mocks.setUser }),
}))

vi.mock("@/api/client", () => ({
  default: { put: mocks.put },
}))

import { useProfileForm } from "../useProfileForm"
import { deferred } from "@/tests/helpers/testHarness"

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

function withOtherTabSession(run: () => Promise<void> | void) {
  const previous = localStorage.getItem(SESSION_GENERATION_KEY)
  localStorage.setItem(SESSION_GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
  const restore = () => {
    if (previous === null) localStorage.removeItem(SESSION_GENERATION_KEY)
    else localStorage.setItem(SESSION_GENERATION_KEY, previous)
  }
  try {
    const result = run()
    if (result instanceof Promise) return result.finally(restore)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

const fullUser = (id: string): User => ({
  id,
  email: `${id}@example.test`,
  is_active: true,
  full_name: "Ada Lovelace",
  profile_detail: {
    about: "Analyst",
    status: "Studying",
    telegram: "@ada",
    achievements: "First program",
    department: "Computing",
    position: "Researcher",
  },
  education_path: {
    record_book_number: "RB-42",
    institute: "Engines",
    course: "3",
    education_level: "Bachelor",
    track: "Algorithms",
    program: "Mathematics",
  },
})

const emptyFieldsUser = (id: string): User => ({
  id,
  email: "",
  is_active: true,
  full_name: "",
  profile_detail: null,
  education_path: null,
})

const makeQueryWrapper = (queryClient: QueryClient) =>
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }

let testQueryClient: QueryClient
let testQueryWrapper: ReturnType<typeof makeQueryWrapper>

beforeEach(() => {
  vi.resetAllMocks()
  rotateBrowserSession()
  testQueryClient = new QueryClient()
  testQueryWrapper = makeQueryWrapper(testQueryClient)
  mocks.user = fullUser("user-1")
  mocks.loading = false
  mocks.put.mockReset().mockResolvedValue({ data: fullUser("user-1") })
})

afterEach(() => {
  testQueryClient.clear()
  vi.unstubAllGlobals()
})

describe("useProfileForm edge cases", () => {
  it("commits the save control enabled before passive effects run", () => {
    let initialDisabled: boolean | undefined

    function ProfileHarness() {
      const { saving } = useProfileForm({ editRequested: true })
      const buttonRef = useRef<HTMLButtonElement>(null)
      const capturedRef = useRef(false)

      useLayoutEffect(() => {
        if (!capturedRef.current && buttonRef.current) {
          capturedRef.current = true
          initialDisabled = buttonRef.current.disabled
        }
      }, [])

      return (
        <button ref={buttonRef} type="button" disabled={saving}>
          Save
        </button>
      )
    }

    render(
      <QueryClientProvider client={testQueryClient}>
        <ProfileHarness />
      </QueryClientProvider>
    )

    expect(initialDisabled).toBe(false)
  })

  it.each([
    [
      "full profile",
      fullUser("user-1"),
      {
        fullName: "Ada Lovelace",
        email: "user-1@example.test",
        about: "Analyst",
        recordBookNumber: "RB-42",
        status: "Studying",
        institute: "Engines",
        course: "3",
        educationLevel: "Bachelor",
        track: "Algorithms",
        program: "Mathematics",
        telegram: "@ada",
        achievements: "First program",
        department: "Computing",
        position: "Researcher",
      },
    ],
    [
      "empty profile",
      emptyFieldsUser("user-2"),
      {
        fullName: "",
        email: "",
        about: "",
        recordBookNumber: "",
        status: "",
        institute: "",
        course: "",
        educationLevel: "",
        track: "",
        program: "",
        telegram: "",
        achievements: "",
        department: "",
        position: "",
      },
    ],
  ])(
    "initializes every draft field before passive effects run for the %s",
    (_label, user, expected) => {
      mocks.user = user
      let snapshot: Record<string, string> | undefined

      function InitialFieldsHarness() {
        const { fields } = useProfileForm({ editRequested: true })
        const capturedRef = useRef(false)
        useLayoutEffect(() => {
          if (!capturedRef.current) {
            capturedRef.current = true
            snapshot = {
              fullName: fields.fullName,
              email: fields.email,
              about: fields.about,
              recordBookNumber: fields.recordBookNumber,
              status: fields.status,
              institute: fields.institute,
              course: fields.course,
              educationLevel: fields.educationLevel,
              track: fields.track,
              program: fields.program,
              telegram: fields.telegram,
              achievements: fields.achievements,
              department: fields.department,
              position: fields.position,
            }
          }
        }, [fields])
        return null
      }

      render(
        <QueryClientProvider client={testQueryClient}>
          <InitialFieldsHarness />
        </QueryClientProvider>
      )
      expect(snapshot).toEqual(expected)
    }
  )

  it("resets every draft field to an empty string when profile and education details are absent", () => {
    const { result, rerender } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })

    expect(result.current.fields.fullName).toBe("Ada Lovelace")
    expect(result.current.fields.recordBookNumber).toBe("RB-42")

    rotateBrowserSession()
    mocks.user = emptyFieldsUser("user-2")
    rerender()

    expect(result.current.fields).toMatchObject({
      fullName: "",
      email: "",
      about: "",
      recordBookNumber: "",
      status: "",
      institute: "",
      course: "",
      educationLevel: "",
      track: "",
      program: "",
      telegram: "",
      achievements: "",
      department: "",
      position: "",
    })

    rotateBrowserSession()
    mocks.user = null
    rerender()

    expect(result.current.fields).toMatchObject({
      fullName: "",
      email: "",
      about: "",
      recordBookNumber: "",
      status: "",
      institute: "",
      course: "",
      educationLevel: "",
      track: "",
      program: "",
      telegram: "",
      achievements: "",
      department: "",
      position: "",
    })
  })

  it("clears an active snackbar when switching accounts", async () => {
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })

    await act(() => result.current.handleSave())
    expect(result.current.snackbar).toEqual({ key: "profileUpdated", severity: "success" })

    rotateBrowserSession()
    mocks.user = fullUser("user-2")
    rerender()

    expect(result.current.snackbar).toBeNull()
  })

  it.each([
    ["null rejection", null],
    ["error object with undefined response", { response: undefined }],
    ["error response without data", { response: {} }],
  ] as const)(
    "reports the generic error snackbar when save rejects with %s",
    async (_label, rejection) => {
      mocks.put.mockRejectedValueOnce(rejection)
      const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
        wrapper: testQueryWrapper,
      })

      await act(() => result.current.handleSave())

      expect(result.current.saving).toBe(false)
      expect(result.current.snackbar).toEqual({
        key: "error",
        message: undefined,
        severity: "error",
      })
    }
  )

  it("filters empty validation detail items without leaving blank separators", async () => {
    mocks.put.mockRejectedValueOnce({
      response: {
        data: {
          detail: [{ msg: "First" }, {}, { message: "Second" }],
        },
      },
    })
    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })

    await act(() => result.current.handleSave())

    expect(result.current.snackbar).toEqual({
      key: undefined,
      message: "First; Second",
      severity: "error",
    })
  })

  it("keeps the active account saving when a stale account save settles", async () => {
    const pendingSaveA = deferred<{ data: User }>()
    const pendingSaveB = deferred<{ data: User }>()
    mocks.put.mockReturnValueOnce(pendingSaveA.promise).mockReturnValueOnce(pendingSaveB.promise)
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })

    let saveA!: Promise<void>
    act(() => {
      saveA = result.current.handleSave()
    })
    expect(result.current.saving).toBe(true)

    rotateBrowserSession()
    mocks.user = fullUser("user-2")
    rerender()
    expect(result.current.saving).toBe(false)

    let saveB!: Promise<void>
    act(() => {
      saveB = result.current.handleSave()
    })
    expect(result.current.saving).toBe(true)

    try {
      await act(async () => {
        pendingSaveA.resolve({ data: fullUser("user-1") })
        await saveA
      })

      expect(result.current.saving).toBe(true)
    } finally {
      await act(async () => {
        pendingSaveB.resolve({ data: fullUser("user-2") })
        await saveB
      })
    }

    expect(result.current.saving).toBe(false)
  })

  it("ignores a stale save that resolves after canceling and starting a new edit", async () => {
    const pendingSave = deferred<{ data: User }>()
    mocks.put.mockReturnValueOnce(pendingSave.promise)
    const updatedUser: User = { ...fullUser("user-1"), full_name: "Ada 1" }
    const { result } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })

    act(() => {
      result.current.startEditing()
    })
    act(() => {
      result.current.fields.setFullName("Ada 1")
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleSave()
    })
    expect(result.current.saving).toBe(true)

    act(() => {
      result.current.cancelEditing()
    })
    act(() => {
      result.current.startEditing()
    })
    act(() => {
      result.current.fields.setFullName("Ada 2")
    })

    await act(async () => {
      pendingSave.resolve({ data: updatedUser })
      await savePromise
    })

    expect(result.current.edit).toBe(true)
    expect(result.current.fields.fullName).toBe("Ada 2")
  })

  it("submits only one save request when handleSave is invoked twice synchronously", async () => {
    const pendingSave = deferred<{ data: User }>()
    mocks.put.mockReturnValueOnce(pendingSave.promise)
    const { result } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })

    act(() => {
      result.current.startEditing()
    })

    let firstSave!: Promise<void>
    let secondSave!: Promise<void>
    act(() => {
      firstSave = result.current.handleSave()
      secondSave = result.current.handleSave()
    })

    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(result.current.saving).toBe(true)

    await act(async () => {
      pendingSave.resolve({ data: fullUser("user-1") })
      await Promise.all([firstSave, secondSave])
    })

    expect(result.current.saving).toBe(false)
  })

  it("clears the previous snackbar while a new clipboard write is in progress", async () => {
    const pendingWrite = deferred<void>()
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(pendingWrite.promise)
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })

    const { result } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })

    await act(() => result.current.copyContact("first@example.test"))
    expect(result.current.snackbar).toEqual({ key: "copied", severity: "success" })

    let secondCopy!: Promise<void>
    act(() => {
      secondCopy = result.current.copyContact("second@example.test")
    })
    expect(result.current.snackbar).toBeNull()

    await act(async () => {
      pendingWrite.resolve()
      await secondCopy
    })

    expect(result.current.snackbar).toEqual({ key: "copied", severity: "success" })
  })

  it.each([null, undefined, ""])(
    "reports a copy error for the empty value %j without touching the clipboard",
    async (value) => {
      const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
      const { result } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })

      await act(() => result.current.copyContact(value))

      expect(writeText).not.toHaveBeenCalled()
      expect(result.current.snackbar).toEqual({ key: "error", severity: "error" })
    }
  )

  it("closes the copy snackbar on request", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
    const { result } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })
    await act(() => result.current.copyContact("ada@example.test"))
    expect(result.current.snackbar).toEqual({ key: "copied", severity: "success" })

    act(() => result.current.closeSnackbar())

    expect(result.current.snackbar).toBeNull()
  })

  it("toggles edit mode with startEditing and cancelEditing and notifies onEditEnd", () => {
    const onEditEnd = vi.fn()
    const { result } = renderHook(() => useProfileForm({ onEditEnd }), {
      wrapper: testQueryWrapper,
    })

    expect(result.current.edit).toBe(false)
    act(() => result.current.startEditing())
    expect(result.current.edit).toBe(true)
    act(() => result.current.cancelEditing())
    expect(result.current.edit).toBe(false)
    expect(onEditEnd).toHaveBeenCalledOnce()

    const withoutCallback = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })
    act(() => withoutCallback.result.current.startEditing())
    expect(withoutCallback.result.current.edit).toBe(true)
    act(() => withoutCallback.result.current.cancelEditing())
    expect(withoutCallback.result.current.edit).toBe(false)
  })

  it("sends trimmed full_name plus all profile and education fields without email", async () => {
    const onEditEnd = vi.fn()
    const updatedUser: User = { ...fullUser("user-1"), full_name: "Grace Hopper" }
    mocks.put.mockResolvedValueOnce({ data: updatedUser })
    const { result } = renderHook(() => useProfileForm({ editRequested: true, onEditEnd }), {
      wrapper: testQueryWrapper,
    })

    act(() => {
      result.current.fields.setFullName("  Grace Hopper  ")
      result.current.fields.setAbout("Compiler pioneer")
      result.current.fields.setStatus("Teaching")
      result.current.fields.setTelegram("@grace")
      result.current.fields.setAchievements("COBOL")
      result.current.fields.setDepartment("Math")
      result.current.fields.setPosition("Admiral")
      result.current.fields.setRecordBookNumber("RB-99")
      result.current.fields.setInstitute("Naval")
      result.current.fields.setCourse("4")
      result.current.fields.setEducationLevel("Master")
      result.current.fields.setTrack("Systems")
      result.current.fields.setProgram("Computer Science")
    })
    await act(() => result.current.handleSave())

    expect(mocks.put).toHaveBeenCalledOnce()
    expect(mocks.put).toHaveBeenCalledWith("/users/me", {
      full_name: "Grace Hopper",
      profile_detail: {
        about: "Compiler pioneer",
        status: "Teaching",
        telegram: "@grace",
        achievements: "COBOL",
        department: "Math",
        position: "Admiral",
      },
      education_path: {
        record_book_number: "RB-99",
        institute: "Naval",
        course: "4",
        education_level: "Master",
        track: "Systems",
        program: "Computer Science",
      },
    })
    expect(mocks.put.mock.calls[0]?.[1]).not.toHaveProperty("email")
    expect(mocks.setUser).toHaveBeenCalledWith(updatedUser)
    expect(result.current.edit).toBe(false)
    expect(onEditEnd).toHaveBeenCalledOnce()
    expect(result.current.snackbar).toEqual({ key: "profileUpdated", severity: "success" })
  })

  it("ignores a save response whose user id does not match the active user", async () => {
    const onEditEnd = vi.fn()
    mocks.put.mockResolvedValueOnce({ data: fullUser("user-2") })
    const { result } = renderHook(() => useProfileForm({ editRequested: true, onEditEnd }), {
      wrapper: testQueryWrapper,
    })

    await act(() => result.current.handleSave())

    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(onEditEnd).not.toHaveBeenCalled()
    expect(result.current.edit).toBe(true)
    expect(result.current.snackbar).toBeNull()
    expect(result.current.saving).toBe(false)
  })

  it.each([
    [
      "string detail",
      { response: { data: { detail: "Profile invalid" } } },
      { key: undefined, message: "Profile invalid", severity: "error" },
    ],
    [
      "empty string detail",
      { response: { data: { detail: "" } } },
      { key: "error", message: undefined, severity: "error" },
    ],
    [
      "empty array detail",
      { response: { data: { detail: [] } } },
      { key: undefined, message: "", severity: "error" },
    ],
    [
      "object detail",
      { response: { data: { detail: { code: "unknown" } } } },
      { key: "error", message: undefined, severity: "error" },
    ],
    ["string rejection", "boom", { key: "error", message: undefined, severity: "error" }],
    ["number rejection", 42, { key: "error", message: undefined, severity: "error" }],
  ] as const)(
    "maps save rejection %s to the expected snackbar",
    async (_label, rejection, expected) => {
      mocks.put.mockRejectedValueOnce(rejection)
      const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
        wrapper: testQueryWrapper,
      })

      await act(() => result.current.handleSave())

      expect(result.current.saving).toBe(false)
      expect(result.current.snackbar).toEqual(expected)
    }
  )

  it("ignores save and copy when the browser session belongs to another tab at entry", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })

    await withOtherTabSession(async () => {
      await act(() => result.current.handleSave())
      await act(() => result.current.copyContact("ada@example.test"))
    })

    expect(mocks.put).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    expect(result.current.saving).toBe(false)
    expect(result.current.snackbar).toBeNull()
  })

  it("suppresses an obsolete account's save rejection while keeping the new account saving", async () => {
    const pendingSaveA = deferred<{ data: User }>()
    const pendingSaveB = deferred<{ data: User }>()
    mocks.put.mockReturnValueOnce(pendingSaveA.promise).mockReturnValueOnce(pendingSaveB.promise)
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })

    let saveA!: Promise<void>
    act(() => {
      saveA = result.current.handleSave()
    })
    rotateBrowserSession()
    mocks.user = fullUser("user-2")
    rerender()

    let saveB!: Promise<void>
    act(() => {
      saveB = result.current.handleSave()
    })
    expect(result.current.saving).toBe(true)

    try {
      await act(async () => {
        pendingSaveA.reject({ response: { data: { detail: "Account A failed" } } })
        await saveA
      })
      expect(result.current.snackbar).toBeNull()
      expect(result.current.saving).toBe(true)
    } finally {
      await act(async () => {
        pendingSaveB.resolve({ data: fullUser("user-2") })
        await saveB
      })
    }
    expect(result.current.saving).toBe(false)
  })

  it("reports a copy error when writing to the clipboard rejects", async () => {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("denied"))
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
    const { result } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })

    await act(() => result.current.copyContact("ada@example.test"))

    expect(writeText).toHaveBeenCalledWith("ada@example.test")
    expect(result.current.snackbar).toEqual({ key: "error", severity: "error" })
  })
})

describe("useProfileForm sends only what was changed", () => {
  /** The body of the last save, as it goes over the wire. */
  const sent = () => JSON.parse(JSON.stringify(mocks.put.mock.calls.at(-1)?.[1])) as unknown

  it("sends nothing when no field was touched, also for a stored name with spaces", async () => {
    mocks.user = { ...fullUser("user-1"), full_name: " Ada Lovelace " }
    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })

    await act(() => result.current.handleSave())

    expect(mocks.put).toHaveBeenCalledWith("/users/me", expect.anything())
    expect(sent()).toStrictEqual({})
  })

  it("sends the changed keys of each part and no other", async () => {
    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    act(() => {
      result.current.fields.setTelegram("@countess")
      result.current.fields.setTrack("Calculus")
    })

    await act(() => result.current.handleSave())

    expect(sent()).toStrictEqual({
      profile_detail: { telegram: "@countess" },
      education_path: { track: "Calculus" },
    })
  })

  it("sends a cleared field as an empty string", async () => {
    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    act(() => result.current.fields.setAbout(""))

    await act(() => result.current.handleSave())

    expect(sent()).toStrictEqual({ profile_detail: { about: "" } })
  })

  it.each([
    ["  Ada King  ", { full_name: "Ada King" }],
    ["  Ada Lovelace  ", {}],
  ])("trims the typed name %j and sends it only when it differs", async (typed, body) => {
    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    act(() => result.current.fields.setFullName(typed))

    await act(() => result.current.handleSave())

    expect(sent()).toStrictEqual(body)
  })

  it("does not write back a value that changed elsewhere while the editor was open", async () => {
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    mocks.user = {
      ...fullUser("user-1"),
      full_name: "Ada King",
      profile_detail: { ...fullUser("user-1").profile_detail, about: "Written on the phone" },
    }
    rerender()
    act(() => result.current.fields.setTelegram("@countess"))

    await act(() => result.current.handleSave())

    expect(sent()).toStrictEqual({ profile_detail: { telegram: "@countess" } })
  })

  it("compares with the account that arrived after an edit link was opened", async () => {
    mocks.user = null
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    mocks.user = fullUser("user-1")
    rerender()

    await act(() => result.current.handleSave())

    expect(sent()).toStrictEqual({})
  })

  it("fills the open editor again when the same account signs back in", () => {
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    mocks.user = null
    rerender()
    expect(result.current.fields.fullName).toBe("")

    mocks.user = fullUser("user-1")
    rerender()

    expect(result.current.fields.fullName).toBe("Ada Lovelace")
  })

  it("keeps the typed text when the account that arrived late is refreshed", () => {
    mocks.user = null
    const { result, rerender } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: testQueryWrapper,
    })
    mocks.user = fullUser("user-1")
    rerender()
    act(() => result.current.fields.setStatus("Teaching"))

    mocks.user = fullUser("user-1")
    rerender()

    expect(result.current.fields.status).toBe("Teaching")
  })

  it("compares the next edit with the account as it is when editing starts", async () => {
    const { result, rerender } = renderHook(() => useProfileForm(), { wrapper: testQueryWrapper })
    mocks.user = {
      ...fullUser("user-1"),
      profile_detail: { ...fullUser("user-1").profile_detail, about: "Written on the phone" },
    }
    rerender()
    act(() => result.current.startEditing())
    act(() => result.current.fields.setStatus("Teaching"))

    await act(() => result.current.handleSave())

    expect(result.current.fields.about).toBe("Written on the phone")
    expect(sent()).toStrictEqual({ profile_detail: { status: "Teaching" } })
  })
})

const PROFILE_DEPENDENT_QUERY_KEYS = [
  ["chats"],
  ["messages"],
  ["admin", "users"],
  ["users", "search"],
  ["schedule", "teacher-accounts"],
  ["news"],
] as const

describe("useProfileForm query cache invalidation", () => {
  it("invalidates profile-dependent queries after a successful profile save", async () => {
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    const updatedUser: User = { ...fullUser("user-1"), full_name: "Grace Hopper" }
    mocks.put.mockResolvedValueOnce({ data: updatedUser })

    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: makeQueryWrapper(queryClient),
    })

    act(() => {
      result.current.fields.setFullName("Grace Hopper")
    })
    await act(() => result.current.handleSave())

    expect(mocks.setUser).toHaveBeenCalledWith(updatedUser)
    expect(result.current.snackbar).toEqual({ key: "profileUpdated", severity: "success" })
    for (const queryKey of PROFILE_DEPENDENT_QUERY_KEYS) {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey })
    }
  })

  it("does not invalidate profile-dependent queries when profile save fails", async () => {
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    mocks.put.mockRejectedValueOnce({ response: { data: { detail: "Save failed" } } })

    const { result } = renderHook(() => useProfileForm({ editRequested: true }), {
      wrapper: makeQueryWrapper(queryClient),
    })

    act(() => {
      result.current.fields.setFullName("Grace Hopper")
    })
    await act(() => result.current.handleSave())

    expect(result.current.snackbar).toEqual({
      key: undefined,
      message: "Save failed",
      severity: "error",
    })
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
