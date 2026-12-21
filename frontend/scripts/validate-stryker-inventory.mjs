#!/usr/bin/env node

import { createHash } from "node:crypto"
import { glob } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import { Instrumenter } from "@stryker-mutator/instrumenter"

import {
  createEquivalentLedger,
  frontendCandidate,
  loadEquivalentRegistry,
  utcDay,
} from "./stryker-equivalent-registry.mjs"
import {
  canonicalInstrumenterConfig,
  isGovernedIgnoredMutant,
  resolveInstrumenterOptions,
} from "./stryker-presentation-ignorer.mjs"
import {
  assertCanonicalCheckerToolchain,
  assertCanonicalTypeScriptCheckerConfig,
  canonicalTypeScriptCheckerToolchain,
} from "./stryker-checker-config.mjs"

export {
  assertCanonicalCheckerToolchain,
  assertCanonicalTypeScriptCheckerConfig,
  canonicalTypeScriptCheckerConfig,
} from "./stryker-checker-config.mjs"

const frontendRoot = fileURLToPath(new URL("..", import.meta.url))

/**
 * The equivalent-registry inputs of one aggregate run (ADR-061): the registry
 * file, the UTC day it is judged on, and whether the run covers only part of
 * the source denominator (a local focused run).
 */
export async function equivalentRegistryContext({ partialDenominator = false, now } = {}) {
  return {
    equivalentRegistry: await loadEquivalentRegistry(),
    today: utcDay(now ?? new Date()),
    partialDenominator,
  }
}

export function buildCanonicalCheckerToolchain({
  packageManifest,
  packageLock,
  checkerPackage,
  typescriptPackage,
  typescriptRuntimeVersion,
  strykerCoreVersion,
}) {
  const { checkerDependencySpec, checkerPackageName, typescriptDependencySpec } =
    canonicalTypeScriptCheckerToolchain
  const rootLock = packageLock?.packages?.[""]
  const coreLock = packageLock?.packages?.["node_modules/@stryker-mutator/core"]
  const checkerLock = packageLock?.packages?.[`node_modules/${checkerPackageName}`]
  const typescriptLock = packageLock?.packages?.["node_modules/typescript"]
  if (
    packageManifest?.devDependencies?.[checkerPackageName] !== checkerDependencySpec ||
    rootLock?.devDependencies?.[checkerPackageName] !== checkerDependencySpec ||
    packageManifest?.devDependencies?.["@stryker-mutator/core"] !==
      rootLock?.devDependencies?.["@stryker-mutator/core"] ||
    coreLock?.version !== strykerCoreVersion ||
    checkerPackage?.name !== checkerPackageName ||
    checkerPackage?.version !== canonicalTypeScriptCheckerToolchain.checkerPackageVersion ||
    checkerLock?.version !== canonicalTypeScriptCheckerToolchain.checkerLockVersion ||
    typeof checkerLock.integrity !== "string" ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(checkerLock.integrity) ||
    checkerPackage?.peerDependencies?.["@stryker-mutator/core"] !== strykerCoreVersion ||
    packageManifest?.devDependencies?.typescript !== typescriptDependencySpec ||
    rootLock?.devDependencies?.typescript !== typescriptDependencySpec ||
    typescriptPackage?.name !== canonicalTypeScriptCheckerToolchain.typescriptPackageName ||
    typescriptPackage?.version !== canonicalTypeScriptCheckerToolchain.typescriptPackageVersion ||
    typescriptLock?.name !== canonicalTypeScriptCheckerToolchain.typescriptPackageName ||
    typescriptLock?.version !== canonicalTypeScriptCheckerToolchain.typescriptLockVersion ||
    typescriptRuntimeVersion !== canonicalTypeScriptCheckerToolchain.typescriptRuntimeVersion
  ) {
    throw new Error("Installed Stryker checker or TypeScript metadata differs from the source lock")
  }

  const toolchain = {
    typescriptChecker: {
      packageName: checkerPackageName,
      pluginName: canonicalTypeScriptCheckerToolchain.checkerPluginName,
      dependencySpec: checkerDependencySpec,
      packageVersion: checkerPackage.version,
      lockVersion: checkerLock.version,
      lockIntegrity: checkerLock.integrity,
    },
    typescript: {
      dependencySpec: typescriptDependencySpec,
      packageName: typescriptPackage.name,
      packageVersion: typescriptPackage.version,
      lockVersion: typescriptLock.version,
      runtimeVersion: typescriptRuntimeVersion,
    },
  }
  assertCanonicalCheckerToolchain(toolchain)
  return toolchain
}

