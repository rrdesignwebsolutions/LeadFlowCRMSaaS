import { DatabaseSync } from "node:sqlite"

import { readdirSync, readFileSync } from "node:fs"

import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { Env, Session } from "../worker/index"

import worker, { sha256 } from "../worker/index"

import {
  claimPublicCheckout,
  confirmPublicCheckout,
  createPublicCheckout,
  publicCheckoutStatus,
  sendBillingReminders,
  subscriptionFor,
} from "../worker/billing"

import { cleanupInactiveAccounts } from "../worker/cleanup"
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

    INFINITEPAY_API_KEY: "test-key",

    INFINITEPAY_HANDLE: "test-handle",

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
})

describe("manutenção de contas Asaas em homologação", () => {
  it("preserva empresas com contratação Asaas ao limpar contas inativas ou não verificadas", async () => {
    const { db, env } = setup()
    db.exec(`
      UPDATE organizations SET created_at=datetime('now','-30 days');
      UPDATE users SET created_at=datetime('now','-30 days');
      INSERT INTO asaas_checkout_attempts(id,organization_id,plan,cycle,amount_cents,first_due_date,status)
        VALUES('attempt','org','pro','monthly',21900,'2030-01-01','uncertain');
      INSERT INTO asaas_subscriptions(organization_id,subscription_id,checkout_id,plan,cycle)
        VALUES('other','asaas-sub','checkout','pro','monthly');
      INSERT INTO organizations(id,name,slug,created_at)
        VALUES('empty','Vazia','vazia',datetime('now','-30 days'));
      INSERT INTO users(id,email,name,password_hash,password_salt,email_verified_at)
        VALUES('empty-user','empty@example.test','Usuário','hash','salt',CURRENT_TIMESTAMP);
      INSERT INTO organization_members(organization_id,user_id,role)
        VALUES('empty','empty-user','admin');
    `)
    const sandboxEnv = { ...env, ASAAS_ENVIRONMENT: "sandbox" }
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
      INSERT INTO asaas_subscriptions(organization_id,subscription_id,checkout_id,plan,cycle)
        VALUES('org','asaas-sub','checkout','pro','monthly');
      INSERT INTO asaas_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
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

describe("checkout público", () => {
  it("cobra o valor atualizado do Scale no checkout mensal", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ url: "https://checkout.infinitepay.io/link/test" }))
    vi.stubGlobal("fetch", fetchMock)
    await createPublicCheckout(env, "scale")
    expect(db.prepare("SELECT amount_cents FROM public_checkout_orders").get()).toEqual({ amount_cents: 35900 })
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).items[0].price).toBe(35900)
    db.close()
  })

  it("cria um pedido pendente e usa o link de checkout retornado pela InfinitePay", async () => {
    const { db, env } = setup()

    vi.stubGlobal(
      "fetch",

      vi.fn(async () =>
        Response.json({ url: "https://checkout.infinitepay.io/link/test" }),
      ),
    )

    const checkout = await createPublicCheckout(env, "essencial", "monthly")

    expect(checkout?.checkoutUrl).toBe(
      "https://checkout.infinitepay.io/link/test",
    )

    expect(await publicCheckoutStatus(env, checkout!.orderNsu)).toEqual({
      status: "pending",

      plan: "essencial",
    })

    expect(
      db
        .prepare("SELECT amount_cents,period_days FROM public_checkout_orders")
        .get(),
    ).toEqual({ amount_cents: 11900, period_days: 30 })

    db.close()
  })

  it("confirma somente pagamentos verificados no valor esperado", async () => {
    const { db, env } = setup()

    vi.stubGlobal(
      "fetch",

      vi
        .fn()

        .mockResolvedValueOnce(
          Response.json({ url: "https://checkout.infinitepay.io/link/test" }),
        )

        .mockResolvedValueOnce(
          Response.json({ paid: true, paid_amount: 11899 }),
        )

        .mockResolvedValueOnce(
          Response.json({ paid: true, paid_amount: 11900 }),
        ),
    )

    const checkout = await createPublicCheckout(env, "essencial")

    await expect(
      confirmPublicCheckout(env, { orderNsu: checkout!.orderNsu }),
    ).resolves.toBe("ignored")

    expect(await publicCheckoutStatus(env, checkout!.orderNsu)).toMatchObject({
      status: "pending",
    })

    await expect(
      confirmPublicCheckout(env, { orderNsu: checkout!.orderNsu }),
    ).resolves.toBe("activated")

    expect(await publicCheckoutStatus(env, checkout!.orderNsu)).toMatchObject({
      status: "paid",
    })

    db.close()
  })

  it("vincula o plano à empresa de forma idempotente", async () => {
    const { db, env } = setup()

    db.prepare(
      `INSERT INTO public_checkout_orders(order_nsu,plan,amount_cents,period_days,status)
       VALUES('public_test','pro',14900,30,'paid'),
             ('public_without_subscription','scale',24900,365,'paid')`,
    ).run()

    await expect(claimPublicCheckout(env, "public_test", "org")).resolves.toBe(
      true,
    )

    await expect(claimPublicCheckout(env, "public_test", "org")).resolves.toBe(
      true,
    )

    expect(
      db
        .prepare(
          "SELECT plan,status FROM subscriptions WHERE organization_id='org'",
        )
        .get(),
    )

      .toMatchObject({ plan: "pro", status: "active" })

    expect(
      db
        .prepare(
          "SELECT COUNT(*) count FROM billing_orders WHERE order_nsu='public_test'",
        )
        .get(),
    )

      .toMatchObject({ count: 1 })

    expect(await publicCheckoutStatus(env, "public_test")).toMatchObject({
      status: "claimed",

      plan: "pro",
    })

    await expect(
      claimPublicCheckout(env, "public_without_subscription", "other"),
    ).resolves.toBe(true)

    expect(
      db
        .prepare(
          "SELECT plan,status FROM subscriptions WHERE organization_id='other'",
        )
        .get(),
    ).toMatchObject({ plan: "scale", status: "active" })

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
    expect((await subscriptionFor(env, row.id)).features).toEqual({ catalog: true, channels: true, whatsapp: true })
    db.close()
  })

  it("bloqueia cadastros não pagos e cria uma empresa com o plano já ativado após pagamento", async () => {
    const { db, env, request } = setup()

    delete env.RESEND_API_KEY

    delete env.EMAIL_FROM

    const ctx = { waitUntil() {} } as ExecutionContext

    const body = {
      company: "Nova Empresa",

      name: "Nova Pessoa",

      email: "nova@example.test",

      password: "senha-com-mais-de-12",

      order_nsu: "public_not_paid",
    }

    const blocked = await worker.fetch(
      request("/api/auth/register", "POST", body),
      env,
      ctx,
    )

    expect(blocked.status).toBe(402)

    expect(db.prepare("SELECT COUNT(*) count FROM users").get()).toMatchObject({
      count: 1,
    })

    db.prepare(
      `INSERT INTO public_checkout_orders(order_nsu,plan,amount_cents,period_days,status)
       VALUES('public_paid','scale',24900,30,'paid')`,
    ).run()

    const registered = await worker.fetch(
      request("/api/auth/register", "POST", {
        ...body,
        order_nsu: "public_paid",
      }),

      env,

      ctx,
    )

    expect(registered.status).toBe(201)

    expect(
      db
        .prepare(
          "SELECT subscriptions.plan,subscriptions.status FROM subscriptions JOIN organizations ON organizations.id=subscriptions.organization_id WHERE organizations.slug LIKE 'nova-empresa-%'",
        )
        .get(),
    )

      .toMatchObject({ plan: "scale", status: "active" })

    const reused = await worker.fetch(
      request("/api/auth/register", "POST", {
        ...body,
        order_nsu: "public_paid",
      }),

      env,

      ctx,
    )

    expect(reused.status).toBe(409)

    expect(db.prepare("SELECT COUNT(*) count FROM users").get()).toMatchObject({
      count: 2,
    })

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
    const badEnv = { ...env, ASAAS_ENVIRONMENT: "production", ASAAS_API_KEY: "test-key", ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }
    const call = (path: string, method: string) => worker.fetch(new Request(`https://avflowcrm.com.br${path}`, {
      method,
      headers: { cookie: `__Host-av_flow_crm_session=${token}`, "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ planId: "pro", cycle: "monthly" }) } : {}),
    }), badEnv, { waitUntil() {} } as ExecutionContext)
    expect(await (await call("/api/billing/plans", "GET")).json()).toMatchObject({ available: [], dynamic: false })
    expect((await call("/api/billing/checkout", "POST")).status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })
})

