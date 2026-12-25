import { isAxiosError } from "axios"

/** The gateway's problem type for a session that is expired or revoked. */
const SESSION_REVOKED_PROBLEM_TYPE = "https://api.university.edu/probs/session-revoked"

/**
 * The server holds no session for these credentials: any 401, or a 403 whose
 * problem type says the session is revoked. Anything else, such as a CSRF
 * rejection, a 5xx or a network error, says nothing about the session.
 */
export const isAlreadySignedOutResponse = (error: unknown): boolean => {
  if (!isAxiosError(error) || !error.response) return false
  const { status, data } = error.response
  if (status === 401) return true
  return (
    status === 403 &&
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === SESSION_REVOKED_PROBLEM_TYPE
  )
}
