import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { WorkflowCanvas } from "../src/Workflows"

describe("menu do catálogo no canvas", () => {
  it.each([true, false])("mostra a etapa automática apenas quando está habilitada (%s)", (enabled) => {
    const markup = renderToStaticMarkup(<WorkflowCanvas
      nodes={[
        { id: "trigger", type: "trigger", kind: "message_received", config: { catalogModelMenu: enabled }, position: { x: 100, y: 100 } },
        { id: "catalog", type: "action", kind: "send_catalog", config: {}, position: { x: 400, y: 100 } },
      ]}
      edges={[]} selectedNodeId="" canEdit zoom={1} resetVersion={0} nodeUsage={new Map()}
      connectionSource={null} onSelect={vi.fn()} onRemove={vi.fn()} onDuplicate={vi.fn()} onMove={vi.fn()}
      onStartConnection={vi.fn()} onConnect={vi.fn()} onAddNode={vi.fn()} onZoom={vi.fn()} onReset={vi.fn()}
    />)
    expect(markup.includes("Enviar menu dos modelos")).toBe(enabled)
    expect(markup.includes("APÓS O CATÁLOGO · AUTOMÁTICO")).toBe(enabled)
  })
})
