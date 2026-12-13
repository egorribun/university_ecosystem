/**
 * Messenger Feature
 *
 * Handles real-time chat: WebSocket connection, messages, conversations.
 *
 * MessengerFeature orchestrator added (mirror of
 * features/activity/index.ts + features/events/index.ts pattern).
 * pages/Messenger.tsx is now a thin FeatureErrorBoundary wrapper that
 * delegates to MessengerFeature.
 */

// API
export * from "@/api/chat"

// Orchestrator
export { default as MessengerFeature } from "./MessengerFeature"
