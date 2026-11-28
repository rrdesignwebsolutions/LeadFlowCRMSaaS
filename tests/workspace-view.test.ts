import { afterEach, describe, expect, it, vi } from "vitest"
import { readWorkspaceView, saveWorkspaceView, workspaceViews } from "../src/workspaceView"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("workspace view persistence", () => {
  it("restores every section separately for each organization", () => {
    const values = new Map<string, string>()
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    })
    for (const view of workspaceViews) {
      saveWorkspaceView("org-a", view)
      expect(readWorkspaceView("org-a")).toBe(view)
      expect(readWorkspaceView("org-b")).toBe("overview")
    }
    values.set("avflow-workspace-view:org-a", "invalid")
    expect(readWorkspaceView("org-a")).toBe("overview")
  })

  it("logs storage failures and keeps navigation usable", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: () => { throw new Error("storage unavailable") },
        setItem: () => { throw new Error("storage unavailable") },
      },
    })
    expect(readWorkspaceView("org")).toBe("overview")
    expect(() => saveWorkspaceView("org", "inbox")).not.toThrow()
    expect(warning).toHaveBeenCalledTimes(2)
  })
})
