import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/** Which apps may sign people in here. Without this, anybody on the network could register one. */
export interface ClientRules {
  /**
   * Where a sign-in may send the person back to. An entry without a port stands for every port on that host, which
   * is how apps on the person's own machine are reached.
   */
  redirects: string[];
  /**
   * Hosts whose client ID metadata documents are fetched: the newer way for an app to say who it is, in place of
   * registering. "*" is every host on the public internet. Empty switches the feature off.
   */
  metadata_document_hosts: string[];
}

/** Apps on the person's own machine, however they got their client id. */
export const LOCAL_CLIENTS: ClientRules = {
  redirects: ["http://127.0.0.1", "http://localhost", "http://[::1]"],
  metadata_document_hosts: ["*"],
};

export function redirectAllowed(rules: ClientRules, redirect: string): boolean {
  const to = URL.parse(redirect);
  if (!to || to.username || to.password) return false;
  return rules.redirects.some((entry) => {
    const allowed = URL.parse(entry);
    if (!allowed || allowed.protocol !== to.protocol || allowed.hostname !== to.hostname) return false;
    if (allowed.port && allowed.port !== to.port) return false;
    const path = allowed.pathname === "/" ? "" : allowed.pathname;
    return to.pathname === path || to.pathname.startsWith(`${path}/`) || path === "";
  });
}

/**
 * Addresses that only make sense from inside: this machine, private networks, link-local, and their IPv6 forms. Two
 * lists, because a list with IPv6 rules for "IPv4 written as IPv6" would match every IPv4 address.
 */
const INSIDE = new BlockList();
const INSIDE6 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
] as const) {
  INSIDE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
] as const) {
  INSIDE6.addSubnet(net, bits, "ipv6");
}
const isInside = (address: string) =>
  isIP(address) === 6 ? INSIDE6.check(address, "ipv6") : INSIDE.check(address, "ipv4");

/**
 * Whether a metadata document may be fetched. The address comes from whoever starts a sign-in, so fetching it must
 * not become a way to make this service call something on the inside of the network.
 */
export async function metadataDocumentAllowed(
  rules: ClientRules,
  clientId: string,
  resolve: (host: string) => Promise<string[]> = async (host) =>
    (await lookup(host, { all: true })).map((a) => a.address),
): Promise<boolean> {
  const url = URL.parse(clientId);
  if (url?.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!rules.metadata_document_hosts.includes("*") && !rules.metadata_document_hosts.includes(host)) return false;
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  return addresses.length > 0 && !addresses.some(isInside);
}
