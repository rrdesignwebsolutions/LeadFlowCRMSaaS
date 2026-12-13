import app, { type Env } from "./index"
import { processPendingAsaasEvents } from "./asaas-reconcile"

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx)
  },
  async scheduled(_controller: ScheduledController, env: Env) {
    await processPendingAsaasEvents(env)
  },
} satisfies ExportedHandler<Env>
