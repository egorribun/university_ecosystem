import { LazyMotion, domAnimation } from "framer-motion"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

import { Button } from "@/components/ui/Button"
import { Card } from "@/components/ui/Card"
import { Input } from "@/components/ui/Input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/RadioGroup"
import { Select } from "@/components/ui/Select"
import { TextField } from "@/components/ui/TextField"
import { Textarea } from "@/components/ui/Textarea"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

// Select calls useTranslation("common"); the other six components below don't
// use i18n, so a file-level stub is the simplest self-contained provider.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))

// framer-motion `m.*` (RadioGroupItem indicator, Select listbox) need LazyMotion.
const renderMotion = (ui: React.ReactElement) =>
  render(<LazyMotion features={domAnimation}>{ui}</LazyMotion>)

// --------------------------------------------------------------------------- #
// Button — loading/disabled gating, polymorphic `as`, haptics, icons          #
// --------------------------------------------------------------------------- #

describe("Button", () => {
  it("keeps compact controls at least 44px tall and wide", () => {
    render(<Button size="sm">I</Button>)
    expect(screen.getByRole("button", { name: "I" })).toHaveClass("min-h-11", "min-w-11")
  })

  it("renders an enabled solid button and fires onClick", () => {
    const onClick = vi.fn()
    render(<Button onClick={onClick}>Click</Button>)
    const btn = screen.getByRole("button", { name: "Click" })
    expect(btn).not.toBeDisabled()
    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("shows aria-busy + aria-disabled and blocks onClick while loading", () => {
    const onClick = vi.fn()
    render(
      <Button loading onClick={onClick} leadingIcon={<i data-testid="lead" />}>
        Save
      </Button>
    )
    const btn = screen.getByRole("button")
    expect(btn).toHaveAttribute("aria-busy", "true")
    expect(btn).toHaveAttribute("aria-disabled", "true")
    // Not disabled: a disabled button that had focus drops it to <body>.
    expect(btn).toBeEnabled()
    expect(screen.getByTestId("lead")).toBeInTheDocument()
    fireEvent.click(btn)
    expect(onClick).not.toHaveBeenCalled() // isDisabled → handleClick returns early
  })

  it("renders polymorphic as=a with aria-disabled and no disabled attr", () => {
    const onClick = vi.fn()
    render(
      <Button
        as="a"
        variant="outline"
        size="lg"
        disabled
        onClick={onClick}
        trailingIcon={<i data-testid="tr" />}
      >
        link
      </Button>
    )
    const link = screen.getByText("link").closest("a")
    expect(link).toBeInTheDocument()
    expect(link).toHaveAttribute("aria-disabled", "true")
    expect(link).not.toHaveAttribute("disabled") // not a <button> element
    expect(screen.getByTestId("tr")).toBeInTheDocument()
    fireEvent.click(link!)
    expect(onClick).not.toHaveBeenCalled()
  })

  it("opts every button into light haptic feedback by default", () => {
    render(<Button>Default feedback</Button>)
    expect(screen.getByRole("button", { name: "Default feedback" })).toHaveAttribute(
      "data-haptic",
      "light"
    )
  })

  it("preserves the diagnostic display name", () => {
    expect((Button as { displayName?: string }).displayName).toBe("Button")
  })
})

// --------------------------------------------------------------------------- #
// Input / Textarea — aria-invalid from `error`, value forwarding              #
// --------------------------------------------------------------------------- #

describe("Input", () => {
  it("keeps the compact input at least 44px tall", () => {
    render(<Input size="sm" aria-label="Compact input" />)
    expect(screen.getByRole("textbox", { name: "Compact input" })).toHaveClass("min-h-11")
  })

  it("sets aria-invalid from error and forwards onChange", () => {
    const onChange = vi.fn()
    render(<Input value="x" onChange={onChange} error size="sm" placeholder="ph" />)
    const input = screen.getByPlaceholderText("ph")
    expect(input).toHaveAttribute("aria-invalid", "true")
    fireEvent.change(input, { target: { value: "y" } })
    expect(onChange).toHaveBeenCalled()
  })

  it("defaults aria-invalid to false", () => {
    render(<Input placeholder="p2" />)
    expect(screen.getByPlaceholderText("p2")).toHaveAttribute("aria-invalid", "false")
  })
})

describe("Textarea", () => {
  it("sets aria-invalid + rows and honors fullWidth=false", () => {
    render(<Textarea error fullWidth={false} rows={5} placeholder="t" />)
    const area = screen.getByPlaceholderText("t")
    expect(area).toHaveAttribute("aria-invalid", "true")
    expect(area).toHaveAttribute("rows", "5")
  })

  it("sets the base type size beside its text colour", () => {
    render(<Textarea aria-label="size probe" />)
    const area = screen.getByRole("textbox", { name: "size probe" })
    // A bare text-(--fs-base) compiled to a colour and cn() dropped it for
    // text-text-primary, so the field inherited its parent's size.
    expect(area).toHaveClass("text-(length:--fs-base)", "text-text-primary")
    expectBaseUtility(area, "font-size", "var(--fs-base)")
  })

  it("styles the error and fixed-width states differently from the default field", () => {
    // Compare class sets: the order tailwind-merge emits is not a contract.
    const classesOf = (props: React.ComponentProps<typeof Textarea>) => {
      const { unmount } = render(<Textarea aria-label="probe" {...props} />)
      const classes = [...screen.getByRole("textbox", { name: "probe" }).classList].sort()
      unmount()
      return classes
    }
    const byDefault = classesOf({})

    expect(classesOf({ error: false, fullWidth: true })).toEqual(byDefault)
    expect(classesOf({ error: true })).not.toEqual(byDefault)
    expect(classesOf({ fullWidth: false })).not.toEqual(byDefault)
    expect(classesOf({ className: "extra" })).toEqual([...byDefault, "extra"].sort())
    expect(Textarea.displayName).toBe("Textarea")
  })
})

// --------------------------------------------------------------------------- #
// Card — default div vs polymorphic element + variants                         #
// --------------------------------------------------------------------------- #

describe("Card", () => {
  it("renders a div with children by default", () => {
    render(<Card>body</Card>)
    expect(screen.getByText("body")).toBeInTheDocument()
  })

  it("renders polymorphic as=section with padding", () => {
    const { container } = render(
      <Card as="section" padding="lg">
        x
      </Card>
    )
    expect(container.querySelector("section")).toBeInTheDocument()
    expect(screen.getByText("x")).toBeInTheDocument()
  })
})

// --------------------------------------------------------------------------- #
// TextField — label, helper/error (aria-describedby + role=alert), multiline   #
// --------------------------------------------------------------------------- #

describe("TextField", () => {
  it("does not flag a valid multiline field as invalid and blurs safely without a handler", () => {
    render(<TextField multiline label="Bio" value="hello" onChange={() => {}} />)
    const area = screen.getByRole("textbox", { name: "Bio" })

    expect(area).toBeEnabled()
    expect(area).not.toHaveAttribute("aria-invalid", "true")
    expect(collectWindowErrors(() => fireEvent.blur(area))).toEqual([])
  })

  it("keeps the documented defaults and wrapper contract", () => {
    const { container, rerender } = render(
      <TextField value="value" onChange={() => {}} data-testid="default-field" />
    )
    const wrapper = container.firstElementChild
    const input = screen.getByTestId("default-field")

    expect(TextField.displayName).toBe("TextField")
    // Fields fill their column by default, as Input does; a compact control
    // opts out with fullWidth={false}.
    expect(wrapper).toHaveClass("flex", "flex-col", "gap-1.5", "w-full")
    expect([...wrapper!.classList].sort()).toEqual(["flex", "flex-col", "gap-1.5", "w-full"])
    expect(input).toHaveAttribute("type", "text")
    const { container: defaultInputContainer } = render(<Input />)
    expect(input.className).toBe(defaultInputContainer.querySelector("input")?.className)
    expect(input).toBeEnabled()
    expect(input).toHaveClass("w-full", "min-h-12", "text-base")
    expect(input).not.toHaveClass("w-auto")

    rerender(
      <TextField
        value="value"
        onChange={() => {}}
        fullWidth={false}
        className="custom-field"
        inputClassName="custom-control"
        data-testid="default-field"
      />
    )
    expect(container.firstElementChild).toHaveClass("custom-field")
    expect(container.firstElementChild).not.toHaveClass("w-full")
    expect(container.firstElementChild).not.toHaveClass("custom-control")
    expect(screen.getByTestId("default-field")).toHaveClass("w-auto", "custom-control")
    expect(screen.getByTestId("default-field")).not.toHaveClass("custom-field")
  })

  it("marks a required field with a hidden asterisk outside its accessible name", () => {
    const { rerender } = render(
      <TextField label="Title" value="" onChange={() => {}} markRequired />
    )
    const input = screen.getByLabelText("Title")
    expect(input).toBeRequired()
    expect(input).toHaveAttribute("aria-required", "true")
    expect(input).toHaveAccessibleName("Title")
    const mark = screen.getByText("*")
    expect(mark).toHaveAttribute("aria-hidden", "true")
    expect(mark.closest("label")).toBeNull()
    expect(screen.getByText("Title").parentElement).toContainElement(mark)

    rerender(<TextField label="Notes" value="" onChange={() => {}} multiline markRequired />)
    const area = screen.getByRole("textbox", { name: "Notes" })
    expect(area).toBeRequired()
    expect(area).toHaveAttribute("aria-required", "true")

    rerender(<TextField label="Optional" value="" onChange={() => {}} />)
    expect(screen.getByLabelText("Optional")).not.toBeRequired()
    expect(screen.getByLabelText("Optional")).not.toHaveAttribute("aria-required")
    expect(screen.queryByText("*")).not.toBeInTheDocument()
  })

  it("generates a control id when a labelled field does not receive one", () => {
    render(<TextField label="Generated label" value="" onChange={() => {}} />)
    const input = screen.getByLabelText("Generated label")
    expect(input.id).not.toBe("")
  })

  it("renders label + non-error helper wired via aria-describedby", () => {
    const onChange = vi.fn()
    render(<TextField id="f1" label="Name" value="v" onChange={onChange} helperText="hint" />)
    expect(screen.getByText("Name")).toBeInTheDocument()
    const input = screen.getByDisplayValue("v")
    expect(input).toHaveAttribute("aria-describedby")
    fireEvent.change(input, { target: { value: "v2" } })
    expect(onChange).toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument() // non-error
  })

  it("gives the error helper role=alert and the input aria-invalid", () => {
    render(<TextField value="" onChange={() => {}} error helperText="bad" />)
    expect(screen.getByRole("alert")).toHaveTextContent("bad")
    expect(screen.getByRole("textbox")).toHaveAttribute("aria-invalid", "true")
  })

  it("renders a textarea + icons in multiline mode", () => {
    const onChange = vi.fn()
    render(
      <TextField
        value="m"
        onChange={onChange}
        multiline
        rows={3}
        leadingIcon={<i data-testid="lead" />}
        trailingIcon={<i data-testid="tr" />}
      />
    )
    const area = screen.getByRole("textbox")
    expect(area.tagName).toBe("TEXTAREA")
    expect(area).toHaveClass("resize-none", "pl-11", "pr-11")
    fireEvent.change(area, { target: { value: "m2" } })
    expect(onChange).toHaveBeenCalled()
    expect(screen.getByTestId("lead")).toBeInTheDocument()
    expect(screen.getByTestId("tr")).toBeInTheDocument()
    expect(collectWindowErrors(() => fireEvent.blur(area))).toEqual([])
    expect(area).not.toHaveAttribute("aria-describedby")
  })

  it("does not render absent leading or trailing icon containers", () => {
    const { container } = render(<TextField value="plain" onChange={() => {}} multiline />)
    expect(container.querySelector(".left-4")).not.toBeInTheDocument()
    expect(container.querySelector(".right-4")).not.toBeInTheDocument()
  })

  it.each([
    ["no icon", {}, "resize-none"],
    ["only a leading icon", { leadingIcon: <i /> }, "resize-none pl-11"],
    ["only a trailing icon", { trailingIcon: <i /> }, "resize-none pr-11"],
  ])("pads a multiline field with %s only for the icons it has", (_case, icons, expected) => {
    render(
      <>
        <TextField aria-label="field" value="" onChange={() => {}} multiline {...icons} />
        <Textarea aria-label="reference" className={expected} />
      </>
    )

    const field = screen.getByRole("textbox", { name: "field" })
    const reference = screen.getByRole("textbox", { name: "reference" })
    expect(field.className).toBe(reference.className)
    expect(field).toHaveClass("resize-none")
    expect(field.classList.contains("pl-11")).toBe("leadingIcon" in icons)
    expect(field.classList.contains("pr-11")).toBe("trailingIcon" in icons)
  })

  it("wires multiline helper text and an optional blur handler", () => {
    const onBlur = vi.fn()
    render(
      <TextField
        value="notes"
        onChange={() => {}}
        onBlur={onBlur}
        multiline
        helperText="Formatting is supported"
      />
    )

    const area = screen.getByRole("textbox")
    expect(area).toHaveAttribute("aria-describedby")
    fireEvent.blur(area)
    expect(onBlur).toHaveBeenCalledOnce()
  })

  it("applies distinct helper classes for valid and invalid feedback", () => {
    const { rerender } = render(
      <TextField value="value" onChange={() => {}} helperText="Helpful hint" />
    )
    expect(screen.getByText("Helpful hint")).toHaveClass(
      "px-1",
      "text-xs",
      "font-medium",
      "leading-tight",
      "text-text-secondary"
    )

    rerender(<TextField value="value" onChange={() => {}} error helperText="Invalid value" />)
    expect(screen.getByRole("alert")).toHaveClass(
      "px-1",
      "text-xs",
      "font-medium",
      "leading-tight",
      "text-(--error-text)"
    )
  })
})

// --------------------------------------------------------------------------- #
// RadioGroup — selection, onChange, context guard                              #
// --------------------------------------------------------------------------- #

describe("RadioGroup", () => {
  it("exposes a named radiogroup and 44px item targets", () => {
    renderMotion(
      <RadioGroup value="a" aria-label="Delivery method">
        <RadioGroupItem value="a" />
      </RadioGroup>
    )

    expect(screen.getByRole("radiogroup", { name: "Delivery method" })).toBeInTheDocument()
    const radio = screen.getByRole("radio")
    const hitTarget = radio.parentElement
    const indicator = radio.nextElementSibling
    expect(hitTarget).toHaveClass("relative", "inline-flex", "min-h-11", "min-w-11")
    expect(hitTarget).not.toHaveAttribute("aria-hidden")
    expect(indicator).toHaveAttribute("aria-hidden", "true")
    expect(indicator).toHaveClass("h-6", "w-6", "peer-focus-visible:shadow-focus")
  })

  it("marks the selected item and fires onChange(null, value) on click", () => {
    const onChange = vi.fn()
    renderMotion(
      <RadioGroup value="b" onChange={onChange} name="g">
        <RadioGroupItem value="a" />
        <RadioGroupItem value="b" />
      </RadioGroup>
    )
    const radios = screen.getAllByRole("radio")
    expect(radios).toHaveLength(2)
    expect(radios[1]!).toBeChecked()
    fireEvent.click(radios[0]!)
    expect(onChange).toHaveBeenCalledWith(null, "a")
  })

  it("throws when RadioGroupItem is used outside a RadioGroup", () => {
    expect(() => render(<RadioGroupItem value="x" />)).toThrow(/within a RadioGroup/)
  })
})

// --------------------------------------------------------------------------- #
// Select — combobox open/close, mouse + keyboard selection, disabled no-op     #
// --------------------------------------------------------------------------- #

const SELECT_OPTIONS = [
  { value: "a", label: "Apple" },
  { value: "b", label: "Banana" },
  { value: "c", label: "Cherry" },
]

describe("Select", () => {
  it("shows the placeholder, opens on click, and selects on click", () => {
    const onValueChange = vi.fn()
    renderMotion(
      <>
        <span id="fruit-label">fruit</span>
        <Select
          options={SELECT_OPTIONS}
          onValueChange={onValueChange}
          placeholder="Pick"
          aria-labelledby="fruit-label"
        />
      </>
    )
    const trigger = screen.getByRole("combobox", { name: "fruit" })
    expect(trigger).toHaveTextContent("Pick")
    expect(trigger).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute("aria-expanded", "true")

    fireEvent.click(screen.getByRole("option", { name: "Banana" }))
    expect(onValueChange).toHaveBeenCalledWith("b")
    expect(trigger).toHaveAttribute("aria-expanded", "false") // closed after select
  })

  it("renders the selected option's label", () => {
    renderMotion(
      <>
        <span id="f-label">f</span>
        <Select options={SELECT_OPTIONS} value="c" aria-labelledby="f-label" />
      </>
    )
    expect(screen.getByRole("combobox")).toHaveTextContent("Cherry")
  })

  it("keyboard: ArrowDown opens, ArrowDown moves, Enter selects", () => {
    const onValueChange = vi.fn()
    renderMotion(
      <>
        <span id="f-label">f</span>
        <Select options={SELECT_OPTIONS} onValueChange={onValueChange} aria-labelledby="f-label" />
      </>
    )
    const trigger = screen.getByRole("combobox")
    fireEvent.keyDown(trigger, { key: "ArrowDown" }) // open (activeIndex 0)
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    fireEvent.keyDown(trigger, { key: "ArrowDown" }) // → index 1
    fireEvent.keyDown(trigger, { key: "Enter" }) // select active
    expect(onValueChange).toHaveBeenCalledTimes(1)
  })

  it("keyboard: Home/End/ArrowUp/type-ahead navigate, Escape closes", () => {
    renderMotion(
      <>
        <span id="f-label">f</span>
        <Select options={SELECT_OPTIONS} aria-labelledby="f-label" />
      </>
    )
    const trigger = screen.getByRole("combobox")
    fireEvent.keyDown(trigger, { key: "ArrowDown" }) // open
    fireEvent.keyDown(trigger, { key: "End" })
    fireEvent.keyDown(trigger, { key: "ArrowUp" })
    fireEvent.keyDown(trigger, { key: "Home" })
    fireEvent.keyDown(trigger, { key: "c" }) // type-ahead → Cherry
    fireEvent.keyDown(trigger, { key: "Escape" })
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })

  it("is a no-op when disabled", () => {
    renderMotion(
      <>
        <span id="f-label">f</span>
        <Select options={SELECT_OPTIONS} disabled aria-labelledby="f-label" />
      </>
    )
    const trigger = screen.getByRole("combobox")
    expect(trigger).toBeDisabled()
    fireEvent.keyDown(trigger, { key: "ArrowDown" }) // disabled → returns
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })

  it("keeps aria-activedescendant absent on batched ArrowDown and ArrowUp with empty options", () => {
    renderMotion(
      <>
        <span id="empty-label">empty</span>
        <Select options={[]} id="empty-select" aria-labelledby="empty-label" />
      </>
    )
    const trigger = screen.getByRole("combobox", { name: "empty" })
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    expect(trigger).not.toHaveAttribute("aria-activedescendant")

    act(() => {
      fireEvent.keyDown(trigger, { key: "ArrowDown" })
      fireEvent.keyDown(trigger, { key: "ArrowDown" })
    })
    expect(trigger).not.toHaveAttribute("aria-activedescendant")

    fireEvent.keyDown(trigger, { key: "ArrowUp" })
    expect(trigger).not.toHaveAttribute("aria-activedescendant")
  })
})
