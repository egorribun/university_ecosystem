import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { observeEventCreation } from "./event-create-settlement.ts"

const baseUrl = "https://owned.invalid"
const makeRequest = (response, url = `${baseUrl}/api/v1/events`, method = "POST") => ({
  url: () => url,
  method: () => method,
  response: () => response,
})
const finished = () => ({ finished: async () => null })

test("settlement waits for the one same-origin create response to finish", async () => {
  const page = new EventEmitter()
  const observation = observeEventCreation(page, baseUrl)
  let complete
  const response = new Promise((resolve) => {
    complete = resolve
  })
  page.emit("request", makeRequest(Promise.resolve(finished()), `${baseUrl}/api/v1/events`, "GET"))
  page.emit(
    "request",
    makeRequest(Promise.resolve(finished()), "https://other.invalid/api/v1/events")
  )
  page.emit("request", makeRequest(response))
  const settled = observation.settledOnce(1_000)
  complete(finished())
  assert.equal(await settled, true)
  observation.stop()
  assert.equal(page.listenerCount("request"), 0)
})

test("a missing, failed or unfinished response cannot prove create completion", async () => {
  for (const response of [
    Promise.resolve(null),
    Promise.reject(new Error("unavailable")),
    Promise.resolve({ finished: async () => new Error("incomplete") }),
    new Promise(() => {}),
  ]) {
    const page = new EventEmitter()
    const observation = observeEventCreation(page, baseUrl)
    page.emit("request", makeRequest(response))
    assert.equal(await observation.settledOnce(5), false)
    observation.stop()
  }
  const empty = observeEventCreation(new EventEmitter(), baseUrl)
  assert.equal(await empty.settledOnce(5), false)
  empty.stop()
})

test("a second create observed while settling cannot pass as a single request", async () => {
  const page = new EventEmitter()
  const observation = observeEventCreation(page, baseUrl)
  let complete
  const response = new Promise((resolve) => {
    complete = resolve
  })
  page.emit("request", makeRequest(response))
  const settled = observation.settledOnce(1_000)
  page.emit("request", makeRequest(Promise.resolve(finished())))
  complete(finished())
  assert.equal(await settled, false)
  observation.stop()
})
