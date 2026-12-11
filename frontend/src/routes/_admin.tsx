import { useEffect, useState } from "react"
import { createFileRoute, Outlet, useNavigate } from "@tanstack/react-router"
import { useAuthStore } from "@/stores/useAuthStore"
import { evaluateAdminGuard, getAdminRedirectTarget } from "./guards"

// `.admin-theme` marks the admin scope (the admin visual smoke asserts it);
// the pages sit on the same flat page surface as the rest of the app.
//
// Mounted-state pattern: the server and the first client render both see
// `mounted=false` and render the outlet, so hydration matches. Only after
// mount does a settled non-admin state render nothing while the reactive
// redirect below runs.
function AdminLayout() {
  const [mounted, setMounted] = useState(false)
  const user = useAuthStore((state) => state.user)
  const loading = useAuthStore((state) => state.loading)
  const navigate = useNavigate()
  const redirectTarget = getAdminRedirectTarget({ user, loading })
  useEffect(() => {
    setMounted(true)
  }, [])
  useEffect(() => {
    if (redirectTarget) void navigate({ to: redirectTarget, replace: true })
  }, [navigate, redirectTarget])

  if (mounted && redirectTarget) return null
  return (
    <div className="admin-theme">
      <Outlet />
    </div>
  )
}

export const Route = createFileRoute("/_admin")({
  // _admin is a sibling of _auth under __root.tsx and inherits `ssr: true`
  // from the root route; AdminLayout and Navbar guard browser-only APIs with
  // mounted state for hydration parity.
  // SSR auth comes from the verified request-scoped RouterContext. Client
  // navigation uses Zustand because client RouterContext is static.
  // Wave 179 SW8 — beforeLoad extracted to pure `evaluateAdminGuard`
  // (closes W174 §Honesty #4-routeGuards). Behavior preserved exactly:
  // unauth → /login, non-admin → /dashboard, admin → proceed.
  beforeLoad: ({ context }) =>
    evaluateAdminGuard(
      import.meta.env.SSR
        ? {
            user: context.auth.isAuth ? context.auth.user : null,
            loading: context.auth.loading,
          }
        : useAuthStore.getState()
    ),
  component: AdminLayout,
})
