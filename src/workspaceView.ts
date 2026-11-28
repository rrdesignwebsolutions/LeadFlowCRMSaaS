export const workspaceViews = [
  "overview", "inbox", "webchat", "email", "onboarding", "leads",
  "catalog", "quick-replies", "campaigns", "reports", "agent",
  "workflows", "team", "plans", "settings", "support",
] as const

export type View = (typeof workspaceViews)[number]

const storageKey = (organizationId: string) => `avflow-workspace-view:${organizationId}`

export function readWorkspaceView(organizationId: string): View {
  try {
    const value = window.sessionStorage.getItem(storageKey(organizationId))
    return workspaceViews.find((view) => view === value) ?? "overview"
  } catch (error) {
    console.warn("workspace_view_storage_read_failed", error)
    return "overview"
  }
}

export function saveWorkspaceView(organizationId: string, view: View) {
  try {
    window.sessionStorage.setItem(storageKey(organizationId), view)
  } catch (error) {
    console.warn("workspace_view_storage_write_failed", error)
  }
}
