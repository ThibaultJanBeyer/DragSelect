import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { deriveLicenseKey, verifyStripeSignature } from "./index.js";

const env = {
  STRIPE_WEBHOOK_SECRET: "whsec_test",
  STRIPE_SECRET_KEY: "rk_test_123",
  RESEND_API_KEY: "re_test_123",
  LICENSE_SECRET: "test-license-secret",
  EMAIL_FROM: "DragSelect <license@example.test>",
  OWNER_EMAIL: "owner@example.test",
  PAYMENT_LINK_IDS: "",
};

const session = {
  id: "cs_test_abc",
  payment_status: "paid",
  payment_intent: "pi_test_1",
  payment_link: "plink_startup",
  customer_details: { name: "Ada <Lovelace>", email: "ada@example.test" },
  line_items: { data: [{ description: "DragSelect Startup License", quantity: 2 }] },
};

const sign = (body, secret = env.STRIPE_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000)) =>
  `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

const webhook = (type = "checkout.session.completed", signature) => {
  const body = JSON.stringify({ type, data: { object: { id: session.id } } });
  return new Request("https://worker.test/", {
    method: "POST",
    headers: { "stripe-signature": signature ?? sign(body) },
    body,
  });
};

/** @type {{ url: string, init: RequestInit }[]} */
let calls;
let stripeSession;
let resendStatus;
const realFetch = globalThis.fetch;
const realConsoleError = console.error;

beforeEach(() => {
  calls = [];
  stripeSession = session;
  resendStatus = 200;
  console.error = () => {};
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("api.resend.com"))
      return Response.json({ id: "email_1" }, { status: resendStatus });
    return Response.json(stripeSession);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
});

const emailCall = () => calls.find((call) => call.url.includes("api.resend.com"));

test("signature: accepts a valid one, rejects wrong secret, stale and garbage", async () => {
  const body = '{"a":1}';
  assert.equal(await verifyStripeSignature(body, sign(body), "whsec_test"), true);
  assert.equal(await verifyStripeSignature(body, sign(body, "other"), "whsec_test"), false);
  assert.equal(await verifyStripeSignature(body + " ", sign(body), "whsec_test"), false);
  const old = Math.floor(Date.now() / 1000) - 3600;
  assert.equal(await verifyStripeSignature(body, sign(body, "whsec_test", old), "whsec_test"), false);
  assert.equal(await verifyStripeSignature(body, "nonsense", "whsec_test"), false);
  assert.equal(await verifyStripeSignature(body, null, "whsec_test"), false);
});

test("license key: stable per session, unique across sessions, UUID shaped", async () => {
  const key = await deriveLicenseKey("cs_test_abc", "secret");
  assert.match(key, /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.equal(await deriveLicenseKey("cs_test_abc", "secret"), key);
  assert.notEqual(await deriveLicenseKey("cs_test_abd", "secret"), key);
  assert.notEqual(await deriveLicenseKey("cs_test_abc", "secret2"), key);
});

test("paid checkout: stores the key on the payment and emails buyer + owner", async () => {
  const response = await worker.fetch(webhook(), env);
  assert.equal(response.status, 200);
  const key = await deriveLicenseKey(session.id, env.LICENSE_SECRET);

  const [retrieve, metadata, email] = calls;
  assert.equal(retrieve.url, "https://api.stripe.com/v1/checkout/sessions/cs_test_abc?expand[]=line_items");
  assert.equal(retrieve.init.headers.Authorization, "Bearer rk_test_123");
  assert.equal(metadata.url, "https://api.stripe.com/v1/payment_intents/pi_test_1");
  assert.equal(metadata.init.body.get("metadata[license_key]"), key);

  assert.equal(email.init.headers["Idempotency-Key"], "license-cs_test_abc");
  const payload = JSON.parse(email.init.body);
  assert.deepEqual(payload.to, ["ada@example.test"]);
  assert.deepEqual(payload.bcc, ["owner@example.test"]);
  assert.equal(payload.reply_to, "owner@example.test");
  assert.ok(payload.text.includes(key));
  assert.ok(payload.text.includes("2 × DragSelect Startup License"));
  assert.ok(payload.html.includes(key));
  assert.ok(payload.html.includes("Ada &lt;Lovelace&gt;"), "buyer name is escaped");
});

test("bad signature: 400 and nothing is called", async () => {
  const response = await worker.fetch(webhook(undefined, "t=1,v1=00"), env);
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
});

test("other event types and GET: no license", async () => {
  assert.equal((await worker.fetch(webhook("charge.refunded"), env)).status, 200);
  assert.equal((await worker.fetch(new Request("https://worker.test/"), env)).status, 405);
  assert.equal(calls.length, 0);
});

test("not paid yet: no email until the async payment succeeds", async () => {
  stripeSession = { ...session, payment_status: "unpaid" };
  assert.equal((await worker.fetch(webhook(), env)).status, 200);
  assert.equal(emailCall(), undefined);

  stripeSession = session;
  await worker.fetch(webhook("checkout.session.async_payment_succeeded"), env);
  assert.ok(emailCall());
});

test("PAYMENT_LINK_IDS: purchases of other products are ignored", async () => {
  const response = await worker.fetch(webhook(), { ...env, PAYMENT_LINK_IDS: "plink_a, plink_b" });
  assert.equal(response.status, 200);
  assert.equal(emailCall(), undefined);

  await worker.fetch(webhook(), { ...env, PAYMENT_LINK_IDS: "plink_a, plink_startup" });
  assert.ok(emailCall());
});

test("email fails: 500 so that Stripe retries", async () => {
  resendStatus = 500;
  assert.equal((await worker.fetch(webhook(), env)).status, 500);
});

test("no payment intent (free order): still emails, skips the metadata write", async () => {
  stripeSession = { ...session, payment_intent: null, payment_status: "no_payment_required" };
  assert.equal((await worker.fetch(webhook(), env)).status, 200);
  assert.equal(calls.length, 2);
  assert.ok(emailCall());
});

test("no buyer email: the owner gets the key directly", async () => {
  stripeSession = { ...session, customer_details: null };
  await worker.fetch(webhook(), env);
  const payload = JSON.parse(emailCall().init.body);
  assert.deepEqual(payload.to, ["owner@example.test"]);
  assert.equal(payload.bcc, undefined);
});
