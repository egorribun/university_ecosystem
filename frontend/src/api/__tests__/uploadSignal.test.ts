import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  uploadEventImage:
    vi.fn<
      (options: {
        body: { file: File; event_id: string | number }
        throwOnError: boolean
        signal?: AbortSignal
      }) => Promise<{ data: { url: string } }>
    >(),
  uploadNewsImage:
    vi.fn<
      (options: {
        body: { file: File }
        throwOnError: boolean
        signal?: AbortSignal
      }) => Promise<{ data: { url: string } }>
    >(),
}))

vi.mock("@/api/generated", () => ({
  uploadEventImageApiV1EventsUploadImagePost: mocks.uploadEventImage,
  uploadNewsImageApiV1NewsUploadImagePost: mocks.uploadNewsImage,
}))

import { uploadEventImage } from "@/api/events"
import { uploadNewsImage } from "@/api/news"

function expectSignalOmitted<T extends object>(call: readonly [T] | undefined, expected: T) {
  expect(call).toBeDefined()
  expect(call?.[0]).toStrictEqual(expected)
  expect("signal" in (call?.[0] ?? {})).toBe(false)
}

describe("image upload abort signal forwarding", () => {
  beforeEach(() => {
    mocks.uploadEventImage.mockReset()
    mocks.uploadNewsImage.mockReset()
    mocks.uploadEventImage.mockResolvedValue({ data: { url: "https://cdn.example/event.png" } })
    mocks.uploadNewsImage.mockResolvedValue({ data: { url: "https://cdn.example/news.png" } })
  })

  it("passes signal to uploadEventImageApiV1EventsUploadImagePost when provided", async () => {
    const file = new File(["img"], "event.png", { type: "image/png" })
    const controller = new AbortController()

    const url = await uploadEventImage(file, "evt-1", controller.signal)

    expect(url).toBe("https://cdn.example/event.png")
    expect(mocks.uploadEventImage).toHaveBeenCalledOnce()
    expect(mocks.uploadEventImage).toHaveBeenCalledWith({
      body: { file, event_id: "evt-1" },
      throwOnError: true,
      signal: controller.signal,
    })
  })

  it("omits signal from uploadEventImageApiV1EventsUploadImagePost when not provided", async () => {
    const file = new File(["img"], "event.png", { type: "image/png" })

    const url = await uploadEventImage(file, "evt-2")

    expect(url).toBe("https://cdn.example/event.png")
    expect(mocks.uploadEventImage).toHaveBeenCalledOnce()
    expectSignalOmitted(mocks.uploadEventImage.mock.calls[0], {
      body: { file, event_id: "evt-2" },
      throwOnError: true,
    })
  })

  it("defaults event_id to 0 and omits signal when neither is provided", async () => {
    const file = new File(["img"], "event.png", { type: "image/png" })

    const url = await uploadEventImage(file)

    expect(url).toBe("https://cdn.example/event.png")
    expect(mocks.uploadEventImage).toHaveBeenCalledOnce()
    expectSignalOmitted(mocks.uploadEventImage.mock.calls[0], {
      body: { file, event_id: 0 },
      throwOnError: true,
    })
  })

  it("passes signal to uploadNewsImageApiV1NewsUploadImagePost when provided", async () => {
    const file = new File(["img"], "news.png", { type: "image/png" })
    const controller = new AbortController()

    const url = await uploadNewsImage(file, controller.signal)

    expect(url).toBe("https://cdn.example/news.png")
    expect(mocks.uploadNewsImage).toHaveBeenCalledOnce()
    expect(mocks.uploadNewsImage).toHaveBeenCalledWith({
      body: { file },
      throwOnError: true,
      signal: controller.signal,
    })
  })

  it("omits signal from uploadNewsImageApiV1NewsUploadImagePost when not provided", async () => {
    const file = new File(["img"], "news.png", { type: "image/png" })

    const url = await uploadNewsImage(file)

    expect(url).toBe("https://cdn.example/news.png")
    expect(mocks.uploadNewsImage).toHaveBeenCalledOnce()
    expectSignalOmitted(mocks.uploadNewsImage.mock.calls[0], {
      body: { file },
      throwOnError: true,
    })
  })
})
