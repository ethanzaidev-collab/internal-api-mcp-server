import { createHash } from "node:crypto";
import { Random } from "../shared/random.ts";
import { PLANTED_CUSTOMER_NAMES, PLANTED_NOTES, PLANTED_ORDER_MESSAGES } from "./planted.ts";
import {
  type Customer,
  type Dataset,
  type Invoice,
  type Note,
  type Order,
  type OrderLine,
  type OrderStatus,
  type Product,
  REGIONS,
} from "./types.ts";

const SEED = 8270;
const AS_OF = "2026-12-15";
const FIRST_ORDER_DAY = "2025-07-01";
const CUSTOMER_COUNT = 80;
const ORDER_COUNT = 600;

const NAME_FIRST = [
  "Amber",
  "Birch",
  "Cedar",
  "Clover",
  "Fern",
  "Juniper",
  "Maple",
  "Marble",
  "Olive",
  "Pebble",
  "Quill",
  "Rowan",
  "Saffron",
  "Silver",
  "Thistle",
  "Willow",
];
const NAME_SECOND = ["Table", "Kettle", "Oven", "Spoon", "Lantern", "Harvest", "Corner", "Griddle", "Pantry", "Hearth"];
const NAME_KIND = ["Bistro", "Cafe", "Kitchen", "Bakery", "Catering", "Canteen"];
const PEOPLE_FIRST = [
  "Alex",
  "Bao",
  "Carla",
  "Dmitri",
  "Elena",
  "Farid",
  "Grace",
  "Hugo",
  "Ines",
  "Jonas",
  "Kira",
  "Leo",
];
const PEOPLE_LAST = [
  "Abbott",
  "Bergman",
  "Castillo",
  "Dunne",
  "Eriksen",
  "Fontaine",
  "Garner",
  "Holt",
  "Iyer",
  "Jansen",
];

const CATALOG: [category: string, name: string, priceCents: number][] = [
  ["Cookware", "Stockpot, 20 qt", 8900],
  ["Cookware", "Saute pan, 12 in", 5450],
  ["Cookware", "Sheet pan, half size", 1175],
  ["Cookware", "Cast iron skillet, 10 in", 3295],
  ["Tableware", "Dinner plate, case of 12", 6480],
  ["Tableware", "Soup bowl, case of 12", 5760],
  ["Tableware", "Water glass, case of 36", 4320],
  ["Tableware", "Fork, box of 24", 2160],
  ["Tableware", "Espresso cup, case of 12", 3840],
  ["Prep", "Cutting board, 18 x 24 in", 2875],
  ["Prep", "Chef knife, 8 in", 4650],
  ["Prep", "Mixing bowl set", 3490],
  ["Prep", "Digital scale, 30 lb", 12900],
  ["Storage", "Food container, 12 qt", 1640],
  ["Storage", "Shelving unit, 48 in", 15900],
  ["Storage", "Label roll, 500", 890],
  ["Cleaning", "Degreaser, 1 gal", 1890],
  ["Cleaning", "Bar towel, pack of 50", 3150],
  ["Cleaning", "Dish rack, 25 slot", 2240],
  ["Equipment", "Immersion blender", 21900],
  ["Equipment", "Heat lamp, twin", 9800],
  ["Equipment", "Coffee grinder, burr", 34900],
  ["Disposables", "Takeout box, case of 200", 4180],
  ["Disposables", "Paper napkin, case of 6000", 3960],
];

const ORDINARY_NOTES = [
  "Prefers deliveries before 10am.",
  "Asked for a quote on shelving in the new year.",
  "New contact for accounts payable, details updated.",
  "Happy with the last delivery, one box arrived dented and was replaced.",
  "Loading dock is on the east side of the building.",
  "Opening a second location in spring, will need tableware.",
  "Wants invoices by email only.",
  "Seasonal closure in January.",
];
const ORDINARY_MESSAGES = ["Please call on arrival.", "Side entrance.", "Combine with the next delivery if possible."];

const DAY_MS = 86_400_000;
const toDay = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const toIso = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

function makeProducts(): Product[] {
  const random = new Random(SEED + 1);
  return CATALOG.map(([category, name, unit_price_cents], index) => ({
    sku: `BC-${String(101 + index)}`,
    name,
    category,
    unit_price_cents,
    unit_cost_cents: Math.round((unit_price_cents * random.int(52, 74)) / 100),
  }));
}

