import { expect, test } from "@playwright/test"

import { useMockApi } from "./utils/mockApi"

// Nothing asks for the profile again after a password sign-in: the profile form
// is filled from the sign-in answer, and a save sends what differs from it.
// The form of a student and of a teacher have different fields.
const forms = [
  { role: "student", shown: ["about", "status", "telegram"], edited: "status" },
  { role: "teacher", shown: ["telegram", "department", "position"], edited: "department" },
] as const

for (const form of forms) {
  test(`the ${form.role} profile form is filled from the password sign-in answer`, async ({
    page,
  }) => {
    await useMockApi(page, { authenticated: false, language: "en" })
    const profile = {
      about: "Third year",
      status: "Writing a paper",
      telegram: "@student",
      achievements: "Olympiad",
      department: "Physics",
      position: "Monitor",
    }
    let signedIn = false
    let reads = 0
    let saved: unknown = null
    await page.route("**/auth/login", async (route) => {
      signedIn = true
      await route.fulfill({
        json: {
          access_token: "mock-token",
          token_type: "bearer",
          user: {
            id: "5f0c7a52-8f6e-4f7e-9d5c-1f2a3b4c5d6e",
            email: "student@example.com",
            full_name: "Student",
            role: form.role,
            is_active: true,
            mfa_required: false,
            dnd_enabled: false,
            totp_enrollments: [],
            recovery_codes_left: 0,
            profile_detail: profile,
          },
        },
      })
    })
    await page.route("**/api/v1/users/me", async (route) => {
      if (route.request().method() === "PUT") saved = route.request().postDataJSON()
      else if (signedIn) reads += 1
      await route.fallback()
    })

    await page.goto("/login")
    await page.locator('input[name="email"]').fill("student@example.com")
    await page.locator('input[name="password"]').fill("Password123")
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(/\/dashboard|\/$/)
    // In-app navigation: a reload would read the profile again.
    await page.evaluate(() => {
      window.history.pushState({}, "", "/settings?edit=1")
      window.dispatchEvent(new PopStateEvent("popstate"))
    })

    for (const field of form.shown) {
      await expect(page.locator(`#profile-${field}`)).toHaveValue(profile[field])
    }
    if (form.role === "student") {
      await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue(profile.achievements)
    }
    expect(reads).toBe(0)
    await page.locator(`#profile-${form.edited}`).fill("Changed here")
    await page.getByRole("button", { name: /^save/i }).first().click()
    await expect.poll(() => saved).toEqual({ profile_detail: { [form.edited]: "Changed here" } })
  })
}
