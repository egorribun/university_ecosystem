import { QueryClient, dehydrate } from "@tanstack/react-query"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { withExpectedConsole } from "@/tests/strictConsole"

const idb = vi.hoisted(() => ({
  get: vi.fn<() => Promise<undefined>>(),
  set: vi.fn<(_key: IDBValidKey, _value: unknown) => Promise<void>>(),
  del: vi.fn<() => Promise<void>>(),
  keys: vi.fn<() => Promise<IDBValidKey[]>>(),
}))

vi.mock("idb-keyval", () => ({
  get: idb.get,
  set: idb.set,
  del: idb.del,
  keys: idb.keys,
}))

type CreateIDBPersister = (typeof import("../queryClient"))["createIDBPersister"]

const PERSIST_KEY = "size-estimation-test-key"
const QUOTA_BYTES = 500

function buildClient(data: unknown, buster: string): PersistedClient {
  const qc = new QueryClient()
  qc.setQueryData([1], data, { updatedAt: 0 })
  qc.getMutationCache().build(qc, {})
  const dehydrated = dehydrate(qc, {
    shouldDehydrateQuery: () => true,
    shouldDehydrateMutation: () => true,
  })
  qc.clear()
  return {
    timestamp: 0,
    buster,
    clientState: {
      mutations: dehydrated.mutations,
      queries: dehydrated.queries.map((query) => ({ ...query, dehydratedAt: 0 })),
    },
  }
}

function buildSizedClient(data: unknown, targetBytes: number, jsonDelta = 0): PersistedClient {
  const template = buildClient(data, "")
  const estimatedBaseBytes = JSON.stringify(template).length - jsonDelta
  const padLength = targetBytes - estimatedBaseBytes
  if (padLength < 0) {
    throw new Error(`Base client (${estimatedBaseBytes} bytes) exceeds target ${targetBytes} bytes`)
  }
  return buildClient(data, "p".repeat(padLength))
}

describe("createIDBPersister serialized size estimation", () => {
  let createIDBPersister: CreateIDBPersister
  let originalStorageDescriptor: PropertyDescriptor | undefined

  beforeAll(async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, "storage")
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: {
        estimate: vi.fn(async () => ({ quota: 10_000 })),
      },
    })
    const queryClientModule = await import("../queryClient")
    createIDBPersister = queryClientModule.createIDBPersister
  })

  afterAll(() => {
    if (originalStorageDescriptor) {
      Object.defineProperty(navigator, "storage", originalStorageDescriptor)
    } else {
      Reflect.deleteProperty(navigator, "storage")
    }
  })

  beforeEach(() => {
    idb.set.mockReset()
    idb.set.mockResolvedValue(undefined)
    vi.stubEnv("DEV", false)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("persists a non-empty cache at exact quota and skips when array items push it 1 byte over", async () => {
    const persister = createIDBPersister(PERSIST_KEY)
    const exactFit = buildSizedClient(["a", "b"], QUOTA_BYTES)
    const oneByteOver = buildSizedClient(["a", "b"], QUOTA_BYTES + 1)

    expect(exactFit.clientState.queries.length).toBeGreaterThan(0)
    expect(exactFit.clientState.mutations.length).toBeGreaterThan(0)

    await persister.persistClient(exactFit)
    expect(idb.set).toHaveBeenCalledOnce()
    expect(idb.set).toHaveBeenCalledWith(PERSIST_KEY, exactFit)

    idb.set.mockClear()
    await persister.persistClient(oneByteOver)
    expect(idb.set).not.toHaveBeenCalled()
  })

  it.each([
    { label: "undefined array slot", payload: [undefined] },
    { label: "finite number", payload: 123456 },
    { label: "booleans", payload: [true, false] },
  ])("counts $label to the exact byte against the quota", async ({ payload }) => {
    const persister = createIDBPersister(PERSIST_KEY)
    const exactFit = buildSizedClient(payload, QUOTA_BYTES)
    const oneByteOver = buildSizedClient(payload, QUOTA_BYTES + 1)

    await persister.persistClient(exactFit)
    expect(idb.set).toHaveBeenCalledOnce()

    idb.set.mockClear()
    await persister.persistClient(oneByteOver)
    expect(idb.set).not.toHaveBeenCalled()
  })

  it("does not overcount array functions, shared object references, or omitted object properties", async () => {
    const persister = createIDBPersister(PERSIST_KEY)

    const fnArrayFit = buildSizedClient([() => undefined], QUOTA_BYTES, 4)
    const fnArrayOver = buildSizedClient([() => undefined], QUOTA_BYTES + 1, 4)
    await persister.persistClient(fnArrayFit)
    expect(idb.set).toHaveBeenCalledOnce()
    idb.set.mockClear()
    await persister.persistClient(fnArrayOver)
    expect(idb.set).not.toHaveBeenCalled()

    const shared = { v: "x" }
    const sharedDelta = JSON.stringify(shared).length
    const dagFit = buildSizedClient([shared, shared], QUOTA_BYTES, sharedDelta)
    const dagOver = buildSizedClient([shared, shared], QUOTA_BYTES + 1, sharedDelta)
    idb.set.mockClear()
    await persister.persistClient(dagFit)
    expect(idb.set).toHaveBeenCalledOnce()
    idb.set.mockClear()
    await persister.persistClient(dagOver)
    expect(idb.set).not.toHaveBeenCalled()

    const omittedProps = {
      a: "x",
      u: undefined,
      f: () => undefined,
      s: Symbol("ignored"),
    }
    const omittedFit = buildSizedClient(omittedProps, QUOTA_BYTES)
    const omittedOver = buildSizedClient(omittedProps, QUOTA_BYTES + 1)
    idb.set.mockClear()
    await persister.persistClient(omittedFit)
    expect(idb.set).toHaveBeenCalledOnce()
    idb.set.mockClear()
    await persister.persistClient(omittedOver)
    expect(idb.set).not.toHaveBeenCalled()
  })

  it("continues measuring when the running total hits exact quota with remaining stack items", async () => {
    const persister = createIDBPersister(PERSIST_KEY)
    const base = buildClient(["a"], "")
    const exactBeforeClientState: PersistedClient = {
      timestamp: 0,
      buster: "b".repeat(458),
      clientState: base.clientState,
    }

    await persister.persistClient(exactBeforeClientState)
    expect(idb.set).not.toHaveBeenCalled()
  })

  it("bails out early once estimated size exceeds the quota", async () => {
    vi.stubEnv("DEV", true)
    const persister = createIDBPersister(PERSIST_KEY)
    const oversized: PersistedClient = {
      timestamp: 0,
      buster: "a".repeat(200_000),
      clientState: buildClient("b".repeat(200_000), "").clientState,
    }

    const warnings: string[] = []
    await withExpectedConsole(
      "warn",
      (args) => {
        const message = String(args[0] ?? "")
        warnings.push(message)
        return message.includes("0.2 MB")
      },
      () => persister.persistClient(oversized)
    )

    expect(idb.set).not.toHaveBeenCalled()
    expect(warnings).toEqual([expect.stringContaining("0.2 MB")])
  })
})
