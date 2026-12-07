export interface RateLimitRule {
  limit: number
  windowSeconds: number
}

export type LoginBudgetOutcome = "admitted" | "rate-limited" | "unexpected"

export declare const LIVE_AUTH_LOGIN_RATE_LIMIT: string
export declare function parseRateLimit(value: string): RateLimitRule
export declare function liveLoginRateLimitRule(value?: string): RateLimitRule
export declare function maxAttemptsUntilRateLimited(rule: RateLimitRule): number
export declare function classifyLoginBudgetStatus(status: number): LoginBudgetOutcome
export declare function rateLimitLimitHeaderMatchesRule(
  headerValue: string | undefined,
  rule: RateLimitRule
): boolean
export declare function remainingHeaderValue(headerValue: string | undefined): number | null
export declare function rateLimitRetryAfterWithinWindow(
  headerValue: string | undefined,
  rule: RateLimitRule
): boolean
export declare function secondsUntilWindowDrained(
  lastAdmittedAtMs: number,
  nowMs: number,
  rule: RateLimitRule
): number
export declare function expectedRemainingAfterWindow(rule: RateLimitRule): number

/** The login form's auth.json copy the rate-limit message is built from. */
export interface LoginRateLimitCopy {
  messages: { rateLimitedRetry: string }
  login: { duration: Record<string, string> }
}

export declare function loginRateLimitMessage(
  retryAfterHeader: string | undefined,
  auth: LoginRateLimitCopy,
  language?: string
): string
