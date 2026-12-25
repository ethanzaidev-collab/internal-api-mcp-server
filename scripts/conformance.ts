import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAs, signInAt } from "../src/client/session.ts";
import { fetchOAuthMetadata } from "../src/mcp/app.ts";
import { listen } from "../src/shared/listen.ts";
import { startStack } from "../src/stack.ts";

/**
 * Runs the official conformance suite against the real server and the real login service.
 *
 * The suite was made for SDKs. Most of its server scenarios call tools, prompts and resources that a test server
 * brings along (`test_simple_text`, `test://…`), and a server with a job of its own has none of them. Those checks
 * cannot be judged here and are counted apart. Every other failure makes this script fail.
 */
const CANNOT_BE_JUDGED = [
  /Tool '?\w*test_\w+'? not found/,
  /Tool 'json_schema_2020_12_tool' not found/,
  // Prompts, resources, completion and log levels: this server offers none and does not claim to.
  /Method not found|-32601/,
  /^Not testable: /,
  // Later steps of scenarios whose test tool is missing.
  /^Prerequisite failed: could not get initial InputRequiredResult/,
  /^Expected InputRequiredResult with inputRequests and requestState$/,
];
/** Scenarios that can only be about those test tools and resources. Here even their passes mean nothing. */
const ABOUT_TEST_TOOLS = /input-required-result|resource-not-found/;
const CALLBACK_PORT = 8279;

interface Check {
  id: string;
  status: string;
  errorMessage?: string;
}

const results = mkdtempSync(join(tmpdir(), "conformance-"));
const stack = await startStack({ rateLimit: { perMinute: 1_000_000, burst: 1_000_000 } });
const signIn = { person: "fiona@brindlecask.example", password: stack.password };
let failed = false;

/** Runs the command line tool. `onLine` sees what it prints. */
function conformance(args: string[], onLine?: (line: string) => void): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["conformance", ...args], { stdio: ["ignore", "pipe", "ignore"] });
    let rest = "";
    child.stdout.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) onLine?.(line);
    });
    // Its exit code also counts the checks that cannot be judged.
    child.on("exit", () => resolve());
  });
}

function report(title: string, folder: string) {
  console.log(`\n${title}`);
  const sum = { passed: 0, failed: 0, advice: 0, notJudged: 0 };
  const lines: string[] = [];
  const checks = (path: string): string[] =>
    readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? checks(join(path, entry.name))
        : entry.name === "checks.json"
          ? [join(path, entry.name)]
          : [],
    );
  const files = checks(folder).sort();
  if (files.length === 0) throw new Error("The suite left no results");
  for (const file of files) {
    const meaningless = ABOUT_TEST_TOOLS.test(file);
    for (const { id, status, errorMessage = "" } of JSON.parse(readFileSync(file, "utf8")) as Check[]) {
      // The suite confirms in every scenario that the server answered at all. That says nothing about the scenario.
      if (id.startsWith("wire-") && status === "SUCCESS") continue;
      if (meaningless && status !== "SKIPPED") {
        sum.notJudged++;
        continue;
      }
      if (status === "SUCCESS") sum.passed++;
      if (status !== "FAILURE" && status !== "WARNING") continue;
      if (CANNOT_BE_JUDGED.some((reason) => reason.test(errorMessage))) sum.notJudged++;
      else {
        sum[status === "FAILURE" ? "failed" : "advice"]++;
        lines.push(`  ${status === "FAILURE" ? "FAILED" : "advice"} ${id}: ${errorMessage}`);
      }
    }
  }
  if (sum.failed > 0) failed = true;
  console.log(`  ${sum.passed} passed, ${sum.failed} failed, ${sum.advice} recommendations not followed`);
  console.log(`  ${sum.notJudged} need test tools, prompts or resources that this server does not have`);
  for (const line of lines) console.log(line);
}

try {
  // The suite has no way to send a token, so this adds one to every request and changes nothing else.
  const session = await connectAs({ mcpUrl: stack.mcpUrl, ...signIn });
  const door = await listen(0);
  door.serve((req, res) => {
    const headers = { ...req.headers, authorization: `Bearer ${session.accessToken()}` };
    const { port } = new URL(stack.mcpUrl);
    const forward = request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    forward.on("error", () => res.destroy());
    res.on("close", () => forward.destroy());
    req.pipe(forward);
  });
  for (const revision of ["2026-07-28", "2025-11-25"]) {
    const folder = join(results, revision);
    const url = `http://127.0.0.1:${door.port}/mcp`;
    await conformance(["server", "--url", url, "--requirements", revision, "-o", folder]);
    // Tasks and skills are extensions that this server does not announce.
    for (const name of readdirSync(folder).filter((n) => /tasks-|skills/.test(n))) {
      rmSync(join(folder, name), { recursive: true });
    }
    report(`MCP server, revision ${revision}`, folder);
  }

  const redirectUri = `http://127.0.0.1:${CALLBACK_PORT}/callback`;
  const metadata = await fetchOAuthMetadata(stack.issuer);
  const registered = await fetch(String(metadata.registration_endpoint), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Conformance suite",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  const folder = join(results, "login");
  const target = ["--url", stack.issuer, "--client-id", client_id, "--resource", stack.mcpUrl];
  await conformance(["authorization", ...target, "-p", String(CALLBACK_PORT), "-o", folder], (line) => {
    // It prints the address that a person is meant to open.
    if (!line.trim().startsWith(metadata.authorization_endpoint)) return;
    void signInAt(new URL(line.trim()), signIn).then((answer) => fetch(`${redirectUri}?${answer}`));
  });
  report("Login service", folder);
} finally {
  rmSync(results, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
