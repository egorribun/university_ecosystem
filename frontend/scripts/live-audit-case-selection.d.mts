export type LiveAuditProject = "desktop" | "mobile"

export interface LiveAuditCaseSelection {
  readonly files: readonly string[]
  readonly grep: RegExp[]
  readonly projects: readonly LiveAuditProject[]
}

export declare function selectLiveAuditCases(
  requested: readonly string[],
  projectOverride?: LiveAuditProject
): LiveAuditCaseSelection

export declare function selectLiveAuditCasesFromEnvironment(
  raw: string | undefined,
  projectOverride?: LiveAuditProject
): LiveAuditCaseSelection | undefined

export declare const liveAuditCaseIds: readonly string[]