function normalizePath(value) {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("Stryker source path is invalid")
  }
  const slashPath = value.replaceAll("\\", "/").replace(/^\.\//u, "")
  if (
    slashPath === "" ||
    slashPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(slashPath) ||
    slashPath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`Stryker source path is not a canonical relative path: ${value}`)
  }
  return slashPath
}

function assertFrontendPolicy(policy) {
  if (
    !policy ||
    typeof policy !== "object" ||
    !policy.frontend ||
    !Array.isArray(policy.frontend.include) ||
    !Array.isArray(policy.frontend.exclude) ||
    policy.frontend.include.length === 0
  ) {
    throw new Error("Frontend coverage source policy is missing include/exclude arrays")
  }
}

export function mutationPatternsFromPolicy(policy) {
  assertFrontendPolicy(policy)
  return [...policy.frontend.include, ...policy.frontend.exclude.map((pattern) => `!${pattern}`)]
}

function assertStringArray(value, description) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${description} must be an array of strings`)
  }
}

function sourceSha256(source) {
  return createHash("sha256").update(source).digest("hex")
}

function locationPoint(point) {
  if (
    !point ||
    typeof point !== "object" ||
    !Number.isInteger(point.line) ||
    !Number.isInteger(point.column) ||
    point.line < 0 ||
    point.column < 0
  ) {
    throw new Error("Stryker mutant location point is invalid")
  }
  return { line: point.line, column: point.column }
}

export function mutantSignature(mutant, sourcePath = mutant?.fileName) {
  if (
    !mutant ||
    typeof mutant !== "object" ||
    typeof mutant.mutatorName !== "string" ||
    typeof mutant.replacement !== "string" ||
    !mutant.location ||
    typeof mutant.location !== "object" ||
    typeof sourcePath !== "string"
  ) {
    throw new Error("Stryker mutant signature metadata is invalid")
  }
  const start = locationPoint(mutant.location.start)
  const end = locationPoint(mutant.location.end)
  if (end.line < start.line || (end.line === start.line && end.column < start.column)) {
    throw new Error("Stryker mutant location range is invalid")
  }
  return JSON.stringify({
    sourcePath: normalizePath(sourcePath),
    mutatorName: mutant.mutatorName,
    replacement: mutant.replacement,
    start,
    end,
  })
}

const quietLogger = {
  debug() {},
  info() {},
  isDebugEnabled() {
    return false
  },
}

export async function generateInstrumenterPreflight({
  sourceFiles,
  sourceByFile,
  instrumenterOptions,
}) {
  assertStringArray(sourceFiles, "Source denominator")
  if (!(sourceByFile instanceof Map)) {
    throw new Error("Current source snapshots must be provided as a Map")
  }
  if (!instrumenterOptions || typeof instrumenterOptions !== "object") {
    throw new Error("Instrumenter options must be provided")
  }

  const instrumenter = new Instrumenter(quietLogger)
  const preflightByFile = new Map()
  // Small batches keep Babel's transient AST memory bounded while preserving
  // the exact parser, mutator and ignorer semantics used by Stryker 9.
  for (let offset = 0; offset < sourceFiles.length; offset += 25) {
    const batch = sourceFiles.slice(offset, offset + 25)
    const files = batch.map((file) => {
      const source = sourceByFile.get(file)
      if (typeof source !== "string") {
        throw new Error(`Current source snapshot is missing for ${file}`)
      }
      return { name: file, content: source, mutate: true }
    })
    const result = await instrumenter.instrument(
      files,
      resolveInstrumenterOptions(instrumenterOptions)
    )
    // Only the ADR-040 presentation policy may ignore a mutant; source
    // directives such as `// Stryker disable` stay forbidden.
    const ignored = result.mutants.find(
      (mutant) =>
        (mutant.status === "Ignored" || typeof mutant.statusReason === "string") &&
        !isGovernedIgnoredMutant(mutant)
    )
    if (ignored) {
      throw new Error(
        `Stryker ignore directive is forbidden in ${normalizePath(ignored.fileName)} (${ignored.statusReason ?? "no reason"})`
      )
    }
    for (const file of batch) {
      const source = sourceByFile.get(file)
      preflightByFile.set(file, {
        sourceSha256: sourceSha256(source),
        mutants: result.mutants.filter((mutant) => normalizePath(mutant.fileName) === file),
      })
    }
  }
  return preflightByFile
}

