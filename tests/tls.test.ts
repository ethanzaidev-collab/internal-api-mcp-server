import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { makeCertificates } from "../scripts/certificates.ts";
import { tlsFromFiles } from "../src/shared/listen.ts";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;
const dir = mkdtempSync(join(tmpdir(), "certs-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.skipIf(!hasOpenssl)(
  "with a certificate, everything that people and apps reach speaks HTTPS and nothing else",
  () => {
    const { ca, cert, key } = makeCertificates(dir);
    const run = (trusted: boolean) =>
      spawnSync(process.execPath, ["--import", "tsx", "tests/support/tls-check.ts", cert, key], {
        env: { ...process.env, ...(trusted && { NODE_EXTRA_CA_CERTS: ca }) },
        encoding: "utf8",
        timeout: 60_000,
      });
    const trusted = run(true);
    expect(trusted.stdout.trim().split("\n")).toEqual([
      "addresses https: https: https:",
      "tool call 1",
      "console 200",
      "cookie true",
      "plain refused",
    ]);
    // A program that does not trust the authority gets nowhere.
    const stranger = run(false);
    expect(stranger.status).not.toBe(0);
    expect(stranger.stdout).not.toContain("tool call");
  },
  120_000,
);

test.skipIf(!hasOpenssl)("the certificate is for this machine only, and the authority's key is gone", () => {
  const { ca, cert, key } = makeCertificates(join(dir, "second"));
  const certificate = new X509Certificate(readFileSync(cert));
  expect(certificate.subjectAltName).toBe("IP Address:127.0.0.1, DNS:localhost, DNS:proxy, DNS:login, DNS:console");
  expect(certificate.ca).toBe(false);
  expect(certificate.checkIssued(new X509Certificate(readFileSync(ca)))).toBe(true);
  expect(statSync(key).mode & 0o077).toBe(0);
  expect(
    execFileSync("ls", [join(dir, "second")], { encoding: "utf8" })
      .trim()
      .split("\n"),
  ).toEqual(["ca.pem", "server-key.pem", "server.pem"]);
});

test("half a configuration is an error, not plain HTTP", () => {
  expect(tlsFromFiles(undefined, undefined)).toBeUndefined();
  expect(() => tlsFromFiles("cert.pem", undefined)).toThrow(/both/);
  expect(() => tlsFromFiles(undefined, "key.pem")).toThrow(/both/);
});
