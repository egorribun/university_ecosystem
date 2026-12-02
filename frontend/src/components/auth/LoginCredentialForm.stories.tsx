import type { Meta, StoryObj, Decorator } from "@storybook/react-vite"
import { useState } from "react"
import { useForm } from "react-hook-form"
import { AuthLayout } from "./AuthLayout"
import { LoginCredentialForm } from "./LoginCredentialForm"
import type { useLoginForm } from "@/hooks/auth/useLoginFlow"
import type { LoginValues } from "@/features/auth/schemas"

// LoginCredentialForm Storybook fixture.
//
// The component consumes the entire `useLoginForm()` return as a single `form`
// prop — it never calls the coupled hook itself, so a story supplies a
// tsc-typed mock object. The one field that must be live is `form.form` (a
// react-hook-form instance: register/control/formState power the inputs), so
// the harness calls a real `useForm<LoginValues>` + real useState for
// caps/showPassword (the component uses functional updaters). The `<Link>`s
// need RouterProvider (global preview decorator). The decorator renders the
// production `AuthLayout` card so the story matches /login.
//
// Variants: Default, WithError, WithEmailSuggestion, and DarkMode.

const themed = (dark: boolean): Decorator =>
  function LoginStoryFrame(Story) {
    return (
      <div className={dark ? "dark" : undefined}>
        <AuthLayout screen="login" labelledBy="login-heading">
          <Story />
        </AuthLayout>
      </div>
    )
  }

function LoginHarness({ overrides }: { overrides?: Partial<ReturnType<typeof useLoginForm>> }) {
  const form = useForm<LoginValues>({
    defaultValues: { email: "", password: "", rememberEmail: false, trustDevice: false },
  })
  const [caps, setCaps] = useState(false)
  const [showPassword, setShowPassword] = useState(false)

  const mockForm: ReturnType<typeof useLoginForm> = {
    form,
    savedEmail: "",
    caps,
    setCaps,
    showPassword,
    setShowPassword,
    emailSuggestion: null,
    applySuggestion: () => {},
    handleEmailBlur: async () => {},
    activeEmail: "",
    submitting: false,
    submitError: undefined,
    onSubmit: form.handleSubmit(async () => {}),
    pendingMfa: null,
    ...overrides,
  }

  return <LoginCredentialForm form={mockForm} />
}

const meta: Meta<typeof LoginCredentialForm> = {
  title: "Auth/LoginCredentialForm",
  component: LoginCredentialForm,
  parameters: {
    layout: "fullscreen",
  },
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof LoginCredentialForm>

export const Default: Story = {
  render: () => <LoginHarness />,
  decorators: [themed(false)],
}

export const WithError: Story = {
  render: () => <LoginHarness overrides={{ submitError: "Invalid email or password" }} />,
  decorators: [themed(false)],
  parameters: {
    docs: {
      description: { story: "Root submit error rendered in the assertive `aria-live` slot." },
    },
  },
}

export const WithEmailSuggestion: Story = {
  render: () => <LoginHarness overrides={{ emailSuggestion: "student@guu.ru" }} />,
  decorators: [themed(false)],
  parameters: {
    docs: {
      description: { story: "Fuzzy email-domain suggestion banner with the apply-suggestion CTA." },
    },
  },
}

export const DarkMode: Story = {
  render: () => <LoginHarness />,
  decorators: [themed(true)],
  parameters: { backgrounds: { default: "dark" } },
}
