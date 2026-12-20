import { createElement, Suspense, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { i18n as I18nInstance } from "i18next"
import { I18nextProvider } from "react-i18next"

/** A promise the test settles by hand, to hold an async dependency open at a chosen moment. */
export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Fresh query client plus a hook wrapper that provides it, the given i18n and a Suspense boundary. */
export function createHookWrapper(i18n: I18nInstance) {
  const queryClient = new QueryClient()
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Suspense, { fallback: null }, children)
      )
    )
  return { queryClient, wrapper }
}
