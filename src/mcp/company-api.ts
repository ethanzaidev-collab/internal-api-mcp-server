import type { Credit, Customer, Invoice, Note, Order, Region, SalesGroup, SalesReport } from "../company-api/types.ts";
import { NO_TRACING, type Tracer } from "../shared/tracing.ts";

export interface Page<T> {
  items: T[];
  total: number;
}
type Regional = { region: readonly Region[]; limit: number; offset: number };

export interface CompanyApi {
  listCustomers(query: Regional & { q?: string; status?: Customer["status"] }): Promise<Page<Customer>>;
  getCustomer(id: string): Promise<Customer | null>;
  listCustomerNotes(customerId: string, limit: number): Promise<Page<Note>>;
  listOrders(
    query: Regional & { customer_id?: string; status?: Order["status"]; placed_from?: string; placed_to?: string },
  ): Promise<Page<Order>>;
  getOrder(id: string): Promise<Order | null>;
  listOrderCredits(orderId: string): Promise<Page<Credit>>;
  listInvoices(
    query: Regional & { customer_id?: string; order_id?: string; status?: Invoice["status"] },
  ): Promise<Page<Invoice>>;
  getSalesReport(query: { region: Region; from: string; to: string; group_by: SalesGroup }): Promise<SalesReport>;
  createCustomerNote(customerId: string, note: { text: string; author: string }, key: string): Promise<Note>;
  createOrderCredit(
    orderId: string,
    credit: { amount_cents: number; reason: string; issued_by: string; if_credited_cents: number },
    key: string,
  ): Promise<Credit>;
}

/** The company API understood a change and said no. Trying again would not help. */
export class ChangeRefused extends Error {}

type Query = Record<string, string | number | readonly string[] | undefined>;

/**
 * Client for the company API. It is built from a URL and the service credential and has no parameter for a person's
 * token, so there is no way for a caller to send one upstream.
 */
export function createCompanyApiClient(
  baseUrl: string,
  serviceKey: string,
  { timeoutMs = 10_000, tracer = NO_TRACING }: { timeoutMs?: number; tracer?: Tracer } = {},
): CompanyApi {
  const send = (url: URL, init: RequestInit = {}) =>
    tracer.span(`company API ${init.method ?? "GET"}`, "client", async (describe) => {
      const traceparent = tracer.traceparent();
      const response = await fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          authorization: `Bearer ${serviceKey}`,
          accept: "application/json",
          ...(traceparent && { traceparent }),
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The path names a record. The log of calls says which one; a trace does not have to.
      describe({ "http.response.status_code": response.status }, response.status >= 500);
      return response;
    });

  async function get<T>(path: string, query: Query = {}): Promise<T | null> {
    const url = new URL(path, baseUrl);
    for (const [name, value] of Object.entries(query)) {
      for (const item of [value].flat()) if (item !== undefined) url.searchParams.append(name, String(item));
    }
    const response = await send(url);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Company API answered ${response.status} for GET ${path}`);
    return (await response.json()) as T;
  }
  async function must<T>(path: string, query: Query = {}): Promise<T> {
    const result = await get<T>(path, query);
    if (!result) throw new Error(`Company API answered 404 for GET ${path}`);
    return result;
  }
  const page = <T>(path: string, query: Query): Promise<Page<T>> => {
    // Leaving out the region filter means "all regions" upstream, so an empty list must never get that far.
    if (![query.region].flat().length) throw new Error("No regions to ask for");
    return must<Page<T>>(path, query);
  };
  async function post<T>(path: string, body: object, key: string): Promise<T> {
    const response = await send(new URL(path, baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as T;
    // Only answers that will be the same next time are final. After anything else, the change may have happened.
    if ([400, 404, 409, 422].includes(response.status)) {
      const { error } = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ChangeRefused(error ?? `Refused with status ${response.status}`);
    }
    throw new Error(`Company API answered ${response.status} for POST ${path}`);
  }
  const id = encodeURIComponent;
  return {
    listCustomers: (query) => page("/customers", query),
    getCustomer: (customer) => get(`/customers/${id(customer)}`),
    listCustomerNotes: (customer, limit) => must(`/customers/${id(customer)}/notes`, { limit }),
    listOrders: (query) => page("/orders", query),
    getOrder: (order) => get(`/orders/${id(order)}`),
    listOrderCredits: (order) => must(`/orders/${id(order)}/credits`),
    listInvoices: (query) => page("/invoices", query),
    getSalesReport: (query) => must("/reports/sales", query),
    createCustomerNote: (customer, note, key) => post(`/customers/${id(customer)}/notes`, note, key),
    createOrderCredit: (order, credit, key) => post(`/orders/${id(order)}/credits`, credit, key),
  };
}
