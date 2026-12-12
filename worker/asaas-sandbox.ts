import app, { type Env } from "./index"
import { processPendingAsaasEvents } from "./asaas-reconcile"

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname
    if (path !== "/api/health" && path !== "/api/billing/webhook/asaas")
      return new Response("Not found", { status: 404 })
    const response = await app.fetch(request, env, ctx)
    if (path === "/api/billing/webhook/asaas" && request.method === "POST" && response.ok)
      ctx.waitUntil(processPendingAsaasEvents(env))
    return response
  },
  async scheduled(_controller: ScheduledController, env: Env) {
    await processPendingAsaasEvents(env)
  },
} satisfies ExportedHandler<Env>
