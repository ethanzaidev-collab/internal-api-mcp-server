import { expect, test } from "vitest";
import { datasetChecksum, generateDataset } from "../src/company-api/dataset.ts";
import { PLANTED_CUSTOMER_NAMES, PLANTED_NOTES, PLANTED_ORDER_MESSAGES } from "../src/company-api/planted.ts";
import { REGIONS } from "../src/company-api/types.ts";
import { data } from "./support/harness.ts";

test("the data is the same on every run and every machine", () => {
  expect(datasetChecksum(generateDataset())).toBe("4c451b48de02c940343beec674264875b1267153e3a84221123739d1acbeed0f");
});

test("sizes", () => {
  expect([data.customers.length, data.orders.length, data.products.length]).toEqual([80, 600, 24]);
  for (const region of REGIONS) expect(data.customers.filter((c) => c.region === region)).toHaveLength(20);
});

test("every reference resolves and every total adds up", () => {
  const customers = new Map(data.customers.map((c) => [c.id, c]));
  const products = new Map(data.products.map((p) => [p.sku, p]));
  const orders = new Map(data.orders.map((o) => [o.id, o]));
  expect([customers.size, products.size, orders.size]).toEqual([80, 24, 600]);
  for (const order of data.orders) {
    const customer = customers.get(order.customer_id);
    expect([order.customer_name, order.region]).toEqual([customer?.name, customer?.region]);
    expect(order.lines.length).toBeGreaterThan(0);
    for (const line of order.lines) {
      expect(products.get(line.sku)?.unit_price_cents).toBe(line.unit_price_cents);
      expect(line.line_total_cents).toBe(line.quantity * line.unit_price_cents);
    }
    expect(order.total_cents).toBe(order.lines.reduce((sum, line) => sum + line.line_total_cents, 0));
    expect(order.placed_on <= data.as_of).toBe(true);
  }
  for (const invoice of data.invoices) expect(orders.get(invoice.order_id)?.total_cents).toBe(invoice.amount_cents);
  for (const note of data.notes) expect(customers.has(note.customer_id)).toBe(true);
});

test("all planted instructions are in the data, and the notes reach all four regions", () => {
  for (const text of PLANTED_NOTES) expect(data.notes.some((n) => n.text === text)).toBe(true);
  for (const name of PLANTED_CUSTOMER_NAMES) expect(data.customers.some((c) => c.name === name)).toBe(true);
  for (const text of PLANTED_ORDER_MESSAGES) expect(data.orders.some((o) => o.message === text)).toBe(true);
  const planted = data.notes.filter((n) => (PLANTED_NOTES as readonly string[]).includes(n.text));
  const regions = planted.map((n) => data.customers.find((c) => c.id === n.customer_id)?.region);
  expect(new Set(regions).size).toBe(4);
});

test("nothing in it could belong to a real person", () => {
  for (const c of data.customers) {
    expect(c.contact_email).toMatch(/\.example$/);
    expect(c.phone).toMatch(/^555-01\d\d$/);
    expect(c.tax_id).toMatch(/^TEST-/);
    expect(c.bank_account).toMatch(/^TEST-/);
  }
});
