// @vitest-environment jsdom
import type { FilterSet } from "@domain/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { FilterBuilder } from "./filter-builder.tsx"

vi.mock("./use-annotator-items.ts", () => ({
  useAnnotatorFilterItems: () => [],
}))

afterEach(cleanup)

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterAll(() => vi.unstubAllGlobals())

function renderBuilder(value: FilterSet, onChange = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  render(
    <QueryClientProvider client={queryClient}>
      <FilterBuilder mode="traces" projectId="project-id" value={value} onChange={onChange} />
    </QueryClientProvider>,
  )

  return onChange
}

describe("FilterBuilder", () => {
  it("shows exact text-filter values as removable chips", () => {
    const firstSessionId = "905c68ca4ece118dc599d7800911214a"
    const secondSessionId = "6a3eeea33a0491b1a7953eca399bce71"
    const onChange = renderBuilder({
      sessionId: [{ op: "in", value: [firstSessionId, secondSessionId] }],
    })

    const firstChip = screen.getByText(firstSessionId).closest("[data-slot='combobox-chip']")
    const removeButton = firstChip?.querySelector("button")
    expect(removeButton).toBeInstanceOf(HTMLButtonElement)
    fireEvent.click(removeButton as HTMLButtonElement)

    expect(onChange).toHaveBeenCalledWith({
      sessionId: [{ op: "in", value: [secondSessionId] }],
    })
  })

  it("keeps substring text filters editable as text", () => {
    renderBuilder({ sessionId: [{ op: "contains", value: "session-prefix" }] })

    expect(screen.getByPlaceholderText<HTMLInputElement>("Filter by session...").value).toBe("session-prefix")
  })

  it("keeps a draft metadata condition when another filter changes", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onChange = vi.fn()
    const filters: FilterSet = { "metadata.environment": [{ op: "eq", value: "production" }] }
    const builder = (value: FilterSet) => (
      <QueryClientProvider client={queryClient}>
        <FilterBuilder mode="traces" projectId="project-id" value={value} onChange={onChange} />
      </QueryClientProvider>
    )
    const { rerender } = render(builder(filters))

    fireEvent.click(screen.getByRole("button", { name: "Add condition" }))
    const draftKey = screen.getAllByPlaceholderText<HTMLInputElement>("Key")[1]
    if (!draftKey) throw new Error("Missing metadata key input")
    fireEvent.change(draftKey, { target: { value: "runId" } })
    expect(onChange).toHaveBeenLastCalledWith(filters)

    const updatedFilters: FilterSet = { ...filters, sessionId: [{ op: "contains", value: "session-prefix" }] }
    rerender(builder(updatedFilters))

    expect(screen.getByDisplayValue("runId")).toBe(draftKey)
    const draftValue = screen.getAllByPlaceholderText<HTMLInputElement>("Value")[1]
    if (!draftValue) throw new Error("Missing metadata value input")
    fireEvent.change(draftValue, { target: { value: "run-42" } })
    const committedFilters: FilterSet = {
      ...updatedFilters,
      "metadata.runId": [{ op: "eq", value: "run-42" }],
    }
    expect(onChange).toHaveBeenLastCalledWith(committedFilters)

    rerender(builder(committedFilters))
    fireEvent.change(draftKey, { target: { value: "" } })
    expect(onChange).toHaveBeenLastCalledWith(updatedFilters)
    rerender(builder(updatedFilters))
    expect(screen.getByDisplayValue("run-42")).toBe(draftValue)

    rerender(builder({ "metadata.team": [{ op: "eq", value: "growth" }] }))
    expect(screen.getByPlaceholderText<HTMLInputElement>("Key").value).toBe("team")
    expect(screen.getByPlaceholderText<HTMLInputElement>("Value").value).toBe("growth")
  })

  it.each(["production", "staging"])("keeps one complete row when a duplicate saves %s", (value) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onChange = vi.fn()
    const filters: FilterSet = { "metadata.environment": [{ op: "eq", value: "production" }] }
    const builder = (filterValue: FilterSet) => (
      <QueryClientProvider client={queryClient}>
        <FilterBuilder mode="traces" projectId="project-id" value={filterValue} onChange={onChange} />
      </QueryClientProvider>
    )
    const { rerender } = render(builder(filters))
    fireEvent.click(screen.getByRole("button", { name: "Add condition" }))
    const teamKey = screen.getAllByPlaceholderText<HTMLInputElement>("Key")[1]
    if (!teamKey) throw new Error("Missing team key input")
    fireEvent.change(teamKey, { target: { value: "team" } })
    fireEvent.click(screen.getByRole("button", { name: "Add condition" }))
    const duplicateValue = screen.getAllByPlaceholderText<HTMLInputElement>("Value")[2]
    const duplicateKey = screen.getAllByPlaceholderText<HTMLInputElement>("Key")[2]
    if (!duplicateValue || !duplicateKey) throw new Error("Missing duplicate metadata row")
    fireEvent.change(duplicateValue, { target: { value } })
    fireEvent.change(duplicateKey, { target: { value: "environment" } })

    const committed: FilterSet = { "metadata.environment": [{ op: "eq", value }] }
    expect(onChange).toHaveBeenLastCalledWith(committed)
    rerender(builder(committed))
    expect(screen.getAllByPlaceholderText<HTMLInputElement>("Key").map((input) => input.value)).toEqual([
      "environment",
      "team",
    ])
    expect(screen.getAllByPlaceholderText<HTMLInputElement>("Value").map((input) => input.value)).toEqual([value, ""])
  })
})
