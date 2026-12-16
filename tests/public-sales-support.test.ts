import { DatabaseSync } from "node:sqlite"

import { readdirSync, readFileSync } from "node:fs"

import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { Env, Session } from "../worker/index"

import worker, { sha256 } from "../worker/index"

import {
  sendBillingReminders,
  subscriptionFor,
} from "../worker/billing"

import { cleanupInactiveAccounts } from "../worker/cleanup"
import {
  claimPublicAsaasCheckout,
  createPublicAsaasCheckout,
  publicAsaasCheckoutStatus,
  registerPublicAsaasCheckout,
} from "../worker/asaas-public"
import { supportRoutes } from "../worker/support"

function setup() {
  const db = new DatabaseSync(":memory:")

  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))

  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Empresa','empresa'),('other','Outra','outra');
    INSERT INTO users(id,email,name,password_hash,password_salt)
      VALUES('user','user@example.test','Usuário','hash','salt');
    INSERT INTO organization_members(organization_id,user_id,role)
      VALUES('org','user','admin');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
      VALUES('subscription','org','trialing','starter',datetime('now','+7 days'));
  `)

  const dbApi = {
    prepare(sql: string) {
      let args: unknown[] = []

      return {
        bind(...values: unknown[]) {
          args = values

          return this
        },

        async first() {
          return db.prepare(sql).get(...args as never[]) ?? null
        },

        async all() {
          return { results: db.prepare(sql).all(...args as never[]) }
        },

        async run() {
          const result = db.prepare(sql).run(...args as never[])

          return { meta: { changes: Number(result.changes) } }
        },
      }
    },

    async batch(
      statements: Array<{ run(): Promise<{ meta: { changes: number } }> }>,
    ) {
      db.exec("BEGIN")

      try {
        const results = []

        for (const statement of statements) results.push(await statement.run())

        db.exec("COMMIT")

        return results
      } catch (error) {
        db.exec("ROLLBACK")

        throw error
      }
    },
  }

  const env = {
    DB: dbApi,

    APP_ORIGIN: "https://avflowcrm.com.br",

    SUPPORT_EMAIL: "support@example.test",

    RESEND_API_KEY: "test-resend-key",

    EMAIL_FROM: "AV Flow <noreply@example.test>",
  } as unknown as Env

  const request = (path: string, method: string, body?: unknown) =>
    new Request(`https://avflowcrm.com.br${path}`, {
      method,

      ...(body !== undefined
        ? {
            body: JSON.stringify(body),

            headers: { "content-type": "application/json" },
          }
        : {}),
    })

  return { db, env, request }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("manutenção de contas Asaas em homologação", () => {
  it("preserva empresas com contratação Asaas ao limpar contas inativas ou não verificadas", async () => {
    const { db, env } = setup()
    db.exec(`
      UPDATE organizations SET created_at=datetime('now','-30 days');
      UPDATE users SET created_at=datetime('now','-30 days');
      INSERT INTO asaas_checkout_attempts(id,organization_id,plan,cycle,amount_cents,first_due_date,status)
        VALUES('attempt','org','pro','monthly',21900,'2030-01-01','uncertain');
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('other','asaas-sub','checkout','pro','monthly',21900);
      INSERT INTO organizations(id,name,slug,created_at)
        VALUES('empty','Vazia','vazia',datetime('now','-30 days'));
      INSERT INTO users(id,email,name,password_hash,password_salt,email_verified_at)
        VALUES('empty-user','empty@example.test','Usuário','hash','salt',CURRENT_TIMESTAMP);
      INSERT INTO organization_members(organization_id,user_id,role)
        VALUES('empty','empty-user','admin');
    `)
    const sandboxEnv = {
      ...env,
      ASAAS_ENVIRONMENT: "sandbox",
      ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
    }
    expect(await cleanupInactiveAccounts(sandboxEnv)).toEqual({ organizations: 1 })
    expect(db.prepare("SELECT id FROM organizations ORDER BY id").all()).toEqual([{ id: "org" }, { id: "other" }])
    expect(db.prepare("SELECT id FROM users WHERE id='user'").get()).toEqual({ id: "user" })
    db.close()
  })

  it("não envia lembrete de assinatura expirada para conta Asaas, mas mantém os demais lembretes", async () => {
    const { db, env } = setup()
    db.exec(`
      UPDATE users SET email_verified_at=CURRENT_TIMESTAMP;
      UPDATE subscriptions SET period_ends_at=datetime('now','-4 days');
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub','checkout','pro','monthly',21900);
      INSERT INTO asaas_billing_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
        VALUES('payment','asaas-sub','2026-01-01',21900,1,datetime('now','+20 days'),'sync');
      INSERT INTO users(id,email,name,password_hash,password_salt,email_verified_at)
        VALUES('other-user','other@example.test','Outra','hash','salt',CURRENT_TIMESTAMP);
      INSERT INTO organization_members(organization_id,user_id,role)
        VALUES('other','other-user','admin');
      INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
        VALUES('other-sub','other','trialing','pro',datetime('now','-4 days'));
    `)
    const send = vi.fn(async () => new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", send)
    const enabled = { ...env, ASAAS_ENVIRONMENT: "sandbox", ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }
    expect(await sendBillingReminders(enabled)).toEqual({ sent: 1 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(db.prepare("SELECT reminder_stage FROM subscriptions WHERE organization_id='org'").get())
      .toEqual({ reminder_stage: 0 })
    expect(db.prepare("SELECT reminder_stage FROM subscriptions WHERE organization_id='other'").get())
      .toEqual({ reminder_stage: 3 })
    db.close()
  })
})

describe("reserva de checkout público Asaas", () => {
  const token = "asaas_08b8c881-4e99-4dad-8d1d-95074624bbdf"
  const sandboxEnv = (env: Env) => ({
    ...env,
    ASAAS_ENVIRONMENT: "sandbox",
    ASAAS_API_KEY: "test-key",
    ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
    ASAAS_PUBLIC_CHECKOUT_ENABLED: "true",
  })

  it("reserva antes da chamada e reutiliza somente o mesmo pedido ainda válido", async () => {
    const { db, env } = setup()
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn((_url: string, _options: RequestInit) =>
      new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal("fetch", fetchMock)
    const enabled = sandboxEnv(env)
    const first = createPublicAsaasCheckout(enabled, token, "pro", "monthly")
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await expect(createPublicAsaasCheckout(enabled, token, "pro", "monthly")).rejects.toThrow("andamento")
    resolveFetch(Response.json({ id: "checkout-1", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1" }))
    expect(await first).toEqual({
      checkoutUrl: "https://sandbox.asaas.com/checkoutSession/show/checkout-1",
      reference: db.prepare("SELECT reference FROM asaas_public_checkouts").get().reference,
    })
    expect(await createPublicAsaasCheckout(enabled, token, "pro", "monthly")).toEqual(await first)
    await expect(createPublicAsaasCheckout(enabled, token, "scale", "monthly")).rejects.toThrow("outro plano")
    expect(fetchMock).toHaveBeenCalledOnce()

    const row = db.prepare("SELECT token_hash,reference,status,amount_cents FROM asaas_public_checkouts").get()
    expect(row).toMatchObject({ token_hash: await sha256(token), status: "ready", amount_cents: 21900 })
    expect(JSON.stringify(row)).not.toContain(token)
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(String(options.body)).not.toContain(token)
    db.exec("UPDATE asaas_public_checkouts SET created_at=datetime('now','-61 minutes')")
    await expect(createPublicAsaasCheckout(enabled, token, "pro", "monthly")).rejects.toThrow("revisão")
    expect(fetchMock).toHaveBeenCalledOnce()
    db.close()
  })

  it("bloqueia resultado incerto e permite produção somente com flags habilitadas", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn().mockRejectedValue(new Error("network"))
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(console, "error").mockImplementation(() => {})
    const enabled = sandboxEnv(env)
    await expect(createPublicAsaasCheckout(enabled, token, "pro", "annual")).rejects.toThrow("verificado")
    expect(db.prepare("SELECT status,amount_cents FROM asaas_public_checkouts").get())
      .toEqual({ status: "uncertain", amount_cents: 219000 })
    await expect(createPublicAsaasCheckout(enabled, token, "pro", "annual")).rejects.toThrow("revisão")
    fetchMock.mockResolvedValueOnce(Response.json({
      id: "production-checkout",
      link: "https://asaas.com/checkoutSession/show/production-checkout",
    }))
    const production = await createPublicAsaasCheckout(
      { ...enabled, ASAAS_ENVIRONMENT: "production" },
      "asaas_1f52ba39-6a9c-4ab9-a593-6d3a56a86a38",
      "pro",
      "monthly",
    )
    expect(production.checkoutUrl).toContain("https://asaas.com/")
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://api.asaas.com/v3/checkouts")
    await expect(createPublicAsaasCheckout(
      { ...enabled, ASAAS_PUBLIC_CHECKOUT_ENABLED: "false" },
      "asaas_4a41cb63-958f-4f4e-a732-69064690c69e",
      "pro",
      "monthly",
    )).rejects.toThrow("disponível")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    db.close()
  })

  it("preserva a conciliação quando ela conclui antes da resposta de criação", async () => {
    const { db, env } = setup()
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal("fetch", fetchMock)
    const creating = createPublicAsaasCheckout(sandboxEnv(env), token, "pro", "monthly")
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    db.exec("UPDATE asaas_public_checkouts SET status='completed',checkout_id='checkout-1'")
    resolveFetch(Response.json({ id: "checkout-1", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1" }))
    expect(await creating).toMatchObject({ checkoutUrl: "https://sandbox.asaas.com/checkoutSession/show/checkout-1" })
    expect(db.prepare("SELECT status FROM asaas_public_checkouts").get()).toEqual({ status: "completed" })
    db.close()
  })

  it("não tenta novamente após rejeição definitiva e recusa identificadores inválidos", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 400 }))
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(console, "error").mockImplementation(() => {})
    const enabled = sandboxEnv(env)
    await expect(createPublicAsaasCheckout(enabled, "invalid", "pro", "monthly")).rejects.toThrow("inválido")
    await expect(createPublicAsaasCheckout(enabled, token, "pro", "monthly")).rejects.toThrow("criar")
    expect(db.prepare("SELECT status FROM asaas_public_checkouts").get()).toEqual({ status: "failed" })
    await expect(createPublicAsaasCheckout(enabled, token, "pro", "monthly")).rejects.toThrow("revisão")
    expect(fetchMock).toHaveBeenCalledOnce()
    db.close()
  })

  it("vincula pagamento confirmado uma única vez e preserva a proteção contra estorno", async () => {
    const { db, env } = setup()
    const enabled = sandboxEnv(env)
    db.prepare(
      `INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status,checkout_id)
       VALUES(?,'ref','pro','monthly',21900,date('now'),'completed','checkout')`,
    ).run(await sha256(token))
    db.exec(`
      INSERT INTO asaas_public_subscriptions(reference,subscription_id,checkout_id) VALUES('ref','asaas-sub','checkout');
      INSERT INTO asaas_public_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
        VALUES('payment','asaas-sub',date('now'),21900,1,datetime('now','+1 month'),'sync');
      INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
        VALUES('other-sub','other','expired','starter',datetime('now','-1 day'));
    `)
    expect(await claimPublicAsaasCheckout(enabled, token, "org")).toBe(false)
    db.exec(`
      UPDATE subscriptions SET period_ends_at=datetime('now','-1 second') WHERE organization_id='org';
      INSERT INTO asaas_events(id,event,subscription_id,payment_id)
        VALUES('refund','PAYMENT_REFUND_IN_PROGRESS','asaas-sub','payment');
    `)
    expect(await claimPublicAsaasCheckout(enabled, token, "org")).toBe(false)
    db.exec(`
      UPDATE asaas_events SET status='processed' WHERE id='refund';
      INSERT INTO asaas_reconcile_locks(subscription_id,owner,locked_until)
        VALUES('asaas-sub','worker',datetime('now','+1 minute'));
    `)
    expect(await claimPublicAsaasCheckout(enabled, token, "org")).toBe(false)
    db.exec("DELETE FROM asaas_reconcile_locks")
    const [claimed, duplicate] = await Promise.all([
      claimPublicAsaasCheckout(enabled, token, "org"),
      claimPublicAsaasCheckout(enabled, token, "other"),
    ])
    expect([claimed, duplicate]).toEqual([true, false])
    expect(await claimPublicAsaasCheckout(enabled, token, "org")).toBe(true)
    expect(db.prepare("SELECT organization_id,subscription_id FROM asaas_billing_subscriptions").all())
      .toEqual([{ organization_id: "org", subscription_id: "asaas-sub" }])
    expect(db.prepare("SELECT paid FROM asaas_billing_payments").get()).toEqual({ paid: 1 })
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_public_payments").get()).toEqual({ count: 0 })
    expect(await subscriptionFor(enabled, "org")).toMatchObject({ status: "active", plan: "pro" })
    db.exec("INSERT INTO asaas_events(id,event,subscription_id,payment_id) VALUES('later-refund','PAYMENT_REFUNDED','asaas-sub','payment')")
    expect((await subscriptionFor(enabled, "org")).status).toBe("expired")
    db.close()
  })

  it("desfaz o vínculo inteiro se houver conflito de pagamento entre contas", async () => {
    const { db, env } = setup()
    db.prepare(
      `INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status,checkout_id)
       VALUES(?,'ref','pro','monthly',21900,date('now'),'completed','checkout')`,
    ).run(await sha256(token))
    db.exec(`
      UPDATE subscriptions SET period_ends_at=datetime('now','-1 second') WHERE organization_id='org';
      INSERT INTO asaas_public_subscriptions(reference,subscription_id,checkout_id) VALUES('ref','public-sub','checkout');
      INSERT INTO asaas_public_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
        VALUES('same-payment','public-sub',date('now'),21900,1,datetime('now','+1 month'),'sync');
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('other','other-sub','other-checkout','pro','monthly',21900);
      INSERT INTO asaas_billing_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
        VALUES('same-payment','other-sub',date('now'),21900,1,datetime('now','+1 month'),'other-sync');
    `)
    await expect(claimPublicAsaasCheckout(sandboxEnv(env), token, "org")).resolves.toBe(false)
    expect(db.prepare("SELECT claimed_organization_id FROM asaas_public_checkouts").get())
      .toEqual({ claimed_organization_id: null })
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_checkout_attempts WHERE organization_id='org'").get())
      .toEqual({ count: 0 })
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_public_payments").get()).toEqual({ count: 1 })
    db.close()
  })

  it("cria a conta somente após pagamento verificado, ativa o plano e torna o claim idempotente", async () => {
    const { db, env, request } = setup()
    const token = "asaas_1f52ba39-6a9c-4ab9-a593-6d3a56a86a38"
    const hash = await sha256(token)
    db.prepare(
      `INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status,checkout_id)
       VALUES(?,'public-ref','pro','monthly',21900,date('now'),'completed','public-checkout')`,
    ).run(hash)
    db.exec(`
      INSERT INTO asaas_public_subscriptions(reference,subscription_id,checkout_id)
        VALUES('public-ref','public-sub','public-checkout');
      INSERT INTO asaas_public_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
        VALUES('public-payment','public-sub',date('now'),21900,1,datetime('now','+1 month'),'sync');
    `)
    expect(await publicAsaasCheckoutStatus(sandboxEnv(env), token)).toEqual({ status: "paid", plan: "pro" })
    const response = await worker.fetch(request("/api/auth/register", "POST", {
      company: "Empresa Sandbox",
      name: "Teste Integração",
      email: "asaas-signup@example.test",
      password: "senha-ficticia-com-12",
      asaas_order_token: token,
    }), {
      ...sandboxEnv(env),
      RESEND_API_KEY: undefined,
      EMAIL_FROM: undefined,
    }, {} as ExecutionContext)
    expect(response.status).toBe(201)
    expect(response.headers.get("set-cookie")).toContain("__Host-av_flow_crm_session=")
    const created = db.prepare(`
      SELECT o.id organizationId,s.plan,s.status,m.role,u.email
      FROM organizations o JOIN subscriptions s ON s.organization_id=o.id
      JOIN organization_members m ON m.organization_id=o.id
      JOIN users u ON u.id=m.user_id WHERE u.email='asaas-signup@example.test'
    `).get() as { organizationId: string; plan: string; status: string; role: string; email: string }
    expect(created).toMatchObject({ plan: "pro", status: "expired", role: "admin", email: "asaas-signup@example.test" })
    expect(await subscriptionFor(sandboxEnv(env), created.organizationId))
      .toMatchObject({ status: "active", plan: "pro", features: { catalog: true, whatsapp: true, channels: false } })
    expect(await publicAsaasCheckoutStatus(sandboxEnv(env), token)).toEqual({ status: "claimed", plan: "pro" })
    expect(db.prepare("SELECT organization_id,subscription_id FROM asaas_billing_subscriptions").get())
      .toMatchObject({ organization_id: created.organizationId, subscription_id: "public-sub" })
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_public_payments").get()).toEqual({ count: 0 })
    const repeated = await worker.fetch(request("/api/auth/register", "POST", {
      company: "Outra empresa",
      name: "Teste duplicado",
      email: "asaas-duplicate@example.test",
      password: "senha-ficticia-com-12",
      asaas_order_token: token,
    }), {
      ...sandboxEnv(env),
      RESEND_API_KEY: undefined,
      EMAIL_FROM: undefined,
    }, {} as ExecutionContext)
    expect(repeated.status).toBe(402)
    expect(db.prepare("SELECT COUNT(*) count FROM users WHERE email='asaas-duplicate@example.test'").get())
      .toEqual({ count: 0 })
    db.close()
  })

  it("reverte integralmente o claim se o e-mail de cadastro já existir", async () => {
    const { db, env } = setup()
    const token = "asaas_8512dc35-9549-4c73-ad80-39de141ef5f6"
    const hash = await sha256(token)
    db.prepare(
      `INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status,checkout_id)
       VALUES(?,'ref-duplicate','essencial','monthly',11900,date('now'),'completed','checkout-duplicate')`,
    ).run(hash)
    db.exec(`
      INSERT INTO asaas_public_subscriptions(reference,subscription_id,checkout_id)
        VALUES('ref-duplicate','sub-duplicate','checkout-duplicate');
      INSERT INTO asaas_public_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
        VALUES('pay-duplicate','sub-duplicate',date('now'),11900,1,datetime('now','+1 month'),'sync');
    `)
    await expect(registerPublicAsaasCheckout(sandboxEnv(env), {
      token,
      organizationId: "new-org",
      userId: "new-user",
      company: "Empresa",
      slug: "empresa-new",
      name: "Outro usuário",
      email: "user@example.test",
      passwordHash: "hash",
      passwordSalt: "salt",
    })).rejects.toThrow()
    expect(db.prepare("SELECT claimed_organization_id FROM asaas_public_checkouts WHERE token_hash=?")
      .get(hash)).toEqual({ claimed_organization_id: null })
    expect(db.prepare("SELECT COUNT(*) count FROM organizations WHERE id='new-org'").get())
      .toEqual({ count: 0 })
    db.close()
  })
})

describe("cadastro após pagamento", () => {
  it("cria teste gratuito com acesso completo por sete dias", async () => {
    const { db, env, request } = setup()
    delete env.RESEND_API_KEY
    delete env.EMAIL_FROM
    const response = await worker.fetch(request("/api/auth/register", "POST", {
      company: "Empresa teste", name: "Pessoa teste", email: "trial@example.test", password: "senha-com-mais-de-12",
    }), env, { waitUntil() {} } as ExecutionContext)
    expect(response.status).toBe(201)
    const row = db.prepare(`SELECT s.organization_id id, s.status, s.plan,
      julianday(s.period_ends_at)-julianday('now') days
      FROM subscriptions s JOIN organization_members m ON m.organization_id=s.organization_id
      JOIN users u ON u.id=m.user_id WHERE u.email='trial@example.test'`).get() as { id: string; status: string; plan: string; days: number }
    expect(row).toMatchObject({ status: "trialing", plan: "starter" })
    expect(row.days).toBeGreaterThan(6.99)
    expect((await subscriptionFor(env, row.id)).features).toEqual({ catalog: true, channels: true, whatsapp: true, leadClassification: true })
    db.close()
  })

})

describe("checkout Asaas por conta em homologação", () => {
  it("only lets an administrator create and reuse the selected Sandbox checkout", async () => {
    const { db, env } = setup()
    const token = "test-session"
    db.prepare("INSERT INTO sessions(id,user_id,organization_id,token_hash,expires_at) VALUES('session','user','org',?,datetime('now','+1 day'))").run(await sha256(token))
    const sandboxEnv = { ...env, ASAAS_ENVIRONMENT: "sandbox", ASAAS_API_KEY: "test-key", ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }
    const call = (path: string, method: string, body?: unknown, authenticated = true) => worker.fetch(
      new Request(`https://avflowcrm.com.br${path}`, {
        method,
        headers: {
          ...(authenticated ? { cookie: `__Host-av_flow_crm_session=${token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), sandboxEnv, { waitUntil() {} } as ExecutionContext,
    )
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "checkout-1", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1",
    })))
    vi.stubGlobal("fetch", fetchMock)
    expect(await (await call("/api/billing/plans", "GET")).json()).toMatchObject({
      provider: "asaas-sandbox", available: ["essencial", "pro", "scale"], dynamic: true,
    })
    expect((await call("/api/billing/checkout", "POST", { planId: "pro", cycle: "monthly" }, false)).status).toBe(401)
    db.exec("UPDATE organization_members SET role='agent' WHERE user_id='user'")
    expect((await call("/api/billing/checkout", "POST", { planId: "pro", cycle: "monthly" })).status).toBe(403)
    db.exec("UPDATE organization_members SET role='admin' WHERE user_id='user'")
    expect((await call("/api/billing/checkout", "POST", { planId: "pro", cycle: "other" })).status).toBe(400)
    const original = db.prepare("SELECT period_ends_at,status FROM subscriptions").get()
    const response = await call("/api/billing/checkout", "POST", { planId: "pro", cycle: "annual" })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ checkoutUrl: "https://sandbox.asaas.com/checkoutSession/show/checkout-1" })
    expect((await call("/api/billing/checkout", "POST", { planId: "pro", cycle: "annual" })).status).toBe(200)
    expect((await call("/api/billing/checkout", "POST", { planId: "scale", cycle: "monthly" })).status).toBe(409)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api-sandbox.asaas.com/v3/checkouts")
    expect(db.prepare("SELECT period_ends_at,status FROM subscriptions").get()).toEqual(original)
    db.close()
  })

  it("fails closed when the Sandbox flag is enabled with invalid configuration", async () => {
    const { db, env } = setup()
    const token = "test-session"
    db.prepare("INSERT INTO sessions(id,user_id,organization_id,token_hash,expires_at) VALUES('session','user','org',?,datetime('now','+1 day'))").run(await sha256(token))
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const badEnv = { ...env, ASAAS_ENVIRONMENT: "production", ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }
    const call = (path: string, method: string) => worker.fetch(new Request(`https://avflowcrm.com.br${path}`, {
      method,
      headers: { cookie: `__Host-av_flow_crm_session=${token}`, "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ planId: "pro", cycle: "monthly" }) } : {}),
    }), badEnv, { waitUntil() {} } as ExecutionContext)
    expect(await (await call("/api/billing/plans", "GET")).json()).toMatchObject({ available: [], dynamic: false })
    expect((await call("/api/billing/checkout", "POST")).status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })
})

describe("acesso por plano", () => {
  it("aplica exceção no teste, planos pagos e expiração sem alterar o prazo", async () => {
    const { db, env } = setup()
    const original = db.prepare("SELECT period_ends_at FROM subscriptions WHERE organization_id='org'").get()
    expect((await subscriptionFor(env, "org")).features).toEqual({ catalog: true, channels: true, whatsapp: true, leadClassification: true })
    db.exec("UPDATE subscriptions SET plan='pro',trial_plan_restricted=1 WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ status: "trialing", features: { catalog: true, channels: false, whatsapp: true, leadClassification: true }, seatLimit: 3 })
    expect(db.prepare("SELECT period_ends_at FROM subscriptions WHERE organization_id='org'").get()).toEqual(original)
    db.exec("UPDATE subscriptions SET status='active' WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ features: { channels: false, leadClassification: true } })
    db.exec("UPDATE subscriptions SET status='active',plan='essencial' WHERE organization_id='org'")
    expect((await subscriptionFor(env, "org")).features).toEqual({ catalog: false, channels: false, whatsapp: false, leadClassification: false })
    db.exec("UPDATE subscriptions SET plan='scale' WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ features: { catalog: true, channels: true, whatsapp: true, leadClassification: true }, seatLimit: 5 })
    db.exec("UPDATE subscriptions SET period_ends_at=datetime('now','-1 day') WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ status: "expired", features: { catalog: false, channels: false, whatsapp: false, leadClassification: false } })
    db.close()
  })

  it("bloqueia rotas não contratadas e exige ajuste de equipe acima do limite", async () => {
    const { db, env } = setup()
    const token = "test-session"
    db.prepare("INSERT INTO sessions(id,user_id,organization_id,token_hash,expires_at) VALUES('session','user','org',?,datetime('now','+1 day'))").run(await sha256(token))
    const call = (path: string) => worker.fetch(new Request(`https://avflowcrm.com.br${path}`, {
      headers: { cookie: `__Host-av_flow_crm_session=${token}` },
    }), env, { waitUntil() {} } as ExecutionContext)
    db.exec("UPDATE subscriptions SET status='active',plan='essencial' WHERE organization_id='org'")
    expect((await call("/api/catalog/products")).status).toBe(403)
    expect((await call("/api/messages/any/media")).status).toBe(403)
    db.exec("UPDATE subscriptions SET plan='pro' WHERE organization_id='org'")
    expect((await call("/api/catalog/products")).status).toBe(200)
    expect((await call("/api/conversations")).status).toBe(200)
    expect((await call("/api/integrations/whatsapp")).status).toBe(200)
    expect((await call("/api/ai/settings")).status).toBe(200)
    expect((await call("/api/ai/knowledge")).status).toBe(403)
    expect((await call("/api/workflows")).status).toBe(403)
    expect((await call("/api/gmail")).status).toBe(403)
    expect((await call("/api/widget")).status).toBe(403)
    db.exec(`INSERT INTO users(id,email,name,password_hash,password_salt) VALUES
      ('u2','u2@example.test','Dois','h','s'),('u3','u3@example.test','Três','h','s'),('u4','u4@example.test','Quatro','h','s');
      INSERT INTO organization_members(organization_id,user_id,role) VALUES
      ('org','u2','agent'),('org','u3','agent'),('org','u4','agent');`)
    expect((await call("/api/dashboard")).status).toBe(403)
    expect((await call("/api/team")).status).toBe(200)
    db.exec("UPDATE organization_members SET status='disabled' WHERE user_id='u4'")
    expect((await call("/api/dashboard")).status).toBe(200)
    db.close()
  })

  it("allows Pro to enable silent lead classification without enabling AI replies", async () => {
    const { db, env } = setup()
    const token = "test-session"
    db.prepare("INSERT INTO sessions(id,user_id,organization_id,token_hash,expires_at) VALUES('session','user','org',?,datetime('now','+1 day'))")
      .run(await sha256(token))
    db.exec("UPDATE subscriptions SET status='active',plan='pro' WHERE organization_id='org'")
    env.OPENAI_API_KEY = "test-key"
    const response = await worker.fetch(new Request("https://avflowcrm.com.br/api/ai/settings", {
      method: "PUT",
      headers: { cookie: `__Host-av_flow_crm_session=${token}`, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, leadClassificationEnabled: true }),
    }), env, { waitUntil() {} } as ExecutionContext)
    expect(response.status).toBe(200)
    expect(db.prepare("SELECT enabled,lead_classification_enabled FROM ai_settings WHERE organization_id='org'").get())
      .toEqual({ enabled: 0, lead_classification_enabled: 1 })
    db.close()
  })
})

describe("solicitações de suporte", () => {
  it("envia e-mail ao destino configurado, limita reenvio e não permite vínculo sem associação ativa", async () => {
    const { db, env, request } = setup()

    const fetchMock = vi.fn(async () => Response.json({ id: "email-id" }))

    vi.stubGlobal("fetch", fetchMock)

    const auth: Session = {
      userId: "user",
      organizationId: "org",
      role: "admin",
    }

    const first = await supportRoutes(
      request("/api/support", "POST", {
        email: "retorno@example.test",

        message: "Preciso de ajuda com minha conta.",
      }),

      env,

      auth,
    )

    expect(first?.status).toBe(201)

    const sentEmail = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))

    expect(sentEmail.to).toEqual(["support@example.test"])

    expect(sentEmail.reply_to).toBe("retorno@example.test")

    expect(
      db.prepare("SELECT status FROM support_messages").get(),
    ).toMatchObject({
      status: "sent",
    })

    const repeated = await supportRoutes(
      request("/api/support", "POST", {
        email: "retorno@example.test",

        message: "Outra mensagem de suporte.",
      }),

      env,

      auth,
    )

    expect(repeated?.status).toBe(429)

    const unassociated = await supportRoutes(
      request("/api/support", "POST", {
        email: "retorno@example.test",

        message: "Tentativa em outra empresa.",
      }),

      env,

      { ...auth, organizationId: "other" },
    )

    expect(unassociated?.status).toBe(404)

    expect(fetchMock).toHaveBeenCalledTimes(1)

    db.close()
  })
})
