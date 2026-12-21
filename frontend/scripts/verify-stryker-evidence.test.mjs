import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildMutationInventory,
  generateInstrumenterPreflight,
  mutantSignature,
  mutationPatternsFromPolicy,
} from "./validate-stryker-inventory.mjs"
import {
  canonicalTypeScriptCheckerConfig,
  canonicalTypeScriptCheckerToolchain,
} from "./stryker-checker-config.mjs"
import { frontendCandidate } from "./stryker-equivalent-registry.mjs"
import {
  resolveEvidencePath,
  selectValidatedEvidenceCandidate,
  evidenceValidationDay,
  verifyEvidenceDocuments,
} from "./verify-stryker-evidence.mjs"
import {
  PRESENTATION_IGNORER,
  canonicalInstrumenterConfig,
} from "./stryker-presentation-ignorer.mjs"

const hash = (value) => createHash("sha256").update(value).digest("hex")
const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`
const instrumenterOptions = canonicalInstrumenterConfig
const canonicalCheckerToolchain = {
  typescriptChecker: {
    packageName: canonicalTypeScriptCheckerToolchain.checkerPackageName,
    pluginName: canonicalTypeScriptCheckerToolchain.checkerPluginName,
    dependencySpec: canonicalTypeScriptCheckerToolchain.checkerDependencySpec,
    packageVersion: canonicalTypeScriptCheckerToolchain.checkerPackageVersion,
    lockVersion: canonicalTypeScriptCheckerToolchain.checkerLockVersion,
    lockIntegrity: `sha512-${createHash("sha512").update("checker fixture").digest("base64")}`,
  },
  typescript: {
    dependencySpec: canonicalTypeScriptCheckerToolchain.typescriptDependencySpec,
    packageName: canonicalTypeScriptCheckerToolchain.typescriptPackageName,
    packageVersion: canonicalTypeScriptCheckerToolchain.typescriptPackageVersion,
    lockVersion: canonicalTypeScriptCheckerToolchain.typescriptLockVersion,
    runtimeVersion: canonicalTypeScriptCheckerToolchain.typescriptRuntimeVersion,
  },
}
const checkerConfigFixture = () => ({
  checkers: [...canonicalTypeScriptCheckerConfig.checkers],
  tsconfigFile: canonicalTypeScriptCheckerConfig.tsconfigFile,
  typescriptChecker: { ...canonicalTypeScriptCheckerConfig.typescriptChecker },
})
const cloneToolchain = (value) => ({
  ...value,
  tools: {
    ...value.tools,
    typescriptChecker: { ...value.tools.typescriptChecker },
    typescript: { ...value.tools.typescript },
  },
})
const toolchain = {
  node: "v24.15.0",
  platform: "linux",
  arch: "x64",
  tools: {
    stryker: "10.0.0",
    instrumenter: "10.0.0",
    vitest: "4.1.11",
    ...canonicalCheckerToolchain,
  },
}

function reportConfig(mutate) {
  return {
    mutate,
    ...checkerConfigFixture(),
    coverageAnalysis: "perTest",
    incremental: false,
    mutator: { plugins: null, excludedMutations: [] },
    ignorers: [PRESENTATION_IGNORER],
  }
}

function serializePreflight(preflightByFile) {
  return Object.fromEntries(
    [...preflightByFile.entries()].map(([file, entry]) => [
      file,
      {
        sourceSha256: entry.sourceSha256,
        mutantSignatures: entry.mutants.map((mutant) => mutantSignature(mutant, file)).sort(),
      },
    ])
  )
}

async function fixture() {
  const evidenceToolchain = cloneToolchain(toolchain)
  const sha = "a".repeat(40)
  const sourceHeadSha = "b".repeat(40)
  const baseSha = "c".repeat(40)
  const baseRef = "main"
  const sourceFile = "src/a.ts"
  const sourcePath = `frontend/${sourceFile}`
  const source = "export const choose = (value: boolean) => (value ? 1 : 2) + (value ? 3 : 4)\n"
  const policyPath = "quality/coverage-source-policy.json"
  const configPath = "frontend/stryker.config.mjs"
  const policy = { frontend: { include: ["src/**/*.ts"], exclude: [] } }
  const policyText = jsonText(policy)
  const configText = "export default {}\n"
  const expectedPatterns = mutationPatternsFromPolicy(policy)
  const sourceFiles = [sourceFile]
  const sourceByFile = new Map([[sourceFile, source]])
  const inputHashes = {
    [configPath]: hash(configText),
    [sourcePath]: hash(source),
    [policyPath]: hash(policyText),
  }
  const preflightByFile = await generateInstrumenterPreflight({
    sourceFiles,
    sourceByFile,
    instrumenterOptions,
  })
  assert.ok(preflightByFile.get(sourceFile).mutants.length > 0)

  const shardId = "shard-000"
  const shardMutants = preflightByFile.get(sourceFile).mutants.map((mutant, index) => ({
    ...mutant,
    id: String(index),
    status: "Killed",
  }))
  const shardReport = {
    schemaVersion: "1.0",
    config: reportConfig([sourceFile]),
    files: { [sourceFile]: { source, mutants: shardMutants } },
  }
  const mergedReport = {
    schemaVersion: "1.0",
    config: reportConfig(expectedPatterns),
    files: {
      [sourceFile]: {
        source,
        mutants: shardMutants.map((mutant) => ({ ...mutant, id: `${shardId}:${mutant.id}` })),
      },
    },
  }
  const derived = buildMutationInventory({
    sourceFiles,
    sourceByFile,
    report: mergedReport,
    expectedPatterns,
    preflightByFile,
  })
  const runId = "run-a"
  const evidenceDigest = hash(
    JSON.stringify({
      baseRef,
      baseSha,
      headSha: sha,
      inputHashes: Object.fromEntries(
        Object.entries(inputHashes).sort(([left], [right]) => left.localeCompare(right))
      ),
      sourceHeadSha,
    })
  )
  const preflight = {
    schemaVersion: "1.0",
    runId,
    revision: sha,
    sourceEvidenceDigest: evidenceDigest,
    instrumenterOptions,
    files: serializePreflight(preflightByFile),
  }
  const preflightText = jsonText(preflight)
  const mergedPath = "frontend/reports/mutation/mutation.json"
  const shardPath = "frontend/reports/mutation/runs/run-a/shard-000/mutation.json"
  const reportTexts = new Map([
    [mergedPath, jsonText(mergedReport)],
    [shardPath, jsonText(shardReport)],
  ])
  const shardEvidencePath = "frontend/reports/mutation/runs/run-a/shard-000/SHARD_EVIDENCE.json"
  const shardEvidence = {
    schemaVersion: "1.0",
    runId: "producer-a",
    shardId,
    shardIndex: 0,
    shardCount: 1,
    revision: sha,
    sourceHeadSha,
    baseSha,
    baseRef,
    evidenceDigest,
    preflightDigest: hash(JSON.stringify(preflight.files)),
    workflowRunId: "42",
    workflowRunAttempt: "3",
    files: [sourceFile],
    mutantCount: shardMutants.length,
    reportSha256: hash(reportTexts.get(shardPath)),
    generatedAt: "2026-12-20T09:00:00.000Z",
  }
  const shardEvidenceTexts = new Map([[shardEvidencePath, jsonText(shardEvidence)]])
  const inventory = {
    schemaVersion: "2.0",
    runId,
    revision: sha,
    releaseEligible: true,
    sourceRevision: {
      headSha: sha,
      sourceHeadSha,
      baseSha,
      baseRef,
      revision: sha,
      evidenceDigest,
      repositoryDirty: false,
      dirtyPaths: [],
      inputHashes: { ...inputHashes },
    },
    provenance: {
      workflowRunId: "42",
      workflowRunAttempt: "3",
      ...evidenceToolchain,
      tools: cloneToolchain(evidenceToolchain).tools,
    },
    sourcePolicy: {
      path: policyPath,
      sha256: hash(policyText),
      mutationPatterns: expectedPatterns,
    },
    config: {
      path: configPath,
      sha256: hash(configText),
      ...checkerConfigFixture(),
      coverageAnalysis: "perTest",
      instrumenterOptions,
      incremental: false,
      forceFresh: true,
    },
    preflight: {
      path: "frontend/reports/mutation/preflight.json",
      sha256: hash(preflightText),
    },
    reports: [
      {
        path: mergedPath,
        sha256: hash(reportTexts.get(mergedPath)),
        schemaVersion: "1.0",
      },
      {
        shardId,
        assignedFiles: 1,
        assignedMutants: shardMutants.length,
        path: shardPath,
        sha256: hash(reportTexts.get(shardPath)),
        schemaVersion: "1.0",
      },
    ],
    shardEvidence: [
      {
        shardId,
        path: shardEvidencePath,
        sha256: hash(shardEvidenceTexts.get(shardEvidencePath)),
        schemaVersion: "1.0",
        revision: sha,
        sourceHeadSha,
        baseSha,
        baseRef,
        evidenceDigest,
        workflowRunId: "42",
        workflowRunAttempt: "3",
        reportSha256: hash(reportTexts.get(shardPath)),
      },
    ],
    ...derived,
  }
  const inventoryText = jsonText(inventory)
  const marker = {
    schemaVersion: "1.0",
    runId,
    revision: sha,
    inventory: "frontend/reports/mutation/inventory.json",
    inventorySha256: hash(inventoryText),
    preflight: "frontend/reports/mutation/preflight.json",
    preflightSha256: hash(preflightText),
    releaseEligible: true,
  }
  return {
    expectedSha: sha,
    expectedSourceHeadSha: sourceHeadSha,
    expectedBaseSha: baseSha,
    expectedBaseRef: baseRef,
    expectedWorkflowRunId: "42",
    expectedWorkflowRunAttempt: "3",
    inputHashes,
    toolchain: cloneToolchain(evidenceToolchain),
    marker,
    inventory,
    inventoryText,
    preflightText,
    currentEvidenceFiles: [configPath, sourcePath, policyPath],
    fileBytes: new Map([
      [configPath, Buffer.from(configText)],
      [sourcePath, Buffer.from(source)],
      [policyPath, Buffer.from(policyText)],
    ]),
    reportTexts,
    shardEvidenceTexts,
    gitStatus: "",
    sourceFiles,
    sourceByFile,
    preflightByFile,
    expectedPatterns,
    mergedPath,
    shardPath,
    shardEvidencePath,
  }
}

function reseal(evidence) {
  for (const report of evidence.inventory.reports) {
    report.sha256 = hash(evidence.reportTexts.get(report.path))
  }
  evidence.inventoryText = jsonText(evidence.inventory)
  evidence.marker.inventorySha256 = hash(evidence.inventoryText)
}

function resealShardEvidence(evidence) {
  const entry = evidence.inventory.shardEvidence[0]
  entry.sha256 = hash(evidence.shardEvidenceTexts.get(entry.path))
  reseal(evidence)
}

function mutateReports(evidence, mutate) {
  for (const reportPath of [evidence.mergedPath, evidence.shardPath]) {
    const report = JSON.parse(evidence.reportTexts.get(reportPath))
    mutate(report.files["src/a.ts"].mutants)
    evidence.reportTexts.set(reportPath, jsonText(report))
  }
  resealReportBindings(evidence)
}

function refreshDerivedInventory(evidence) {
  const report = JSON.parse(evidence.reportTexts.get(evidence.mergedPath))
  const derived = buildMutationInventory({
    sourceFiles: evidence.sourceFiles,
    sourceByFile: evidence.sourceByFile,
    report,
    expectedPatterns: evidence.expectedPatterns,
    preflightByFile: evidence.preflightByFile,
    toolchain: evidence.toolchain.tools,
  })
  evidence.inventory.files = derived.files
  evidence.inventory.summary = derived.summary
  reseal(evidence)
}

function mutateReportConfigs(evidence, mutate) {
  for (const reportPath of [evidence.mergedPath, evidence.shardPath]) {
    const report = JSON.parse(evidence.reportTexts.get(reportPath))
    mutate(report.config)
    evidence.reportTexts.set(reportPath, jsonText(report))
  }
  resealReportBindings(evidence)
}

function resealReportBindings(evidence) {
  reseal(evidence)
  const producer = JSON.parse(evidence.shardEvidenceTexts.get(evidence.shardEvidencePath))
  producer.reportSha256 = evidence.inventory.reports.find(
    ({ shardId }) => shardId === "shard-000"
  ).sha256
  evidence.shardEvidenceTexts.set(evidence.shardEvidencePath, jsonText(producer))
  evidence.inventory.shardEvidence[0].reportSha256 = producer.reportSha256
  resealShardEvidence(evidence)
}

function setAggregateProducerAttempt(evidence, attempt) {
  evidence.inventory.provenance.workflowRunAttempt = attempt
  const producer = JSON.parse(evidence.shardEvidenceTexts.get(evidence.shardEvidencePath))
  producer.workflowRunAttempt = attempt
  evidence.shardEvidenceTexts.set(evidence.shardEvidencePath, jsonText(producer))
  evidence.inventory.shardEvidence[0].workflowRunAttempt = attempt
  resealShardEvidence(evidence)
}

function candidateRelativePath(evidencePath) {
  const prefix = "frontend/reports/mutation/"
  assert.ok(evidencePath.startsWith(prefix), `unexpected evidence path: ${evidencePath}`)
  return evidencePath.slice(prefix.length)
}

async function writeValidatedEvidenceCandidate(
  candidateRoot,
  evidence,
  directoryAttempt = evidence.inventory.provenance.workflowRunAttempt
) {
  const candidateDirectory = path.join(
    candidateRoot,
    `frontend-mutation-validated-${evidence.expectedWorkflowRunId}-${directoryAttempt}`
  )
  const write = async (relativePath, contents) => {
    const target = path.join(candidateDirectory, relativePath)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, contents)
  }
  await write("VALIDATED.json", jsonText(evidence.marker))
  await write("inventory.json", evidence.inventoryText)
  await write("preflight.json", evidence.preflightText)
  for (const [evidencePath, text] of evidence.reportTexts) {
    await write(candidateRelativePath(evidencePath), text)
  }
  for (const [evidencePath, text] of evidence.shardEvidenceTexts) {
    await write(candidateRelativePath(evidencePath), text)
  }
}

function candidateSelectionOptions(evidence, candidateRoot, expectedWorkflowRunAttempt = "3") {
  return {
    candidateRoot,
    expectedSha: evidence.expectedSha,
    expectedSourceHeadSha: evidence.expectedSourceHeadSha,
    expectedBaseSha: evidence.expectedBaseSha,
    expectedBaseRef: evidence.expectedBaseRef,
    expectedWorkflowRunId: evidence.expectedWorkflowRunId,
    expectedWorkflowRunAttempt,
    expectedInputHashes: evidence.inputHashes,
    expectedPatterns: evidence.expectedPatterns,
    toolchain: evidence.toolchain,
  }
}

test("resolves repository evidence when the root has a trailing separator", () => {
  const root = `${path.join(os.tmpdir(), "stryker-evidence-repository")}${path.sep}`

  assert.equal(
    resolveEvidencePath("frontend/knip.json", root),
    path.join(root, "frontend", "knip.json")
  )
})

test("independently accepts SHA-bound complete release evidence", async () => {
  const evidence = await fixture()
  assert.deepEqual(await verifyEvidenceDocuments(evidence), {
    runId: "run-a",
    revision: "a".repeat(40),
    reportCount: 2,
    sourceFileCount: 1,
  })
})

test("accepts a CompileError only with canonical checker settings and a reason", async (t) => {
  for (const candidateMode of [false, true]) {
    const evidence = await fixture()
    mutateReports(evidence, (mutants) => {
      mutants[0].status = "CompileError"
      mutants[0].statusReason = "TypeScript checker rejected the mutant"
    })
    refreshDerivedInventory(evidence)

    if (!candidateMode) {
      assert.equal((await verifyEvidenceDocuments(evidence)).runId, "run-a")
      continue
    }

    const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
    t.after(() => rm(candidateRoot, { recursive: true, force: true }))
    await writeValidatedEvidenceCandidate(candidateRoot, evidence)
    const candidate = await selectValidatedEvidenceCandidate(
      candidateSelectionOptions(evidence, candidateRoot)
    )
    assert.equal((await verifyEvidenceDocuments({ ...evidence, ...candidate })).runId, "run-a")
  }

  const missingReason = await fixture()
  mutateReports(missingReason, (mutants) => {
    mutants[0].status = "CompileError"
    delete mutants[0].statusReason
  })
  await assert.rejects(verifyEvidenceDocuments(missingReason), /lacks a status reason/u)

  const missingCandidateReason = await fixture()
  mutateReports(missingCandidateReason, (mutants) => {
    mutants[0].status = "CompileError"
    mutants[0].statusReason = "  "
  })
  const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(candidateRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(candidateRoot, missingCandidateReason)
  const candidate = await selectValidatedEvidenceCandidate(
    candidateSelectionOptions(missingCandidateReason, candidateRoot)
  )
  await assert.rejects(
    verifyEvidenceDocuments({ ...missingCandidateReason, ...candidate }),
    /lacks a status reason/u
  )
})

test("binds checker configuration and lock metadata in normal and candidate evidence", async (t) => {
  const inventoryConfigDrift = await fixture()
  inventoryConfigDrift.inventory.config.typescriptChecker.experimentalNativePreview = true
  reseal(inventoryConfigDrift)
  await assert.rejects(
    verifyEvidenceDocuments(inventoryConfigDrift),
    /canonical TypeScript checker configuration/u
  )

  const reportConfigDrift = await fixture()
  mutateReportConfigs(reportConfigDrift, (config) => {
    config.checkers = []
  })
  await assert.rejects(
    verifyEvidenceDocuments(reportConfigDrift),
    /canonical TypeScript checker configuration/u
  )

  const lockDrift = await fixture()
  lockDrift.inventory.provenance.tools.typescriptChecker.lockIntegrity = `sha512-${createHash("sha512").update("different checker lock").digest("base64")}`
  reseal(lockDrift)
  await assert.rejects(
    verifyEvidenceDocuments(lockDrift),
    /checker toolchain provenance does not match/u
  )

  const candidateConfigDrift = await fixture()
  candidateConfigDrift.inventory.config.checkers = []
  reseal(candidateConfigDrift)
  const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(candidateRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(candidateRoot, candidateConfigDrift)
  await assert.rejects(
    () =>
      selectValidatedEvidenceCandidate(
        candidateSelectionOptions(candidateConfigDrift, candidateRoot)
      ),
    /canonical TypeScript checker configuration/u
  )

  const candidateReportConfigDrift = await fixture()
  mutateReportConfigs(candidateReportConfigDrift, (config) => {
    config.typescriptChecker.prioritizePerformanceOverAccuracy = true
  })
  const reportRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(reportRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(reportRoot, candidateReportConfigDrift)
  const selectedReportDrift = await selectValidatedEvidenceCandidate(
    candidateSelectionOptions(candidateReportConfigDrift, reportRoot)
  )
  await assert.rejects(
    verifyEvidenceDocuments({ ...candidateReportConfigDrift, ...selectedReportDrift }),
    /canonical TypeScript checker configuration/u
  )

  const candidateToolchainDrift = await fixture()
  candidateToolchainDrift.inventory.provenance.tools.typescript.runtimeVersion = "6.0.4"
  reseal(candidateToolchainDrift)
  const toolchainRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(toolchainRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(toolchainRoot, candidateToolchainDrift)
  await assert.rejects(
    () =>
      selectValidatedEvidenceCandidate(
        candidateSelectionOptions(candidateToolchainDrift, toolchainRoot)
      ),
    /checker toolchain provenance/u
  )

  const normalCrossHost = await fixture()
  normalCrossHost.toolchain.platform = "win32"
  normalCrossHost.toolchain.arch = "arm64"
  assert.equal((await verifyEvidenceDocuments(normalCrossHost)).runId, "run-a")

  const malformedRuntime = await fixture()
  malformedRuntime.inventory.provenance.platform = "linux/host"
  reseal(malformedRuntime)
  await assert.rejects(
    verifyEvidenceDocuments(malformedRuntime),
    /producer runtime provenance is malformed/u
  )
})

test("normal evidence binds every producer tool version and requires each tool record", async () => {
  const cases = [
    ["stryker", (tools) => (tools.stryker = "10.0.1")],
    ["instrumenter", (tools) => (tools.instrumenter = "10.0.1")],
    ["vitest", (tools) => (tools.vitest = "4.1.12")],
    [
      "typescript checker lock integrity",
      (tools) => {
        tools.typescriptChecker.lockIntegrity = `sha512-${createHash("sha512")
          .update("different checker lock")
          .digest("base64")}`
      },
    ],
    ["TypeScript runtime", (tools) => (tools.typescript.runtimeVersion = "6.0.4")],
    ["missing tool", (tools) => delete tools.vitest],
  ]

  for (const [name, mutate] of cases) {
    const evidence = await fixture()
    mutate(evidence.inventory.provenance.tools)
    reseal(evidence)
    await assert.rejects(verifyEvidenceDocuments(evidence), /toolchain provenance/u, name)
  }
})

test("rejects local markers, dirty repositories, stale sources, and report hash drift", async () => {
  const local = await fixture()
  local.marker.releaseEligible = false
  await assert.rejects(verifyEvidenceDocuments(local), /release eligible/u)

  const dirty = await fixture()
  dirty.gitStatus = " M frontend/src/a.ts"
  await assert.rejects(verifyEvidenceDocuments(dirty), /clean repository/u)

  const stale = await fixture()
  stale.fileBytes.set("frontend/src/a.ts", Buffer.from("changed"))
  await assert.rejects(verifyEvidenceDocuments(stale), /source hash mismatch/u)

  const reportDrift = await fixture()
  reportDrift.reportTexts.set(reportDrift.mergedPath, jsonText({ schemaVersion: "1.0" }))
  await assert.rejects(verifyEvidenceDocuments(reportDrift), /report hash mismatch/u)
})

test("rejects SHA mismatch and incomplete or extra evidence file inventories", async () => {
  const shaMismatch = await fixture()
  shaMismatch.expectedSha = "b".repeat(40)
  await assert.rejects(verifyEvidenceDocuments(shaMismatch), /HEAD SHA/u)

  const missing = await fixture()
  missing.currentEvidenceFiles = []
  await assert.rejects(verifyEvidenceDocuments(missing), /file inventory/u)

  const extra = await fixture()
  extra.currentEvidenceFiles.push("frontend/src/unbound.ts")
  await assert.rejects(verifyEvidenceDocuments(extra), /file inventory/u)
})

test("rejects survivor and NoCoverage statuses even when every evidence hash is forged", async () => {
  for (const status of ["Survived", "NoCoverage"]) {
    const evidence = await fixture()
    mutateReports(evidence, (mutants) => {
      mutants[0].status = status
    })
    await assert.rejects(verifyEvidenceDocuments(evidence), /unacceptable status/u)
  }
})

test("rejects a mutant omitted from both merged and shard reports", async () => {
  const evidence = await fixture()
  mutateReports(evidence, (mutants) => mutants.pop())
  await assert.rejects(verifyEvidenceDocuments(evidence), /signatures differ/u)
})

test("rejects a forged mutation summary derived from otherwise valid reports", async () => {
  const evidence = await fixture()
  evidence.inventory.summary.totalMutants += 1
  reseal(evidence)
  await assert.rejects(verifyEvidenceDocuments(evidence), /Mutation summary differs/u)
})

test("binds release evidence to the exact workflow run and attempt", async () => {
  const wrongRun = await fixture()
  wrongRun.expectedWorkflowRunId = "43"
  await assert.rejects(verifyEvidenceDocuments(wrongRun), /workflow provenance/u)

  const wrongAttempt = await fixture()
  wrongAttempt.expectedWorkflowRunAttempt = "4"
  await assert.rejects(verifyEvidenceDocuments(wrongAttempt), /workflow provenance/u)

  const local = await fixture()
  local.expectedWorkflowRunId = undefined
  local.expectedWorkflowRunAttempt = undefined
  await assert.rejects(verifyEvidenceDocuments(local), /workflow provenance/u)
})

test("permits an earlier aggregate producer only for a selected retry candidate", async () => {
  const evidence = await fixture()
  setAggregateProducerAttempt(evidence, "2")
  evidence.expectedWorkflowRunAttempt = "3"

  await assert.rejects(verifyEvidenceDocuments(evidence), /workflow provenance/u)
  assert.equal(
    (await verifyEvidenceDocuments({ ...evidence, allowEarlierProducerAttempt: true })).runId,
    "run-a"
  )
})

test("rejects missing or tampered shard producer evidence", async () => {
  const missing = await fixture()
  missing.inventory.shardEvidence = []
  reseal(missing)
  await assert.rejects(verifyEvidenceDocuments(missing), /producer evidence inventory/u)

  const hashDrift = await fixture()
  hashDrift.shardEvidenceTexts.set(hashDrift.shardEvidencePath, "{}\n")
  await assert.rejects(verifyEvidenceDocuments(hashDrift), /producer evidence hash mismatch/u)

  const forged = await fixture()
  const producer = JSON.parse(forged.shardEvidenceTexts.get(forged.shardEvidencePath))
  producer.reportSha256 = "f".repeat(64)
  forged.shardEvidenceTexts.set(forged.shardEvidencePath, jsonText(producer))
  resealShardEvidence(forged)
  await assert.rejects(verifyEvidenceDocuments(forged), /producer evidence is stale/u)

  const indexedAttemptDrift = await fixture()
  indexedAttemptDrift.inventory.shardEvidence[0].workflowRunAttempt = "2"
  reseal(indexedAttemptDrift)
  await assert.rejects(verifyEvidenceDocuments(indexedAttemptDrift), /producer evidence index/u)
})

test("accepts an earlier producer attempt from the exact workflow run", async () => {
  const evidence = await fixture()
  const producer = JSON.parse(evidence.shardEvidenceTexts.get(evidence.shardEvidencePath))
  producer.workflowRunAttempt = "2"
  evidence.shardEvidenceTexts.set(evidence.shardEvidencePath, jsonText(producer))
  evidence.inventory.shardEvidence[0].workflowRunAttempt = "2"
  resealShardEvidence(evidence)

  assert.equal((await verifyEvidenceDocuments(evidence)).runId, "run-a")
})

test("rejects shard producer evidence from a future workflow attempt", async () => {
  const evidence = await fixture()
  const producer = JSON.parse(evidence.shardEvidenceTexts.get(evidence.shardEvidencePath))
  producer.workflowRunAttempt = "4"
  evidence.shardEvidenceTexts.set(evidence.shardEvidencePath, jsonText(producer))
  resealShardEvidence(evidence)

  await assert.rejects(verifyEvidenceDocuments(evidence), /producer evidence is stale/u)
})

test("selects a previous-attempt validated artifact for a rerun-failed roundtrip", async (t) => {
  const evidence = await fixture()
  setAggregateProducerAttempt(evidence, "2")
  const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(candidateRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(candidateRoot, evidence)

  const selected = await selectValidatedEvidenceCandidate(
    candidateSelectionOptions(evidence, candidateRoot)
  )

  assert.equal(selected.producerAttempt, 2)
  assert.equal(selected.inventory.provenance.workflowRunAttempt, "2")
  assert.equal(selected.candidateDirectory.endsWith("frontend-mutation-validated-42-2"), true)
})

test("selects the newest valid validated artifact candidate deterministically", async (t) => {
  const prior = await fixture()
  setAggregateProducerAttempt(prior, "1")
  const current = await fixture()
  const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(candidateRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(candidateRoot, prior)
  await writeValidatedEvidenceCandidate(candidateRoot, current)

  const selected = await selectValidatedEvidenceCandidate(
    candidateSelectionOptions(current, candidateRoot)
  )

  assert.equal(selected.producerAttempt, 3)
  assert.equal(selected.inventory.provenance.workflowRunAttempt, "3")
})

test("rejects malformed, foreign, future, and tampered validated artifact candidates", async (t) => {
  const cases = [
    {
      name: "future producer attempt",
      prepare: (evidence) => setAggregateProducerAttempt(evidence, "4"),
      expected: /producer attempt/u,
    },
    {
      name: "foreign workflow run",
      prepare: (evidence) => {
        evidence.inventory.provenance.workflowRunId = "43"
        reseal(evidence)
      },
      expected: /workflow provenance/u,
    },
    {
      name: "revision mismatch",
      prepare: (evidence) => {
        evidence.inventory.revision = "b".repeat(40)
        evidence.inventory.sourceRevision.revision = "b".repeat(40)
        evidence.marker.revision = "b".repeat(40)
        reseal(evidence)
      },
      expected: /revision/u,
    },
    {
      name: "source head identity mismatch",
      prepare: (evidence) => {
        evidence.inventory.sourceRevision.sourceHeadSha = "d".repeat(40)
        reseal(evidence)
      },
      expected: /revision/u,
    },
    {
      name: "base identity mismatch",
      prepare: (evidence) => {
        evidence.inventory.sourceRevision.baseSha = "e".repeat(40)
        reseal(evidence)
      },
      expected: /revision/u,
    },
    {
      name: "source input mismatch",
      prepare: (evidence) => {
        evidence.inventory.sourceRevision.inputHashes["frontend/src/a.ts"] = "f".repeat(64)
        reseal(evidence)
      },
      expected: /source input/u,
    },
    {
      name: "configuration mismatch",
      prepare: (evidence) => {
        evidence.inventory.config.sha256 = "f".repeat(64)
        reseal(evidence)
      },
      expected: /configuration/u,
    },
    {
      name: "toolchain mismatch",
      prepare: (evidence) => {
        evidence.inventory.provenance.tools.instrumenter = "10.0.1"
        reseal(evidence)
      },
      expected: /toolchain/u,
    },
    {
      name: "producer runtime mismatch",
      prepare: (evidence) => {
        evidence.inventory.provenance.platform = "win32"
        reseal(evidence)
      },
      expected: /toolchain/u,
    },
  ]
  for (const { name, prepare, expected } of cases) {
    const evidence = await fixture()
    prepare(evidence)
    const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
    t.after(() => rm(candidateRoot, { recursive: true, force: true }))
    await writeValidatedEvidenceCandidate(candidateRoot, evidence)
    await assert.rejects(
      () => selectValidatedEvidenceCandidate(candidateSelectionOptions(evidence, candidateRoot)),
      expected,
      name
    )
  }

  const malformedRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(malformedRoot, { recursive: true, force: true }))
  await writeFile(path.join(malformedRoot, "unexpected.json"), "{}\n")
  const evidence = await fixture()
  await assert.rejects(
    () => selectValidatedEvidenceCandidate(candidateSelectionOptions(evidence, malformedRoot)),
    /candidate root/u
  )

  const extraDirectoryRoot = await mkdtemp(path.join(os.tmpdir(), "stryker-validated-candidates-"))
  t.after(() => rm(extraDirectoryRoot, { recursive: true, force: true }))
  await writeValidatedEvidenceCandidate(extraDirectoryRoot, evidence)
  await mkdir(path.join(extraDirectoryRoot, "frontend-mutation-validated-42-3", "unexpected"), {
    recursive: true,
  })
  await assert.rejects(
    () => selectValidatedEvidenceCandidate(candidateSelectionOptions(evidence, extraDirectoryRoot)),
    /unexpected contents/u
  )
})

const evidenceNow = new Date("2026-12-21T08:00:00.000Z")

test("accepts a Survived mutant only through an equivalent-registry record valid on the evidence day", async () => {
  const evidence = await fixture()
  mutateReports(evidence, (mutants) => {
    mutants[0].status = "Survived"
  })
  const report = JSON.parse(evidence.reportTexts.get(evidence.mergedPath))
  const record = {
    ...frontendCandidate({
      file: "src/a.ts",
      mutant: report.files["src/a.ts"].mutants[0],
      source: evidence.sourceByFile.get("src/a.ts"),
    }),
    reason: "Both branches of the conditional are unobservable for the callers.",
    evidence: "docs/adr/ADR-061-per-mutant-equivalent-registry.md",
    approved_by: "claude-orchestrator",
    approved_on: "2026-12-19",
    expires_on: "2027-03-01",
  }
  const registry = { version: 2, equivalent_mutants: [record] }
  const derived = buildMutationInventory({
    sourceFiles: evidence.sourceFiles,
    sourceByFile: evidence.sourceByFile,
    report,
    expectedPatterns: evidence.expectedPatterns,
    preflightByFile: evidence.preflightByFile,
    toolchain: evidence.toolchain.tools,
    equivalentRegistry: registry,
    today: "2026-12-20",
  })
  evidence.inventory.generatedAt = "2026-12-20T10:00:00.000Z"
  evidence.inventory.files = derived.files
  evidence.inventory.summary = derived.summary
  reseal(evidence)

  assert.equal(derived.summary.equivalentMutants, 1)
  await assert.rejects(verifyEvidenceDocuments(evidence), /unacceptable status Survived/u)
  assert.equal(
    (await verifyEvidenceDocuments({ ...evidence, equivalentRegistry: registry })).runId,
    "run-a"
  )
  await assert.rejects(
    verifyEvidenceDocuments({
      ...evidence,
      equivalentRegistry: {
        version: 2,
        equivalent_mutants: [{ ...record, approved_on: "2026-11-01", expires_on: "2026-12-20" }],
      },
    }),
    /expires_on must be after validation day/u
  )
  await assert.rejects(
    verifyEvidenceDocuments({
      ...evidence,
      equivalentRegistry: { version: 2, equivalent_mutants: [] },
    }),
    /unacceptable status Survived/u
  )
  evidence.inventory.generatedAt = undefined
  reseal(evidence)
  await assert.rejects(
    verifyEvidenceDocuments({ ...evidence, equivalentRegistry: registry, now: evidenceNow }),
    /Mutation inventory generatedAt must be a canonical UTC timestamp/u
  )
})

async function evidenceWithSurvivor() {
  const evidence = await fixture()
  mutateReports(evidence, (mutants) => {
    mutants[0].status = "Survived"
  })
  const report = JSON.parse(evidence.reportTexts.get(evidence.mergedPath))
  const record = {
    ...frontendCandidate({
      file: "src/a.ts",
      mutant: report.files["src/a.ts"].mutants[0],
      source: evidence.sourceByFile.get("src/a.ts"),
    }),
    reason: "Both branches of the conditional are unobservable for the callers.",
    evidence: "docs/adr/ADR-061-per-mutant-equivalent-registry.md",
    approved_by: "claude-orchestrator",
    approved_on: "2026-12-19",
    expires_on: "2026-12-22",
  }
  const registry = { version: 2, equivalent_mutants: [record] }
  const derived = buildMutationInventory({
    sourceFiles: evidence.sourceFiles,
    sourceByFile: evidence.sourceByFile,
    report,
    expectedPatterns: evidence.expectedPatterns,
    preflightByFile: evidence.preflightByFile,
    toolchain: evidence.toolchain.tools,
    equivalentRegistry: registry,
    today: "2026-12-21",
  })
  evidence.inventory.generatedAt = "2026-12-21T07:00:00.000Z"
  evidence.inventory.files = derived.files
  evidence.inventory.summary = derived.summary
  reseal(evidence)
  return { evidence, registry }
}

test("the evidence day is a plausible, canonical timestamp", async () => {
  const { evidence, registry } = await evidenceWithSurvivor()
  const verify = (overrides = {}) =>
    verifyEvidenceDocuments({
      ...evidence,
      equivalentRegistry: registry,
      now: evidenceNow,
      ...overrides,
    })

  assert.equal((await verify()).runId, "run-a")

  for (const malformed of [
    "2026-12-21",
    "2026-12-21T07:00:00Z",
    "2026-12-21T07:00:00.000+00:00",
    "2026-12-21 07:00:00.000Z",
    "2026-02-30T07:00:00.000Z",
    "2026-12-21T25:00:00.000Z",
    "٢٠٢٦-12-21T07:00:00.000Z",
    1766300400000,
    null,
  ]) {
    evidence.inventory.generatedAt = malformed
    reseal(evidence)
    await assert.rejects(
      verify(),
      /Mutation inventory generatedAt must be a canonical UTC timestamp/u,
      String(malformed)
    )
  }

  evidence.inventory.generatedAt = "2026-12-21T08:04:59.000Z"
  reseal(evidence)
  assert.equal((await verify()).runId, "run-a")

  evidence.inventory.generatedAt = "2026-12-21T08:05:01.000Z"
  reseal(evidence)
  await assert.rejects(verify(), /Mutation inventory generatedAt is in the future/u)

  evidence.inventory.generatedAt = "2099-01-01T00:00:00.000Z"
  reseal(evidence)
  await assert.rejects(verify(), /generatedAt is in the future/u)
})

test("the evidence day cannot be back-dated before the shard producer evidence", async () => {
  const { evidence, registry } = await evidenceWithSurvivor()
  const setProducerTimestamp = (generatedAt) => {
    const producer = JSON.parse(evidence.shardEvidenceTexts.get(evidence.shardEvidencePath))
    producer.generatedAt = generatedAt
    evidence.shardEvidenceTexts.set(evidence.shardEvidencePath, jsonText(producer))
    resealShardEvidence(evidence)
  }
  const verify = () =>
    verifyEvidenceDocuments({ ...evidence, equivalentRegistry: registry, now: evidenceNow })

  setProducerTimestamp("2026-12-21T06:59:00.000Z")
  assert.equal((await verify()).runId, "run-a")

  // The same inventory, back-dated to a day on which the record was still valid.
  evidence.inventory.generatedAt = "2026-12-20T07:00:00.000Z"
  reseal(evidence)
  await assert.rejects(verify(), /precedes the shard producer evidence it aggregates/u)

  for (const malformed of [undefined, "yesterday", "2026-12-21T06:59:00Z", 5]) {
    setProducerTimestamp(malformed)
    await assert.rejects(
      verify(),
      /Mutation shard producer evidence generatedAt must be a canonical UTC timestamp/u,
      String(malformed)
    )
  }

  setProducerTimestamp("2099-01-01T00:00:00.000Z")
  await assert.rejects(verify(), /shard producer evidence generatedAt is in the future/u)
})

test("evidenceValidationDay returns the UTC day of a plausible timestamp", () => {
  const now = new Date("2026-12-21T00:10:00.000Z")

  assert.equal(
    evidenceValidationDay({
      generatedAt: "2026-12-20T23:59:59.999Z",
      producerTimestamps: ["2026-12-20T23:00:00.000Z", "2026-12-20T22:00:00.000Z"],
      now,
    }),
    "2026-12-20"
  )
  // A producer a few minutes after the aggregate is clock skew, not back-dating.
  assert.equal(
    evidenceValidationDay({
      generatedAt: "2026-12-20T23:59:00.000Z",
      producerTimestamps: ["2026-12-21T00:02:00.000Z"],
      now,
    }),
    "2026-12-20"
  )
  assert.throws(
    () =>
      evidenceValidationDay({
        generatedAt: "2026-12-20T23:00:00.000Z",
        producerTimestamps: ["2026-12-21T00:06:00.000Z"],
        now,
      }),
    /precedes the shard producer evidence/u
  )
})
