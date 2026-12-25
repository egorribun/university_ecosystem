import { expect, test } from "@playwright/test"

import { useMockApi } from "./utils/mockApi"

// Nothing asks for the profile again after a password sign-in: the profile form
// is filled from the sign-in answer, and a save sends what differs from it.
test("the profile form is filled from the password sign-in answer", async ({ page }) => {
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
          role: "student",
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

  const { achievements, ...inputs } = profile
  for (const [field, value] of Object.entries(inputs)) {
    await expect(page.locator(`#profile-${field}`)).toHaveValue(value)
  }
  await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue(achievements)
  expect(reads).toBe(0)
  await page.locator("#profile-status").fill("Writing a thesis")
  await page.getByRole("button", { name: /^save/i }).first().click()
  await expect.poll(() => saved).toEqual({ profile_detail: { status: "Writing a thesis" } })
})
