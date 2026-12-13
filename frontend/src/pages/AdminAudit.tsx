import "@/styles/tokens/admin.css"
import Layout from "@/components/Layout"
import { FeatureErrorBoundary } from "@/components/error/FeatureErrorBoundary"
import { AdminAuditFeature } from "@/features/admin"

/**
 * AdminAudit page — thin wrapper.
 *
 * Mirror of `pages/Activity.tsx`: the page owns the <Layout>
 * chrome, the feature owns content + state. FeatureErrorBoundary isolates a
 * renderer crash from the global navbar. Default export preserved at the
 * previous path + name so route lazy-imports and unit tests resolve without
 * changes.
 */
export default function AdminAudit() {
  return (
    <Layout>
      <FeatureErrorBoundary featureName="admin-audit">
        <AdminAuditFeature />
      </FeatureErrorBoundary>
    </Layout>
  )
}
