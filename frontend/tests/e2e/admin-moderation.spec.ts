import { expect, test, type Page, type Route } from "./test"
import { useMockApi } from "./utils/mockApi"

/**
 * Admin moderation audit specs — W24.
 *
 * Verifies that moderation actions recorded in the admin audit log render on
 * the hydrated /admin/audit route.
 */

const MOCK_AUDIT_ENTRY = {
  id: "audit-uuid-1",
  action: "moderation.dismiss_report",
  resource_type: "report",
  resource_id: "report-uuid-1",
  actor_user_id: "uuid-1",
  actor_name: "Admin User",
  subject_user_id: null,
  subject_name: null,
  created_at: new Date().toISOString(),
  ip_address: "127.0.0.1",
  user_agent: "Playwright",
  signature_scheme: "canonical_v2",
  is_valid: true,
  authenticated_fields: ["action", "resource_type", "resource_id"],
  unauthenticated_fields: [],
  context: { reason: "Inappropriate content" },
}

async function setupAdminAuditRoute(page: Page): Promise<void> {
  await page.route("**/api/v1/admin/audit**", (route: Route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [MOCK_AUDIT_ENTRY], total: 1 }),
    })
  })
}

test.describe("Admin moderation", () => {
  test("an audit log entry appears after the action", async ({ page }) => {
    const mock = await useMockApi(page)
    mock.state.profile.role = "admin"
    await setupAdminAuditRoute(page)
    await mock.login(page)
    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

    // The explicit E2E SSR marker models a student, so enter /admin/audit
    // through the hydrated router navigation to preserve the admin profile.
    await page
      .getByRole("button", {
        name: /Дополнительная навигация|Открыть меню|More navigation|Additional navigation|Open menu/i,
      })
      .click()
    const auditLink = page
      .getByRole("menuitem", { name: /^(Аудит|Audit)$/i })
      .or(page.getByRole("link", { name: /^(Аудит|Audit)$/i }))
      .first()
    await auditLink.click()
    await page.waitForURL(/\/admin\/audit$/)

    await expect(page.getByText("MODERATION DISMISS_REPORT").first()).toBeVisible({
      timeout: 15_000,
    })
  })
})
