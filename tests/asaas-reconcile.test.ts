import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { processPendingAsaasEvents, reconcileAsaasEvent } from "../worker/asaas-reconcile"
import { subscriptionFor } from "../worker/billing"
import sandbox from "../worker/asaas-sandbox"
import type { Env } from "../worker/index"

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Empresa','empresa');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
      VALUES('sub','org','trialing','pro','2030-01-01 10:00:00');
    INSERT INTO asaas_checkout_attempts(id,organization_id,plan,cycle,amount_cents,first_due_date,status)
      VALUES('attempt','org','pro','monthly',21900,'2030-01-02','creating');
  `)
  type Bound = { sql: string; args: unknown[] }
  const execute = ({ sql, args }: Bound) => db.prepare(sql).run(...args as never[])
  const dbApi = {
    prepare(sql: string) {
      return {
        async all() { return { results: db.prepare(sql).all() } },
        bind(...args: unknown[]) {
          return {
            sql, args,
            async first() { return db.prepare(sql).get(...args as never[]) ?? null },
            async all() { return { results: db.prepare(sql).all(...args as never[]) } },
            async run() { return execute({ sql, args }) },
          }
        },
      }
    },
    async batch(statements: Bound[]) {
      db.exec("BEGIN")
      try {
        const results = statements.map(execute)
        db.exec("COMMIT")
        return results
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    },
  }
  const env = {
    DB: dbApi, ASAAS_ENVIRONMENT: "sandbox", ASAAS_API_KEY: "test-key",
    ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
  } as unknown as Env
  const event = (id: string, type: string, checkoutId: string | null, reference: string | null, subscriptionId: string | null, paymentId: string | null = null) =>
    db.prepare("INSERT INTO asaas_events(id,event,checkout_id,checkout_reference,subscription_id,payment_id) VALUES(?,?,?,?,?,?)")
      .run(id, type, checkoutId, reference, subscriptionId, paymentId)
  return { db, env, event }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("conciliação Asaas em homologação", () => {
  it("concilia vencimento antecipado com data original confirmada pelo Asaas", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE asaas_checkout_attempts SET status='completed',checkout_id='checkout-1';
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub','checkout-1','pro','monthly',21900);
    `)
    let originalDueDate = "2029-12-30"
    let status = "OVERDUE"
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      id: "payment-1", subscription: "asaas-sub", billingType: "CREDIT_CARD",
      value: 219, dueDate: "2029-12-30", originalDueDate, status, deleted: false,
    })))
    event("overdue", "PAYMENT_OVERDUE", null, null, "asaas-sub", "payment-1")
    expect(await reconcileAsaasEvent(env, "overdue")).toBe(false)
    originalDueDate = "2030-01-02"
    expect(await reconcileAsaasEvent(env, "overdue")).toBe(true)
    expect(db.prepare("SELECT due_date,paid,paid_through,provider_status FROM asaas_billing_payments").get())
      .toEqual({ due_date: "2029-12-30", paid: 0, paid_through: "2030-02-02 03:00:00", provider_status: "OVERDUE" })
    status = "CONFIRMED"
    event("confirmed", "PAYMENT_CONFIRMED", null, null, "asaas-sub", "payment-1")
    expect(await reconcileAsaasEvent(env, "confirmed")).toBe(true)
    expect(db.prepare("SELECT paid,paid_through FROM asaas_billing_payments").get())
      .toEqual({ paid: 1, paid_through: "2030-02-02 03:00:00" })
    db.close()
  })

  it("mantém pagamento já gerado no preço anterior após uma troca de plano", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE subscriptions SET period_ends_at=datetime('now','-1 second');
      UPDATE asaas_checkout_attempts SET status='completed',checkout_id='checkout-1',first_due_date='2030-01-02';
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub','checkout-1','scale','monthly',35900);
      INSERT INTO asaas_plan_changes
        (id,organization_id,from_plan,from_amount_cents,to_plan,to_amount_cents,cycle,status,created_at)
        VALUES('change','org','pro',21900,'scale',35900,'monthly','completed','2030-01-01 00:00:00');
    `)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "old-invoice",
      subscription: "asaas-sub",
      billingType: "CREDIT_CARD",
      value: 219,
      originalValue: 219,
      dueDate: "2030-01-02",
      dateCreated: "2029-12-01",
      status: "CONFIRMED",
      deleted: false,
    })))
    event("old-invoice-paid", "PAYMENT_CONFIRMED", null, null, "asaas-sub", "old-invoice")
    expect(await reconcileAsaasEvent(env, "old-invoice-paid")).toBe(true)
    expect(db.prepare("SELECT amount_cents,paid FROM asaas_billing_payments").get())
      .toEqual({ amount_cents: 21900, paid: 1 })
    expect(await subscriptionFor({ ...env, ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }, "org"))
      .toMatchObject({ status: "active", plan: "scale" })
    db.close()
  })

  it("reconcilia pagamento público antecipado e estorno sem criar acesso a uma empresa", async () => {
    const { db, env, event } = setup()
    db.exec(`
      INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status)
        VALUES('hash','public-reference','pro','monthly',21900,date('now'),'creating');
    `)
    const due = (db.prepare("SELECT date('now') due").get() as { due: string }).due
    event("checkout-public", "CHECKOUT_CREATED", "public-checkout", "public-reference", null)
    expect(await reconcileAsaasEvent(env, "checkout-public")).toBe(true)
    expect(db.prepare("SELECT checkout_id,status FROM asaas_public_checkouts").get())
      .toEqual({ checkout_id: "public-checkout", status: "creating" })

    let subscriptionValue = 119
    let paymentStatus = "CONFIRMED"
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
      url.includes("/subscriptions/")
        ? { id: "public-sub", checkoutSession: "public-checkout", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: subscriptionValue }
        : { id: "public-payment", subscription: "public-sub", billingType: "CREDIT_CARD", value: 219,
            dueDate: due, status: paymentStatus, deleted: false },
    )))
    event("public-paid", "PAYMENT_CONFIRMED", null, null, "public-sub", "public-payment")
    expect(await reconcileAsaasEvent(env, "public-paid")).toBe(false)
    subscriptionValue = 219
    expect(await reconcileAsaasEvent(env, "public-paid")).toBe(true)
    expect(db.prepare("SELECT status FROM asaas_public_checkouts").get()).toEqual({ status: "completed" })
    expect(db.prepare("SELECT subscription_id,paid FROM asaas_public_payments").get())
      .toEqual({ subscription_id: "public-sub", paid: 1 })
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_billing_subscriptions").get()).toEqual({ count: 0 })
    expect(db.prepare("SELECT status,plan FROM subscriptions").get()).toEqual({ status: "trialing", plan: "pro" })

    event("public-undone", "PAYMENT_RECEIVED_IN_CASH_UNDONE", null, null, "public-sub", "public-payment")
    expect(await reconcileAsaasEvent(env, "public-undone")).toBe(false)
    paymentStatus = "REFUNDED"
    event("public-refund", "PAYMENT_REFUNDED", null, null, "public-sub", "public-payment")
    expect(await reconcileAsaasEvent(env, "public-refund")).toBe(true)
    expect(db.prepare("SELECT paid FROM asaas_public_payments").get()).toEqual({ paid: 0 })
    event("late-public-sub", "SUBSCRIPTION_CREATED", null, null, "public-sub")
    expect(await reconcileAsaasEvent(env, "late-public-sub")).toBe(true)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_public_subscriptions").get()).toEqual({ count: 1 })
    db.close()
  })

  it("não atribui um checkout público a uma tentativa vinculada a empresa", async () => {
    const { db, env, event } = setup()
    db.exec(`
      INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status,checkout_id)
        VALUES('hash','public-reference','pro','monthly',21900,date('now'),'ready','public-checkout');
    `)
    event("conflict", "CHECKOUT_CREATED", "public-checkout", "attempt", null)
    expect(await reconcileAsaasEvent(env, "conflict")).toBe(false)
    expect(db.prepare("SELECT checkout_id FROM asaas_checkout_attempts").get()).toEqual({ checkout_id: null })
    expect(db.prepare("SELECT status FROM asaas_events").get()).toEqual({ status: "pending" })
    db.close()
  })

  it("recovers a checkout ID from an authenticated event without unlocking or changing the trial", async () => {
    const { db, env, event } = setup()
    event("event-1", "CHECKOUT_CREATED", "checkout-1", "attempt", null)
    expect(await reconcileAsaasEvent(env, "event-1")).toBe(true)
    expect(db.prepare("SELECT checkout_id,status FROM asaas_checkout_attempts").get())
      .toEqual({ checkout_id: "checkout-1", status: "creating" })
    expect(db.prepare("SELECT status,plan,period_ends_at FROM subscriptions").get())
      .toEqual({ status: "trialing", plan: "pro", period_ends_at: "2030-01-01 10:00:00" })
    expect(await reconcileAsaasEvent(env, "event-1")).toBe(false)
    db.close()
  })

  it("binds a verified subscription once without treating its creation as payment", async () => {
    const { db, env, event } = setup()
    db.exec("UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='ready'")
    event("event-1", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    event("event-2", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219,
    }))))
    expect(await reconcileAsaasEvent(env, "event-1")).toBe(true)
    expect(await reconcileAsaasEvent(env, "event-2")).toBe(true)
    expect(db.prepare("SELECT organization_id,subscription_id,checkout_id FROM asaas_billing_subscriptions").all())
      .toEqual([{ organization_id: "org", subscription_id: "asaas-sub-1", checkout_id: "checkout-1" }])
    expect(db.prepare("SELECT status FROM asaas_checkout_attempts").get()).toEqual({ status: "completed" })
    expect(db.prepare("SELECT status,plan,period_ends_at FROM subscriptions").get())
      .toEqual({ status: "trialing", plan: "pro", period_ends_at: "2030-01-01 10:00:00" })
    db.close()
  })

  it("expires access at the trial deadline even when a recurring subscription has been created", async () => {
    const { db, env, event } = setup()
    db.exec("UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='ready'")
    event("event-1", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219,
    })))
    await reconcileAsaasEvent(env, "event-1")
    db.exec("UPDATE subscriptions SET period_ends_at=datetime('now','+1 minute')")
    expect((await subscriptionFor(env, "org")).status).toBe("trialing")
    db.exec("UPDATE subscriptions SET period_ends_at=datetime('now','-1 second')")
    expect((await subscriptionFor(env, "org")).status).toBe("expired")
    db.close()
  })

  it("keeps events pending when they arrive early or their provider data does not match", async () => {
    const { db, env, event } = setup()
    event("event-1", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219,
    })))
    vi.stubGlobal("fetch", fetchMock)
    expect(await reconcileAsaasEvent(env, "event-1")).toBe(false)
    db.exec("UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='ready'")
    fetchMock.mockResolvedValueOnce(Response.json({
      id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 119,
    }))
    expect(await reconcileAsaasEvent(env, "event-1")).toBe(false)
    expect(db.prepare("SELECT status FROM asaas_events").get()).toEqual({ status: "pending" })
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_billing_subscriptions").get()).toEqual({ count: 0 })
    expect(await reconcileAsaasEvent(env, "event-1")).toBe(true)
    db.close()
  })

  it("does not overwrite a conflicting checkout or subscription in either environment", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='ready';
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','different-sub','checkout-1','pro','monthly',21900);
    `)
    event("checkout-event", "CHECKOUT_CREATED", "different-checkout", "attempt", null)
    event("subscription-event", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219,
    }))))
    expect(await reconcileAsaasEvent(env, "checkout-event")).toBe(false)
    expect(await reconcileAsaasEvent(env, "subscription-event")).toBe(false)
    await expect(reconcileAsaasEvent({ ...env, ASAAS_ENVIRONMENT: "production" }, "subscription-event")).resolves.toBe(false)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_events WHERE status='pending'").get()).toEqual({ count: 2 })
    expect(db.prepare("SELECT status FROM asaas_checkout_attempts").get()).toEqual({ status: "ready" })
    db.close()
  })

  it("retries early events after their checkout becomes known and leaves other event types pending", async () => {
    const { db, env, event } = setup()
    event("subscription-event", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    event("payment-event", "PAYMENT_SPLIT_DONE", null, null, "asaas-sub-1")
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219,
    }))))
    await processPendingAsaasEvents(env)
    await processPendingAsaasEvents(env)
    expect(db.prepare("SELECT status,attempt_count FROM asaas_events WHERE id='subscription-event'").get())
      .toEqual({ status: "pending", attempt_count: 1 })
    db.exec(`
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='ready';
      UPDATE asaas_events SET next_attempt_at=datetime('now','-1 second') WHERE id='subscription-event';
    `)
    await processPendingAsaasEvents(env)
    expect(db.prepare("SELECT status,attempt_count FROM asaas_events WHERE id='subscription-event'").get())
      .toEqual({ status: "processed", attempt_count: 2 })
    expect(db.prepare("SELECT status,attempt_count FROM asaas_events WHERE id='payment-event'").get())
      .toEqual({ status: "pending", attempt_count: 0 })
    db.close()
  })

  it("retains failed provider calls for a later retry without blocking other events", async () => {
    const { db, env, event } = setup()
    event("event-1", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    event("event-2", "CHECKOUT_CREATED", "checkout-1", "attempt", null)
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("provider unavailable")))
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    await processPendingAsaasEvents(env)
    expect(db.prepare("SELECT status,attempt_count FROM asaas_events WHERE id='event-1'").get())
      .toEqual({ status: "pending", attempt_count: 1 })
    expect(db.prepare("SELECT status FROM asaas_events WHERE id='event-2'").get())
      .toEqual({ status: "processed" })
    expect(error).toHaveBeenCalledOnce()
    db.close()
  })

  it("runs reconciliation after an accepted Sandbox webhook", async () => {
    const { db, env } = setup()
    const token = "test-webhook-token-with-32-characters"
    const waits: Promise<unknown>[] = []
    const response = await sandbox.fetch(new Request("https://sandbox.example.test/api/billing/webhook/asaas", {
      method: "POST",
      headers: { "asaas-access-token": token },
      body: JSON.stringify({
        id: "event-1",
        event: "CHECKOUT_CREATED",
        checkout: { id: "checkout-1", externalReference: "attempt" },
      }),
    }), { ...env, APP_ORIGIN: "https://sandbox.example.test", ASAAS_WEBHOOK_TOKEN: token }, {
      waitUntil(promise: Promise<unknown>) { waits.push(promise) },
    } as ExecutionContext)
    expect(response.status).toBe(200)
    await Promise.all(waits)
    expect(db.prepare("SELECT status,attempt_count FROM asaas_events WHERE id='event-1'").get())
      .toEqual({ status: "processed", attempt_count: 1 })
    expect(db.prepare("SELECT checkout_id,status FROM asaas_checkout_attempts").get())
      .toEqual({ checkout_id: "checkout-1", status: "creating" })
    db.close()
  })

  it("runs queued retries from the Sandbox scheduled handler", async () => {
    const { db, env, event } = setup()
    event("event-1", "CHECKOUT_CREATED", "checkout-1", "attempt", null)
    await sandbox.scheduled({} as ScheduledController, env)
    expect(db.prepare("SELECT status,attempt_count FROM asaas_events WHERE id='event-1'").get())
      .toEqual({ status: "processed", attempt_count: 1 })
    db.close()
  })

  it("recovers a subscription from an early payment event only after verifying checkout and payment", async () => {
    const { db, env, event } = setup()
    const enabled = { ...env, ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }
    db.exec(`
      UPDATE subscriptions SET period_ends_at=datetime('now','-1 second');
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='ready',first_due_date=date('now');
    `)
    const due = (db.prepare("SELECT date('now') due").get() as { due: string }).due
    let subscriptionValue = 119
    let paymentStatus = "PENDING"
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
      url.includes("/subscriptions/")
        ? { id: "asaas-sub-1", checkoutSession: "checkout-1", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: subscriptionValue }
        : { id: "pay-1", subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value: 219,
            dueDate: due, status: paymentStatus, deleted: false },
    )))
    event("early-payment", "PAYMENT_CONFIRMED", null, null, "asaas-sub-1", "pay-1")

    expect(await reconcileAsaasEvent(enabled, "early-payment")).toBe(false)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_billing_subscriptions").get()).toEqual({ count: 0 })
    subscriptionValue = 219
    expect(await reconcileAsaasEvent(enabled, "early-payment")).toBe(false)
    expect((await subscriptionFor(enabled, "org")).status).toBe("expired")
    paymentStatus = "CONFIRMED"
    expect(await reconcileAsaasEvent(enabled, "early-payment")).toBe(true)
    expect((await subscriptionFor(enabled, "org")).status).toBe("active")
    event("late-subscription", "SUBSCRIPTION_CREATED", null, null, "asaas-sub-1")
    expect(await reconcileAsaasEvent(enabled, "late-subscription")).toBe(true)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_billing_subscriptions").get()).toEqual({ count: 1 })
    db.close()
  })

  it("only grants the purchased plan after a verified payment and the trial deadline, and revokes a refunded period", async () => {
    const { db, env, event } = setup()
    const enabled = { ...env, ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true" }
    db.exec(`
      UPDATE subscriptions SET plan='scale',period_ends_at=datetime('now','+1 day');
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='completed',first_due_date=date('now');
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900);
    `)
    const due = (db.prepare("SELECT date('now') due").get() as { due: string }).due
    let status = "CONFIRMED"
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "pay-1", subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value: 219,
      dueDate: due, status, deleted: false, refunds: null, chargeback: null,
    }))))
    event("paid", "PAYMENT_CONFIRMED", null, null, "asaas-sub-1", "pay-1")
    expect(await reconcileAsaasEvent(enabled, "paid")).toBe(true)
    expect(await subscriptionFor(enabled, "org")).toMatchObject({ status: "trialing", plan: "scale" })
    db.exec("UPDATE subscriptions SET period_ends_at=datetime('now','-1 second')")
    expect(await subscriptionFor(enabled, "org")).toMatchObject({
      status: "active", plan: "pro", features: { catalog: true, whatsapp: true, channels: false },
    })
    expect(db.prepare("SELECT status,plan FROM subscriptions").get()).toEqual({ status: "trialing", plan: "scale" })
    status = "REFUNDED"
    event("refund", "PAYMENT_REFUNDED", null, null, "asaas-sub-1", "pay-1")
    expect((await subscriptionFor(enabled, "org")).status).toBe("expired")
    expect(await reconcileAsaasEvent(enabled, "refund")).toBe(true)
    expect((await subscriptionFor(enabled, "org")).status).toBe("expired")
    db.close()
  })

  it("reconcilia estorno após cancelamento e mantém o acesso enquanto o estorno está em processamento", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE subscriptions SET period_ends_at=datetime('now','-1 second');
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='canceled',first_due_date=date('now');
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents,status)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900,'DELETED');
      INSERT INTO asaas_billing_payments
        (payment_id,subscription_id,due_date,amount_cents,paid,paid_through,provider_status,sync_token)
        VALUES('pay-1','asaas-sub-1',date('now'),21900,1,datetime('now','+1 month'),'CONFIRMED','previous');
    `)
    const due = (db.prepare("SELECT date('now') due").get() as { due: string }).due
    let status = "REFUND_IN_PROGRESS"
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: "pay-1", subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value: 219,
      dueDate: due, status, deleted: false, chargeback: null,
      refunds: [{ status: status === "REFUNDED" ? "DONE" : "PENDING", value: 219 }],
    }))))
    event("refund-pending", "PAYMENT_REFUND_IN_PROGRESS", null, null, "asaas-sub-1", "pay-1")
    expect(await reconcileAsaasEvent(env, "refund-pending")).toBe(true)
    expect((await subscriptionFor(env, "org")).status).toBe("active")
    expect(db.prepare("SELECT paid FROM asaas_billing_payments").get()).toEqual({ paid: 1 })

    status = "REFUNDED"
    event("refund-done", "PAYMENT_REFUNDED", null, null, "asaas-sub-1", "pay-1")
    expect(await reconcileAsaasEvent(env, "refund-done")).toBe(true)
    expect((await subscriptionFor(env, "org")).status).toBe("expired")
    expect(db.prepare("SELECT paid FROM asaas_billing_payments").get()).toEqual({ paid: 0 })
    db.close()
  })

  it("não reativa assinatura cancelada por evento de atualização atrasado", async () => {
    const { db, env, event } = setup()
    db.exec(`
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents,status)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900,'DELETED');
    `)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "asaas-sub-1", status: "ACTIVE",
    })))
    event("late-update", "SUBSCRIPTION_UPDATED", null, null, "asaas-sub-1")
    expect(await reconcileAsaasEvent(env, "late-update")).toBe(true)
    expect(db.prepare("SELECT status FROM asaas_billing_subscriptions").get()).toEqual({ status: "DELETED" })
    db.close()
  })

  it("não bloqueia o acesso por evento de chargeback anterior a uma reversão confirmada", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE subscriptions SET period_ends_at=datetime('now','-1 second');
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='completed',first_due_date=date('now');
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900);
    `)
    const due = (db.prepare("SELECT date('now') due").get() as { due: string }).due
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "pay-1", subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value: 219,
      dueDate: due, status: "CONFIRMED", deleted: false, chargeback: { status: "REVERSED" },
    })))
    event("late-chargeback", "PAYMENT_CHARGEBACK_REQUESTED", null, null, "asaas-sub-1", "pay-1")
    expect(await reconcileAsaasEvent(env, "late-chargeback")).toBe(true)
    expect((await subscriptionFor(env, "org")).status).toBe("active")
    expect(db.prepare("SELECT paid,chargeback_status FROM asaas_billing_payments").get())
      .toEqual({ paid: 1, chargeback_status: "REVERSED" })
    db.close()
  })

  it("keeps payment events pending for mismatched amounts, delayed provider state or an active lock", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='completed',first_due_date='2020-01-31';
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900);
    `)
    event("payment", "PAYMENT_CONFIRMED", null, null, "asaas-sub-1", "pay-1")
    let value = 119
    let status = "CONFIRMED"
    let dueDate = "2028-01-31"
    let paymentId = "pay-1"
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      id: paymentId, subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value,
      dueDate, status, deleted: false,
    }))))
    expect(await reconcileAsaasEvent(env, "payment")).toBe(false)
    value = 219
    status = "PENDING"
    expect(await reconcileAsaasEvent(env, "payment")).toBe(false)
    db.exec("INSERT INTO asaas_reconcile_locks(subscription_id,owner,locked_until) VALUES('asaas-sub-1','other',datetime('now','+1 minute'))")
    status = "CONFIRMED"
    expect(await reconcileAsaasEvent(env, "payment")).toBe(false)
    db.exec("UPDATE asaas_reconcile_locks SET locked_until=datetime('now','-1 second')")
    expect(await reconcileAsaasEvent(env, "payment")).toBe(true)
    expect(db.prepare("SELECT paid,paid_through FROM asaas_billing_payments").get())
      .toEqual({ paid: 1, paid_through: "2028-02-29 03:00:00" })
    dueDate = "2028-02-29"
    paymentId = "pay-2"
    event("renewal", "PAYMENT_CONFIRMED", null, null, "asaas-sub-1", paymentId)
    expect(await reconcileAsaasEvent(env, "renewal")).toBe(true)
    expect(db.prepare("SELECT paid_through FROM asaas_billing_payments WHERE payment_id='pay-2'").get())
      .toEqual({ paid_through: "2028-03-31 03:00:00" })
    db.close()
  })

  it("uses the provider's current payment status when events are delivered out of order", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='completed',first_due_date='2020-01-31';
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900);
    `)
    event("old-confirmation", "PAYMENT_CONFIRMED", null, null, "asaas-sub-1", "pay-1")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "pay-1", subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value: 219,
      dueDate: "2028-01-31", status: "REFUNDED", deleted: false,
    })))
    expect(await reconcileAsaasEvent(env, "old-confirmation")).toBe(true)
    expect(db.prepare("SELECT paid FROM asaas_billing_payments").get()).toEqual({ paid: 0 })
    db.close()
  })

  it("does not commit a stale payment response after another worker acquires the lock", async () => {
    const { db, env, event } = setup()
    db.exec(`
      UPDATE asaas_checkout_attempts SET checkout_id='checkout-1',status='completed',first_due_date='2020-01-31';
      INSERT INTO asaas_billing_subscriptions
        (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
        VALUES('org','asaas-sub-1','checkout-1','pro','monthly',21900);
    `)
    event("payment", "PAYMENT_CONFIRMED", null, null, "asaas-sub-1", "pay-1")
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal("fetch", fetchMock)
    const processing = reconcileAsaasEvent(env, "payment")
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    db.exec("UPDATE asaas_reconcile_locks SET owner='new-worker' WHERE subscription_id='asaas-sub-1'")
    resolveFetch(Response.json({
      id: "pay-1", subscription: "asaas-sub-1", billingType: "CREDIT_CARD", value: 219,
      dueDate: "2028-01-31", status: "CONFIRMED", deleted: false,
    }))
    expect(await processing).toBe(false)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_billing_payments").get()).toEqual({ count: 0 })
    expect(db.prepare("SELECT status FROM asaas_events WHERE id='payment'").get()).toEqual({ status: "pending" })
    expect(db.prepare("SELECT owner FROM asaas_reconcile_locks").get()).toEqual({ owner: "new-worker" })
    db.close()
  })
})