function unacceptableStatusMessage({ file, mutant, source }) {
  const base = `Stryker mutant ${mutant.id} has unacceptable status ${mutant.status}`
  if (mutant.status === "Timeout" || mutant.status === "RuntimeError") {
    return `${base}: ${mutant.status} can never be registered as equivalent`
  }
  if (mutant.status === "Survived" || mutant.status === "NoCoverage") {
    try {
      const candidate = JSON.stringify(frontendCandidate({ file, mutant, source }))
      return `${base}: no unexpired equivalent-registry record matches it; a record for it names ${candidate}`
    } catch (error) {
      return `${base}: no equivalent-registry record can name it (${error.message})`
    }
  }
  return base
}

export function buildMutationInventory({
  sourceFiles,
  sourceByFile,
  report,
  expectedPatterns,
  preflightByFile,
  toolchain,
  equivalentRegistry,
  today,
  partialDenominator = false,
}) {
  assertStringArray(sourceFiles, "Source denominator")
  assertStringArray(expectedPatterns, "Expected mutation patterns")
  if (!(sourceByFile instanceof Map)) {
    throw new Error("Current source snapshots must be provided as a Map")
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error("Stryker report must be an object")
  }
  if (report.schemaVersion !== "1.0") {
    throw new Error("Stryker report schemaVersion must equal 1.0")
  }
  if (!(preflightByFile instanceof Map)) {
    throw new Error("Instrumenter preflight must be provided as a Map")
  }

  const actualPatterns = report.config?.mutate
  assertStringArray(actualPatterns, "Stryker report mutation scope")
  if (JSON.stringify(actualPatterns) !== JSON.stringify(expectedPatterns)) {
    throw new Error("Stryker report mutation scope does not match the frontend denominator")
  }
  const reportInstrumenterOptions = {
    plugins: report.config?.mutator?.plugins,
    excludedMutations: report.config?.mutator?.excludedMutations,
    ignorers: report.config?.ignorers,
  }
  if (JSON.stringify(reportInstrumenterOptions) !== JSON.stringify(canonicalInstrumenterConfig)) {
    throw new Error("Stryker report instrumenter options do not match the fail-closed contract")
  }
  if (report.config?.coverageAnalysis !== "perTest") {
    throw new Error("Stryker report coverageAnalysis must equal perTest")
  }
  if (report.config?.incremental !== false) {
    throw new Error("Stryker report incremental must be disabled for canonical evidence")
  }
  assertCanonicalTypeScriptCheckerConfig(report.config)
  if (!report.files || typeof report.files !== "object" || Array.isArray(report.files)) {
    throw new Error("Stryker report files must be an object")
  }

  const normalizedSources = sourceFiles.map(normalizePath).sort()
  const sourceSet = new Set(normalizedSources)
  const caseFoldedSources = new Set(
    normalizedSources.map((file) => file.toLocaleLowerCase("en-US"))
  )
  if (
    sourceSet.size !== normalizedSources.length ||
    caseFoldedSources.size !== normalizedSources.length
  ) {
    throw new Error("Source denominator contains duplicate files")
  }
  if (sourceSet.size === 0) {
    throw new Error("Source denominator is empty")
  }

  const reportFiles = new Map()
  const reportFileAliases = new Set()
  for (const [rawFile, fileReport] of Object.entries(report.files)) {
    const file = normalizePath(rawFile)
    const alias = file.toLocaleLowerCase("en-US")
    if (reportFiles.has(file) || reportFileAliases.has(alias)) {
      throw new Error(`Stryker report contains a duplicate path alias: ${rawFile}`)
    }
    reportFiles.set(file, fileReport)
    reportFileAliases.add(alias)
  }
  for (const file of reportFiles.keys()) {
    if (!sourceSet.has(file)) {
      throw new Error(`Stryker report contains out-of-denominator file: ${file}`)
    }
  }

  let totalMutants = 0
  let killedMutants = 0
  let nonViableMutants = 0
  let ignoredMutants = 0
  let checkerToolchainValidated = false
  const mutantIds = new Set()
  // ADR-061: a Survived or NoCoverage mutant is accepted only through an
  // unexpired registry record that matches its exact identity and fingerprint.
  const equivalents = createEquivalentLedger({
    registry: equivalentRegistry,
    today,
    sourceFiles: normalizedSources,
    partialDenominator,
  })
  const files = normalizedSources.map((file) => {
    const currentSource = sourceByFile.get(file)
    if (typeof currentSource !== "string") {
      throw new Error(`Current source snapshot is missing for ${file}`)
    }
    const currentSourceSha256 = sourceSha256(currentSource)
    const preflight = preflightByFile.get(file)
    if (!preflight || preflight.sourceSha256 !== currentSourceSha256) {
      throw new Error(`Instrumenter preflight source snapshot is stale or missing for ${file}`)
    }
    if (!Array.isArray(preflight.mutants)) {
      throw new Error(`Instrumenter preflight mutants must be an array for ${file}`)
    }
    const fileReport = reportFiles.get(file)
    if (!fileReport) {
      if (preflight.mutants.length > 0) {
        throw new Error(
          `Stryker report omitted ${file}, but the instrumenter preflight generated ${preflight.mutants.length} mutant(s)`
        )
      }
      return {
        path: file,
        classification: "zero-mutant",
        mutantCount: 0,
        sourceSha256: currentSourceSha256,
      }
    }
    if (fileReport.source !== currentSource) {
      throw new Error(`Stryker source snapshot is stale for ${file}`)
    }
    if (!Array.isArray(fileReport.mutants)) {
      throw new Error(`Stryker mutants must be an array for ${file}`)
    }
    const expectedSignatures = preflight.mutants
      .map((mutant) => mutantSignature(mutant, file))
      .sort()
    const actualSignatures = fileReport.mutants
      .map((mutant) => mutantSignature(mutant, file))
      .sort()
    if (JSON.stringify(actualSignatures) !== JSON.stringify(expectedSignatures)) {
      throw new Error(
        `Stryker mutant signatures differ from the instrumenter preflight for ${file}`
      )
    }
    const ignoredSignatures = (mutants) =>
      mutants
        .filter((mutant) => mutant?.status === "Ignored")
        .map((mutant) => mutantSignature(mutant, file))
        .sort()
    if (
      JSON.stringify(ignoredSignatures(fileReport.mutants)) !==
      JSON.stringify(ignoredSignatures(preflight.mutants))
    ) {
      throw new Error(`Stryker ignored mutants differ from the instrumenter preflight for ${file}`)
    }

    for (const mutant of fileReport.mutants) {
      if (!mutant || typeof mutant !== "object" || typeof mutant.id !== "string") {
        throw new Error(`Stryker mutant metadata is invalid for ${file}`)
      }
      if (mutantIds.has(mutant.id)) {
        throw new Error(`Duplicate Stryker mutant id: ${mutant.id}`)
      }
      mutantIds.add(mutant.id)
      totalMutants += 1
      if (equivalents.accept({ file, mutant, source: currentSource })) continue
      if (mutant.status === "Killed") {
        killedMutants += 1
        continue
      }
      if (mutant.status === "CompileError") {
        if (!checkerToolchainValidated) {
          assertCanonicalCheckerToolchain(toolchain)
          checkerToolchainValidated = true
        }
        if (typeof mutant.statusReason !== "string" || mutant.statusReason.trim() === "") {
          throw new Error(`CompileError mutant ${mutant.id} lacks a status reason`)
        }
        nonViableMutants += 1
        continue
      }
      if (isGovernedIgnoredMutant(mutant)) {
        ignoredMutants += 1
        continue
      }
      throw new Error(unacceptableStatusMessage({ file, mutant, source: currentSource }))
    }

    return {
      path: file,
      classification: fileReport.mutants.length === 0 ? "zero-mutant" : "mutated",
      mutantCount: fileReport.mutants.length,
      sourceSha256: currentSourceSha256,
    }
  })

  equivalents.assertNoStaleRecords()
  const equivalentMutants = equivalents.acceptedCount
  if (killedMutants === 0) {
    throw new Error("Stryker report contains no viable mutants")
  }
  const viableMutants = totalMutants - nonViableMutants - ignoredMutants - equivalentMutants
  const viableMutantScore = (killedMutants / viableMutants) * 100
  if (viableMutantScore !== 100) {
    throw new Error(`Stryker viable mutation score is ${viableMutantScore}, expected 100`)
  }

  const mutatedFiles = files.filter(({ classification }) => classification === "mutated").length
  return {
    files,
    summary: {
      denominatorFiles: files.length,
      mutatedFiles,
      zeroMutantFiles: files.length - mutatedFiles,
      totalMutants,
      killedMutants,
      nonViableMutants,
      ignoredMutants,
      equivalentMutants,
      viableMutantScore,
    },
  }
}

export async function listPolicyFiles(policy, root = frontendRoot) {
  assertFrontendPolicy(policy)
  const included = new Set()
  for (const pattern of policy.frontend.include) {
    for await (const file of glob(pattern, {
      cwd: root,
      exclude: policy.frontend.exclude,
    })) {
      included.add(normalizePath(file))
    }
  }
  return [...included].sort()
}
