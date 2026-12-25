import { AxiosError } from "axios"
import { describe, expect, it } from "vitest"

import i18n from "@/i18n/config"

import { textProcessingError } from "../textProcessingError"

const rejected = (data: unknown) => {
  const error = new AxiosError("rejected")
  error.response = { status: 400, headers: {}, data, statusText: "", config: {} as never }
  return error
}

describe("textProcessingError", () => {
  it.each([
    ["ru", "Не удалось обработать текст. Уберите необычное оформление и попробуйте ещё раз."],
    ["en", "The text could not be processed. Remove unusual formatting and try again."],
  ])("reads in %s whatever language the server answered in", async (language, text) => {
    await i18n.loadNamespaces("news")
    await i18n.changeLanguage(language)

    expect(
      textProcessingError(rejected({ code: "text_processing_failed", detail: "server" }), i18n.t)
    ).toBe(text)
  })

  it.each([
    ["another rejection", rejected({ code: "other", detail: "server" })],
    ["a rejection without a body", rejected(undefined)],
    ["a failure of the client", new Error("offline")],
  ])("says nothing about %s", (_name, error) => {
    expect(textProcessingError(error, i18n.t)).toBeNull()
  })
})
