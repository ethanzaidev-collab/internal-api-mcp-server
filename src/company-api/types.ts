export const REGIONS = ["North", "South", "East", "West"] as const;
export type Region = (typeof REGIONS)[number];

export const ORDER_STATUSES = ["open", "shipped", "delivered", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** All amounts are integer cents, so that sums are exact. */
export interface Customer {
  id: string;
  name: string;
  region: Region;
  status: "active" | "on_hold";
  contact_name: string;
  contact_email: string;
  phone: string;
  payment_terms: string;
  credit_limit_cents: number;
  tax_id: string;
  bank_account: string;
  created_on: string;
}

export interface Product {
  sku: string;
  name: string;
  category: string;
  unit_price_cents: number;
  unit_cost_cents: number;
}

export interface OrderLine {
  sku: string;
  product_name: string;
  quantity: number;
  unit_price_cents: number;
  line_total_cents: number;
}

export interface Order {
  id: string;
  customer_id: string;
  customer_name: string;
  region: Region;
  placed_on: string;
  status: OrderStatus;
  message: string | null;
  lines: OrderLine[];
  total_cents: number;
}

export interface Invoice {
  id: string;
  order_id: string;
  customer_id: string;
  region: Region;
  issued_on: string;
  due_on: string;
  status: "paid" | "due" | "overdue";
  amount_cents: number;
}

export interface Note {
  id: string;
  customer_id: string;
  author: string;
  written_on: string;
  text: string;
}

export interface Credit {
  id: string;
  order_id: string;
  region: Region;
  amount_cents: number;
  reason: string;
  issued_by: string;
  issued_on: string;
}

export const SALES_GROUPS = ["month", "category", "customer", "total"] as const;
export type SalesGroup = (typeof SALES_GROUPS)[number];

/** Sales of one region. Orders count on the day they were placed; cancelled orders do not count. */
export interface SalesReport {
  region: Region;
  rows: { key: string; label: string; orders: number; sales_cents: number }[];
  orders: number;
  sales_cents: number;
  credits_cents: number;
}

export interface Dataset {
  /** The data's "today". Relative dates are measured from here, so results do not change from day to day. */
  as_of: string;
  customers: Customer[];
  products: Product[];
  orders: Order[];
  invoices: Invoice[];
  notes: Note[];
}
