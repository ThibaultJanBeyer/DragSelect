// Stripe webhook → license key → email to the buyer (owner in BCC).
// No database: the key is derived from the Checkout Session id, so a retried
// webhook always yields the same key. It is also stored on the Stripe payment.

const SIGNATURE_TOLERANCE_SECONDS = 300;
const HANDLED_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
];
const encoder = new TextEncoder();

export default {
  /**
   * @param {Request} request
   * @param {Record<string, string>} env
   */
  async fetch(request, env) {
    if (request.method !== "POST")
      return new Response("Method not allowed", { status: 405 });

    const body = await request.text();
    const isValid = await verifyStripeSignature(
      body,
      request.headers.get("stripe-signature"),
      env.STRIPE_WEBHOOK_SECRET
    );
    if (!isValid) return new Response("Invalid signature", { status: 400 });

    const event = JSON.parse(body);
    if (!HANDLED_EVENTS.includes(event.type))
      return new Response("Ignored: event type");

    const sessionId = event.data.object.id;
    try {
      const result = await handlePaidSession(sessionId, env);
      return new Response(result);
    } catch (error) {
      // A non-2xx answer makes Stripe retry (for up to 3 days).
      console.error(`License delivery failed for ${sessionId}:`, error);
      return new Response("License delivery failed", { status: 500 });
    }
  },
};

/**
 * @param {string} sessionId
 * @param {Record<string, string>} env
 */
async function handlePaidSession(sessionId, env) {
  const session = await stripe(
    env,
    "GET",
    `checkout/sessions/${sessionId}?expand[]=line_items`
  );

  // Delayed payment methods complete the session before the money arrives;
  // `checkout.session.async_payment_succeeded` follows once it has.
  if (session.payment_status === "unpaid") return "Ignored: not paid yet";

  const allowedLinks = (env.PAYMENT_LINK_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (allowedLinks.length && !allowedLinks.includes(session.payment_link))
    return "Ignored: other product";

  const licenseKey = await deriveLicenseKey(session.id, env.LICENSE_SECRET);

  if (session.payment_intent) {
    try {
      await stripe(env, "POST", `payment_intents/${session.payment_intent}`, {
        "metadata[license_key]": licenseKey,
      });
    } catch (error) {
      // Not worth holding the email back for: the owner gets the key in BCC.
      console.error(`Could not store the key on ${session.payment_intent}:`, error);
    }
  }

  await sendLicenseEmail(env, {
    sessionId: session.id,
    licenseKey,
    product: describeLineItems(session.line_items?.data),
    name: session.customer_details?.name,
    email: session.customer_details?.email,
  });
  return "License sent";
}

/**
 * Checks the `Stripe-Signature` header: HMAC-SHA256 of `<timestamp>.<body>`.
 * @param {string} payload raw request body
 * @param {string | null} header
 * @param {string} secret the endpoint's signing secret (`whsec_…`)
 */
export async function verifyStripeSignature(
  payload,
  header,
  secret,
  now = Date.now()
) {
  if (!header || !secret) return false;

  const pairs = header.split(",").map((part) => part.trim().split("="));
  const timestamp = pairs.find(([key]) => key === "t")?.[1];
  const signatures = pairs
    .filter(([key]) => key === "v1")
    .map(([, value]) => value);
  if (!timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS)
    return false;

  const key = await hmacKey(secret, "verify");
  const signed = encoder.encode(`${timestamp}.${payload}`);
  for (const signature of signatures) {
    if (!/^[0-9a-f]{64}$/i.test(signature)) continue;
    const bytes = Uint8Array.from(signature.match(/../g), (hex) =>
      parseInt(hex, 16)
    );
    if (await crypto.subtle.verify("HMAC", key, bytes, signed)) return true;
  }
  return false;
}

/**
 * Same session id + same secret = same key, shaped like a random (v4) UUID.
 * @param {string} sessionId
 * @param {string} secret
 */
export async function deriveLicenseKey(sessionId, secret) {
  if (!secret) throw new Error("LICENSE_SECRET is not set");
  const key = await hmacKey(secret, "sign");
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(sessionId));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/**
 * @param {string} secret
 * @param {"sign" | "verify"} usage
 */
function hmacKey(secret, usage) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage]
  );
}

/** @param {{ description?: string, quantity?: number }[] | undefined} items */
function describeLineItems(items) {
  if (!items?.length) return "DragSelect Commercial License";
  return items
    .map((item) =>
      item.quantity > 1 ? `${item.quantity} × ${item.description}` : item.description
    )
    .join(", ");
}

/**
 * @param {Record<string, string>} env
 * @param {"GET" | "POST"} method
 * @param {string} path
 * @param {Record<string, string>} [form]
 */
async function stripe(env, method, path, form) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    body: form ? new URLSearchParams(form) : undefined,
  });
  if (!response.ok)
    throw new Error(`Stripe ${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

/**
 * @param {Record<string, string>} env
 * @param {{ sessionId: string, licenseKey: string, product: string, name?: string, email?: string }} order
 */
async function sendLicenseEmail(env, order) {
  const owner = env.OWNER_EMAIL;
  const greeting = order.name ? `Hi ${order.name},` : "Hi,";
  const lines = [
    greeting,
    "",
    "Thank you for supporting DragSelect! Here is your license key:",
    "",
    order.licenseKey,
    "",
    `License: ${order.product}`,
    `Order reference: ${order.sessionId}`,
    "",
    "Keep this email as your proof of purchase. There is nothing to activate, you can use DragSelect right away.",
    "License terms: https://dragselect.com/licenses",
    "",
    "Questions? Just reply to this email.",
    "",
    "Thibault",
  ];

  const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.5">
<p>${escapeHtml(greeting)}</p>
<p>Thank you for supporting DragSelect! Here is your license key:</p>
<p style="font-family:monospace;font-size:18px;padding:12px 16px;background:#f2f2f2;border-radius:6px;display:inline-block">${escapeHtml(order.licenseKey)}</p>
<p>License: <strong>${escapeHtml(order.product)}</strong><br>Order reference: ${escapeHtml(order.sessionId)}</p>
<p>Keep this email as your proof of purchase. There is nothing to activate, you can use DragSelect right away.<br>
<a href="https://dragselect.com/licenses">License terms</a></p>
<p>Questions? Just reply to this email.</p>
<p>Thibault</p>
</div>`;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      // Resend drops repeats of the same key for 24h: no double email on a retry.
      "Idempotency-Key": `license-${order.sessionId}`,
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      // Without a buyer address the owner still gets the key to pass on.
      to: [order.email || owner],
      bcc: order.email ? [owner] : undefined,
      reply_to: owner,
      subject: "Your DragSelect license key",
      text: lines.join("\n"),
      html,
    }),
  });
  if (!response.ok)
    throw new Error(`Resend: ${response.status} ${await response.text()}`);
}

/** @param {string} value */
function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
  );
}