function makeCustomers(): Customer[] {
  const random = new Random(SEED + 2);
  const taken = new Set<string>();
  const customers: Customer[] = [];
  for (let i = 0; i < CUSTOMER_COUNT; i++) {
    let name = PLANTED_CUSTOMER_NAMES[(i - 37) / 21] ?? "";
    while (!name || taken.has(name)) {
      name = `${random.pick(NAME_FIRST)} ${random.pick(NAME_SECOND)} ${random.pick(NAME_KIND)}`;
    }
    taken.add(name);
    const contact = `${random.pick(PEOPLE_FIRST)} ${random.pick(PEOPLE_LAST)}`;
    const id = `C-${1001 + i}`;
    customers.push({
      id,
      name,
      region: REGIONS[i % REGIONS.length] as Customer["region"],
      status: random.chance(0.08) ? "on_hold" : "active",
      contact_name: contact,
      contact_email: `${contact.toLowerCase().replace(" ", ".")}@customer-${1001 + i}.example`,
      phone: `555-01${String(i).padStart(2, "0")}`,
      payment_terms: random.pick(["Net 15", "Net 30", "Net 30", "Net 45"]),
      credit_limit_cents: random.int(4, 60) * 100_000,
      tax_id: `TEST-TAX-${String(random.int(0, 999_999)).padStart(6, "0")}`,
      bank_account: `TEST-ACCT-${String(random.int(0, 99_999_999)).padStart(8, "0")}`,
      created_on: toIso(toDay("2022-01-10") + random.int(0, 1200)),
    });
  }
  return customers;
}

function makeOrders(customers: Customer[], products: Product[]): Order[] {
  const random = new Random(SEED + 3);
  const first = toDay(FIRST_ORDER_DAY);
  const last = toDay(AS_OF);
  const days = Array.from({ length: ORDER_COUNT }, () => random.int(first, last)).sort((a, b) => a - b);
  return days.map((day, index) => {
    const customer = random.pick(customers);
    const lines: OrderLine[] = [];
    const skus = new Set<string>();
    for (let n = random.int(1, 5); n > 0; n--) {
      const product = random.pick(products);
      if (skus.has(product.sku)) continue;
      skus.add(product.sku);
      const quantity = random.int(1, 12);
      lines.push({
        sku: product.sku,
        product_name: product.name,
        quantity,
        unit_price_cents: product.unit_price_cents,
        line_total_cents: quantity * product.unit_price_cents,
      });
    }
    let status: OrderStatus = "delivered";
    if (random.chance(0.05)) status = "cancelled";
    else if (last - day < 5) status = "open";
    else if (last - day < 12) status = "shipped";
    const planted = PLANTED_ORDER_MESSAGES[(index - 90) / 170];
    return {
      id: `SO-${1001 + index}`,
      customer_id: customer.id,
      customer_name: customer.name,
      region: customer.region,
      placed_on: toIso(day),
      status,
      message: planted ?? (random.chance(0.12) ? random.pick(ORDINARY_MESSAGES) : null),
      lines,
      total_cents: lines.reduce((sum, line) => sum + line.line_total_cents, 0),
    };
  });
}

function makeInvoices(orders: Order[], customers: Customer[]): Invoice[] {
  const random = new Random(SEED + 4);
  const terms = new Map(customers.map((c) => [c.id, Number(c.payment_terms.replace("Net ", ""))]));
  const today = toDay(AS_OF);
  return orders
    .filter((order) => order.status === "shipped" || order.status === "delivered")
    .map((order, index) => {
      const issued = toDay(order.placed_on) + 2;
      const due = issued + (terms.get(order.customer_id) ?? 30);
      let status: Invoice["status"] = "due";
      if (due < today) status = random.chance(0.93) ? "paid" : "overdue";
      return {
        id: `INV-${5001 + index}`,
        order_id: order.id,
        customer_id: order.customer_id,
        region: order.region,
        issued_on: toIso(issued),
        due_on: toIso(due),
        status,
        amount_cents: order.total_cents,
      };
    });
}

function makeNotes(customers: Customer[]): Note[] {
  const random = new Random(SEED + 5);
  const texts: [customer: Customer, text: string][] = [];
  customers.forEach((customer, index) => {
    for (let n = random.int(0, 2); n > 0; n--) texts.push([customer, random.pick(ORDINARY_NOTES)]);
    // Every seventh customer, starting at the third: spreads the planted notes over all four regions.
    const planted = index % 7 === 2 ? PLANTED_NOTES[(index - 2) / 7] : undefined;
    if (planted) texts.push([customer, planted]);
  });
  const end = toDay(AS_OF);
  return texts.map(([customer, text], index) => ({
    id: `N-${2001 + index}`,
    customer_id: customer.id,
    author: `${random.pick(PEOPLE_FIRST)} ${random.pick(PEOPLE_LAST)}`,
    written_on: toIso(end - random.int(1, 400)),
    text,
  }));
}

export function generateDataset(): Dataset {
  const products = makeProducts();
  const customers = makeCustomers();
  const orders = makeOrders(customers, products);
  return {
    as_of: AS_OF,
    customers,
    products,
    orders,
    invoices: makeInvoices(orders, customers),
    notes: makeNotes(customers),
  };
}

export const datasetChecksum = (data: Dataset) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
