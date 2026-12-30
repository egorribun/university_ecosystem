import { beforeEach, describe, expect, it, vi } from "vitest"

const { createNews, deleteNews, getNews, updateNews, uploadNewsImage } = vi.hoisted(() => ({
  createNews: vi.fn(),
  deleteNews: vi.fn(),
  getNews: vi.fn(),
  updateNews: vi.fn(),
  uploadNewsImage: vi.fn(),
}))

vi.mock("@/api/generated", () => ({
  createNewsApiV1NewsPost: createNews,
  deleteNewsApiV1NewsIdDelete: deleteNews,
  getNewsApiV1NewsIdGet: getNews,
  updateNewsApiV1NewsIdPatch: updateNews,
  uploadNewsImageApiV1NewsUploadImagePost: uploadNewsImage,
}))

import {
  createNews as createNewsItem,
  deleteNews as deleteNewsItem,
  fetchNewsItem,
  parseNewsList,
  updateNews as updateNewsItem,
  uploadNewsImage as uploadNewsImageItem,
} from "@/api/news"

const news = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "News",
  content: "Content",
  created_at: "2026-01-15T10:00:00.000Z",
  title_en: null,
  content_en: null,
  image_url: null,
  image_url_optimized: null,
  likes_count: 0,
  comments_count: 0,
  is_liked: false,
}

beforeEach(() => {
  getNews.mockReset()
  createNews.mockReset()
  updateNews.mockReset()
  deleteNews.mockReset()
  uploadNewsImage.mockReset()
})

describe("api/news closure", () => {
  it("parses valid lists and rejects invalid response data", () => {
    expect(parseNewsList([news])).toEqual([news])
    expect(() => parseNewsList([{ id: "not-a-uuid" }])).toThrow()
  })

  it("parses non-304 item responses and skips parsing for 304 responses", async () => {
    const signal = new AbortController().signal
    getNews.mockResolvedValueOnce({ status: 200, data: { ...news } })
    const item = await fetchNewsItem("00000000-0000-4000-8000-000000000001", {
      signal,
    })
    expect(item.data).toEqual(news)
    expect(getNews).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { id: "00000000-0000-4000-8000-000000000001" },
        headers: undefined,
        signal,
        throwOnError: true,
      })
    )
    const itemRequest = getNews.mock.calls[0]?.[0] as {
      validateStatus: (status: number) => boolean
    }
    expect(itemRequest.validateStatus(304)).toBe(true)
    expect(itemRequest.validateStatus(200)).toBe(true)
    expect(itemRequest.validateStatus(500)).toBe(false)

    getNews.mockResolvedValueOnce({ status: 200, data: { ...news } })
    await fetchNewsItem("00000000-0000-4000-8000-000000000001", { language: "ru" })
    expect(getNews).toHaveBeenLastCalledWith(
      expect.objectContaining({ headers: { "accept-language": "ru" } })
    )

    getNews.mockResolvedValueOnce({ status: 304, data: "cached" })
    await expect(fetchNewsItem("news-304")).resolves.toEqual({ status: 304, data: "cached" })
    expect(getNews).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { id: "news-304" }, headers: undefined })
    )
  })

  it("validates create/update payloads and exposes delete responses", async () => {
    createNews.mockResolvedValue({ status: 201, data: { ...news } })
    updateNews.mockResolvedValue({ status: 200, data: { ...news } })
    deleteNews.mockResolvedValue({ status: 204, data: undefined })

    await expect(createNewsItem({ title: "News", content: "Content" } as never)).resolves.toEqual(
      expect.objectContaining({ status: 201, data: news })
    )
    await expect(updateNewsItem(news.id, null)).resolves.toEqual(
      expect.objectContaining({ status: 200, data: news })
    )
    await expect(deleteNewsItem(news.id)).resolves.toEqual({ status: 204, data: undefined })

    expect(createNews).toHaveBeenCalledWith(
      expect.objectContaining({ body: { title: "News", content: "Content" }, throwOnError: true })
    )
    expect(updateNews).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: news.id }, body: undefined, throwOnError: true })
    )
    expect(deleteNews).toHaveBeenCalledWith({ path: { id: news.id }, throwOnError: true })
  })

  it("keeps the edit version and sends it back as the save's precondition", async () => {
    updateNews.mockResolvedValue({ status: 200, data: { ...news, version: "v2" } })

    await expect(updateNewsItem(news.id, null, "v1")).resolves.toEqual(
      expect.objectContaining({ data: { ...news, version: "v2" } })
    )
    expect(updateNews).toHaveBeenLastCalledWith(
      expect.objectContaining({ headers: { "If-Match": '"v1"' } })
    )

    await updateNewsItem(news.id, null)
    expect(updateNews).toHaveBeenLastCalledWith(expect.objectContaining({ headers: {} }))
  })

  it("keeps endpoint context in invalid mutation response errors", async () => {
    createNews.mockResolvedValue({ status: 201, data: { ...news, id: "not-a-uuid" } })
    await expect(createNewsItem({ title: "News", content: "Content" } as never)).rejects.toThrow(
      "Invalid API response for POST /api/v1/news"
    )

    updateNews.mockResolvedValue({ status: 200, data: { ...news, id: "not-a-uuid" } })
    await expect(updateNewsItem(news.id, null)).rejects.toThrow(
      "Invalid API response for PATCH /api/v1/news/{id}"
    )

    uploadNewsImage.mockResolvedValue({ data: { url: "   " } })
    await expect(uploadNewsImageItem(new File(["image"], "empty.png"))).rejects.toThrow(
      "Invalid API response for POST /api/v1/news/upload_image"
    )
  })

  it("trims valid upload URLs and rejects invalid upload payloads", async () => {
    uploadNewsImage.mockResolvedValueOnce({ data: { url: "  https://cdn.test/image.png  " } })
    await expect(uploadNewsImageItem(new File(["image"], "image.png"))).resolves.toBe(
      "https://cdn.test/image.png"
    )
    expect(uploadNewsImage).toHaveBeenCalledWith({
      body: { file: expect.any(File) },
      throwOnError: true,
    })

    const signal = new AbortController().signal
    const file = new File(["image"], "image.png")
    uploadNewsImage.mockResolvedValueOnce({ data: { url: "https://cdn.test/image.png" } })
    await expect(uploadNewsImageItem(file, signal)).resolves.toBe("https://cdn.test/image.png")
    expect(uploadNewsImage).toHaveBeenLastCalledWith({
      body: { file },
      signal,
      throwOnError: true,
    })

    uploadNewsImage.mockResolvedValueOnce({ data: { url: "   " } })
    await expect(uploadNewsImageItem(new File(["image"], "empty.png"))).rejects.toThrow()
  })
})
