import type { Customer, Order, Region } from "../company-api/types.ts";

export interface Page<T> {
  items: T[];
  total: number;
}

export interface CompanyApi {
  listCustomers(query: {
    q?: string;
    region: readonly Region[];
    status?: Customer["status"];
    limit: number;
    offset: number;
  }): Promise<Page<Customer>>;
  getCustomer(id: string): Promise<Customer | null>;
  listOrders(query: {
    customer_id?: string;
    region: readonly Region[];
    status?: Order["status"];
    placed_from?: string;
    placed_to?: string;
    limit: number;
    offset: number;
  }): Promise<Page<Order>>;
}

type Query = Record<string, string | number | readonly string[] | undefined>;

/**
 * Client for the company API. It is built from a URL and the service credential and has no parameter for a person or
 * a token, so there is no way for a caller to send a user's token upstream.
 */
export function createCompanyApiClient(baseUrl: string, serviceKey: string, timeoutMs = 10_000): CompanyApi {
  async function get<T>(path: string, query: Query = {}): Promise<T | null> {
    const url = new URL(path, baseUrl);
    for (const [name, value] of Object.entries(query)) {
      for (const item of [value].flat()) if (item !== undefined) url.searchParams.append(name, String(item));
    }
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${serviceKey}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Company API answered ${response.status} for GET ${path}`);
    return (await response.json()) as T;
  }
  const page = async <T>(path: string, query: Query): Promise<Page<T>> => {
    // Leaving out the region filter means "all regions" upstream, so an empty list must never get that far.
    if (![query.region].flat().length) throw new Error("No regions to ask for");
    const result = await get<Page<T>>(path, query);
    if (!result) throw new Error(`Company API answered 404 for GET ${path}`);
    return result;
  };
  return {
    listCustomers: (query) => page("/customers", query),
    getCustomer: (id) => get(`/customers/${encodeURIComponent(id)}`),
    listOrders: (query) => page("/orders", query),
  };
}
