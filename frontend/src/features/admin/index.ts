/**
 * Admin Feature
 *
 * Handles admin panels: users, audit, notifications, feature flags.
 *
 * Features/admin/ structure migration.
 * Mirror of Activity orchestrator pattern: page-level files
 * (`@/pages/Admin*.tsx`) are thin <Layout><FeatureErrorBoundary> wrappers;
 * the Feature orchestrators here own content + state.
 */

// Feature orchestrators
export { AdminUsersFeature } from "./AdminUsersFeature"
export { AdminFeatureFlagsFeature } from "./AdminFeatureFlagsFeature"
export { AdminAuditFeature } from "./AdminAuditFeature"
export { AdminNotificationsFeature } from "./AdminNotificationsFeature"

// API
export * from "@/api/notifications"
