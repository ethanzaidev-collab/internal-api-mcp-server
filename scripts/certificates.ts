import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Makes a certificate authority of its own and one certificate for this machine and the names that the containers
 * give each other. For trying HTTPS locally: a real deployment gets its certificates from wherever the company
 * gets them. Needs the openssl command.
 */
export function makeCertificates(dir: string) {
  mkdirSync(dir, { recursive: true });
  const file = (name: string) => join(dir, name);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  // biome-ignore format: one option per pair
  openssl("req", "-x509", ...key, "-keyout", file("ca-key.pem"), "-out", file("ca.pem"), "-days", "365",
    "-subj", "/CN=Brindlecask demo CA", "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign");
  openssl("req", ...key, "-keyout", file("server-key.pem"), "-out", file("server.csr"), "-subj", "/CN=127.0.0.1");
  const names = "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:proxy,DNS:login,DNS:console";
  writeFileSync(file("server.ext"), `${names}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
  // biome-ignore format: one option per pair
  openssl("x509", "-req", "-in", file("server.csr"), "-CA", file("ca.pem"), "-CAkey", file("ca-key.pem"),
    "-CAcreateserial", "-out", file("server.pem"), "-days", "365", "-extfile", file("server.ext"));
  // Whoever trusts this authority trusts everything its key signs, so the key does not outlive this one certificate.
  for (const name of ["ca-key.pem", "ca.srl", "server.csr", "server.ext"]) rmSync(file(name), { force: true });
  chmodSync(file("server-key.pem"), 0o600);
  return { ca: file("ca.pem"), cert: file("server.pem"), key: file("server-key.pem") };
}
