import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { describe, expect, it } from "vitest"

import { isEditConflict, rebaseOnto } from "@/utils/editConflict"

describe("isEditConflict edges", () => {
  it.each([411, 413])("rejects adjacent HTTP status %i", (status) => {
    const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
    const error = new AxiosError("Error", "ERR_BAD_REQUEST", config, undefined, {
      data: {},
      status,
      statusText: "Error",
      headers: new AxiosHeaders(),
      config,
    })

    expect(isEditConflict(error)).toBe(false)
  })
})

describe("rebaseOnto edges", () => {
  const opened = { title: "Opened", body: "Opened body", room: "1" }

  it("keeps the raw draft value when a changed field differs after shown", () => {
    const draft = { ...opened, title: "MINE" }
    const latest = { ...opened, title: "Theirs" }
    const lower = (values: typeof opened) => ({ ...values, title: values.title.toLowerCase() })

    expect(rebaseOnto(draft, opened, latest, lower)).toEqual({
      title: "MINE",
      body: "Opened body",
      room: "1",
    })
  })

  it("does not mutate latest when applying draft changes", () => {
    const draft = { ...opened, title: "Mine" }
    const latest = { title: "Theirs", body: "Their body", room: "2" }

    const rebased = rebaseOnto(draft, opened, latest)

    expect(rebased).not.toBe(latest)
    expect(latest).toEqual({
      title: "Theirs",
      body: "Their body",
      room: "2",
    })
  })

  it("applies an optional field added in draft that opened omitted", () => {
    type NoteValues = { title: string; note?: string }
    const base: NoteValues = { title: "Opened" }
    const draft: NoteValues = { title: "Opened", note: "Mine" }
    const latest: NoteValues = { title: "Theirs", note: "Theirs" }

    expect(rebaseOnto(draft, base, latest)).toEqual({
      title: "Theirs",
      note: "Mine",
    })
  })
})
