// Saves every Lemon Squeezy order, customer and license key before the service
// shuts down (it stops taking payments on March 31, 2027). The dashboard's CSV
// export leaves the license keys out, the API does not.
//
//   LEMONSQUEEZY_API_KEY=… node scripts/export-lemonsqueezy.js [output-dir]
//
// API key: Lemon Squeezy dashboard → Settings → API.
// The output holds customer names and emails: keep it out of git.
import fs from "fs";
import path from "path";

const apiUrl = process.env.LEMONSQUEEZY_API_URL || "https://api.lemonsqueezy.com/v1";
const apiKey = process.env.LEMONSQUEEZY_API_KEY;
const outDir = path.resolve(
  process.argv[2] || path.join(import.meta.dirname, "..", "lemonsqueezy-export")
);
const resources = ["orders", "customers", "license-keys", "license-key-instances"];

if (!apiKey) {
  console.error("Set LEMONSQUEEZY_API_KEY (Lemon Squeezy dashboard → Settings → API).");
  process.exit(1);
}

/** @param {string} url */
async function get(url) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      headers: {
        Accept: "application/vnd.api+json",
        Authorization: `Bearer ${apiKey}`,
      },
    });
    if (response.ok) return response.json();
    const isTemporary = response.status === 429 || response.status >= 500;
    if (!isTemporary || attempt === 5)
      throw new Error(`${url}: ${response.status} ${await response.text()}`);
    const seconds = Number(response.headers.get("retry-after")) || attempt * 5;
    console.log(`  ${response.status}, retrying in ${seconds}s`);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

/** @param {string} resource */
async function getAll(resource) {
  const items = [];
  let url = `${apiUrl}/${resource}?page[size]=100`;
  while (url) {
    const page = await get(url);
    items.push(...page.data);
    url = page.links?.next;
  }
  return items;
}

/** @param {unknown} value */
const csvCell = (value) => {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

fs.mkdirSync(outDir, { recursive: true });

/** @type {Record<string, any[]>} */
const data = {};
for (const resource of resources) {
  data[resource] = await getAll(resource);
  fs.writeFileSync(
    path.join(outDir, `${resource}.json`),
    JSON.stringify(data[resource], null, 2)
  );
  console.log(`${resource}: ${data[resource].length}`);
}

// One row per license key, with the order it belongs to.
const orders = new Map(data.orders.map((order) => [String(order.id), order.attributes]));
const columns = [
  "license_key",
  "status",
  "email",
  "name",
  "product",
  "variant",
  "order_number",
  "order_total",
  "order_status",
  "created_at",
];
const rows = data["license-keys"].map(({ attributes: license }) => {
  const order = orders.get(String(license.order_id));
  return [
    license.key,
    license.status,
    license.user_email,
    license.user_name,
    order?.first_order_item?.product_name,
    order?.first_order_item?.variant_name,
    order?.order_number,
    order?.total_formatted,
    order?.status,
    license.created_at,
  ];
});
fs.writeFileSync(
  path.join(outDir, "licenses.csv"),
  [columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n"
);

const ordersWithoutKey = data.orders.length - new Set(
  data["license-keys"].map(({ attributes }) => String(attributes.order_id))
).size;
console.log(`\nSaved to ${outDir}`);
console.log(`licenses.csv: ${rows.length} keys. Orders without a key: ${ordersWithoutKey}.`);