describe("acesso por plano", () => {
  it("aplica exceção no teste, planos pagos e expiração sem alterar o prazo", async () => {
    const { db, env } = setup()
    const original = db.prepare("SELECT period_ends_at FROM subscriptions WHERE organization_id='org'").get()
    expect((await subscriptionFor(env, "org")).features).toEqual({ catalog: true, channels: true, whatsapp: true })
    db.exec("UPDATE subscriptions SET plan='pro',trial_plan_restricted=1 WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ status: "trialing", features: { catalog: true, channels: false, whatsapp: true }, seatLimit: 3 })
    expect(db.prepare("SELECT period_ends_at FROM subscriptions WHERE organization_id='org'").get()).toEqual(original)
    db.exec("UPDATE subscriptions SET status='active',plan='essencial' WHERE organization_id='org'")
    expect((await subscriptionFor(env, "org")).features).toEqual({ catalog: false, channels: false, whatsapp: false })
    db.exec("UPDATE subscriptions SET plan='scale' WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ features: { catalog: true, channels: true, whatsapp: true }, seatLimit: 5 })
    db.exec("UPDATE subscriptions SET period_ends_at=datetime('now','-1 day') WHERE organization_id='org'")
    expect(await subscriptionFor(env, "org")).toMatchObject({ status: "expired", features: { catalog: false, channels: false, whatsapp: false } })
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
    expect((await call("/api/ai/settings")).status).toBe(403)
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
