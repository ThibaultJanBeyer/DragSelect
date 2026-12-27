// Creates everything the license worker needs in a Stripe account: the two
// products with their prices, one Payment Link each, and the webhook endpoint.
// Safe to run again: what already exists is reused.
//
//   STRIPE_SECRET_KEY=sk_… node scripts/setup-stripe.js https://<worker>.workers.dev
//
// A sandbox and live mode are separate: run it once with each one's key.
// Prints JSON. `webhook.secret` is only there when the endpoint was just created
// (Stripe shows it once): it is the worker's STRIPE_WEBHOOK_SECRET.

const secretKey = process.env.STRIPE_SECRET_KEY;
const workerUrl = process.argv[2];
if (!secretKey || !workerUrl?.startsWith("https://")) {
  console.error("Usage: STRIPE_SECRET_KEY=sk_… node scripts/setup-stripe.js https://<worker-url>");
  process.exit(1);
}

const licenses = [
  {
    key: "startup",
    name: "DragSelect Startup License",
    description:
      "Commercial license for personal use and small teams: five team members, one product.",
    amount: 2900,
  },
  {
    key: "enterprise",
    name: "DragSelect Enterprise License",
    description:
      "Extended commercial license: unlimited team members and products, usable in products for sale.",
    amount: 29900,
  },
];
const webhookEvents = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
];

/**
 * @param {"GET" | "POST"} method
 * @param {string} path
 * @param {Record<string, string | number | boolean>} [params]
 */
async function stripe(method, path, params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).map(([key, value]) => [key, String(value)])
  );
  const url = `https://api.stripe.com/v1/${path}`;
  const response = await fetch(method === "GET" && query.size ? `${url}?${query}` : url, {
    method,
    headers: { Authorization: `Bearer ${secretKey}` },
    body: method === "POST" ? query : undefined,
  });
  const body = await response.json();
  if (response.status === 404 && method === "GET") return null;
  if (!response.ok)
    throw new Error(`Stripe ${method} ${path}: ${response.status} ${body.error?.message}`);
  return body;
}

const existingLinks = (await stripe("GET", "payment_links", { limit: 100, active: true })).data;
const result = { livemode: !secretKey.includes("_test_"), licenses: {}, webhook: {} };

for (const license of licenses) {
  const id = `dragselect_${license.key}`;

  const product =
    (await stripe("GET", `products/${id}`)) ||
    (await stripe("POST", "products", {
      id,
      name: license.name,
      description: license.description,
      url: "https://dragselect.com/licenses",
    }));

  const price =
    (await stripe("GET", "prices", { "lookup_keys[]": id, active: true })).data[0] ||
    (await stripe("POST", "prices", {
      product: product.id,
      currency: "usd",
      unit_amount: license.amount,
      lookup_key: id,
    }));

  const link =
    existingLinks.find((existing) => existing.metadata.license === license.key) ||
    (await stripe("POST", "payment_links", {
      "line_items[0][price]": price.id,
      // Always one: a team that outgrows Startup buys Enterprise, not a second one.
      "line_items[0][quantity]": 1,
      "metadata[license]": license.key,
      "payment_intent_data[description]": license.name,
      "after_completion[type]": "hosted_confirmation",
      "after_completion[hosted_confirmation][custom_message]":
        "Thank you for supporting DragSelect! Your license key is on its way to your inbox.",
    }));

  result.licenses[license.key] = { product: product.id, price: price.id, link: link.id, url: link.url };
}

const endpoints = (await stripe("GET", "webhook_endpoints", { limit: 100 })).data;
const endpoint =
  endpoints.find((existing) => existing.url === workerUrl) ||
  (await stripe("POST", "webhook_endpoints", {
    url: workerUrl,
    description: "DragSelect license keys",
    "enabled_events[0]": webhookEvents[0],
    "enabled_events[1]": webhookEvents[1],
  }));
result.webhook = { id: endpoint.id, url: endpoint.url, secret: endpoint.secret };

console.log(JSON.stringify(result, null, 2));
