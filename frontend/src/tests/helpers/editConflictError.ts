import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios"

/** The server's refusal of a save made from an older version (HTTP 412). */
export function editConflictError(): AxiosError {
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
  const response: AxiosResponse = {
    data: { type: "https://api.university.edu/probs/edit-conflict", status: 412 },
    status: 412,
    statusText: "Precondition Failed",
    headers: new AxiosHeaders(),
    config,
  }
  return new AxiosError("Precondition Failed", "ERR_BAD_REQUEST", config, undefined, response)
}
