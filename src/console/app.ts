import express, { type Express, type Request, type Response } from "express";
import type { Approvals } from "../actions/approvals.ts";
import type { Ledger } from "../actions/ledger.ts";
import { accessFor, type Policy } from "../mcp/policy.ts";
import type { Signer } from "../shared/signer.ts";
import type { CallLog } from "../store/call-log.ts";
import { actionPage, actionsPage, callsPage, messagePage, signedOutPage, usagePage, type Viewer } from "./pages.ts";
import { createSessions, type SessionOptions } from "./session.ts";

export interface ConsoleOptions extends SessionOptions {
  policy: () => Policy;
  ledger: Ledger;
  approvals: Approvals;
  log: CallLog;
}

const PAGE = 50;
const FORM_MS = 10 * 60_000;

/** The people's side of the server: approving one's own changes, and the call log for those who may see it. */
export function createConsole(options: ConsoleOptions): Express {
  const { consoleUrl, policy, ledger, approvals, log } = options;
  const signer: Signer = options.signer;
  const sessions = createSessions(options);
  const { host, origin } = new URL(consoleUrl);
  const app = express();
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      // Not "no-referrer": browsers then send "Origin: null" with this console's own forms, and the check below
      // could not tell them from a foreign site's.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    const foreign = req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== origin);
    if (foreign) res.status(403).send(messagePage("Not allowed", "This request came from somewhere else."));
    else next();
  });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/login", (req, res) => sessions.begin(req, res));
  app.get("/callback", async (req, res) => {
    const next = await sessions.complete(req, res).catch((err) => {
      console.error("console sign-in:", err);
      return null;
    });
    if (next) res.redirect(next);
    else res.status(400).send(messagePage("Sign-in did not work", "Start again from the start page."));
  });

  /** Runs a page for the signed-in person, with what the policy says about them right now. */
  const forViewer =
    (needsLog: boolean, handle: (viewer: Viewer, req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response) => {
      const person = sessions.person(req);
      if (!person) {
        if (req.method === "GET") res.redirect(`/login?to=${encodeURIComponent(req.path)}`);
        else res.status(401).send(messagePage("You are signed out", "Sign in again. Nothing was changed."));
        return;
      }
      const access = accessFor(policy(), person);
      const viewer = access && { person, seesCallLog: access.seesCallLog };
      if (!viewer) res.status(403).send(messagePage("No access", `${person} has no access to this console.`));
      else if (needsLog && !viewer.seesCallLog)
        res.status(403).send(messagePage("No access", "The call log is open to administrators only.", viewer));
      else await handle(viewer, req, res);
    };

  app.get(
    "/",
    forViewer(false, async (viewer, _req, res) => res.redirect(viewer.seesCallLog ? "/calls" : "/actions")),
  );

  app.get(
    "/actions",
    forViewer(false, async (viewer, _req, res) => {
      res.send(actionsPage(viewer, await ledger.recent(viewer.person)));
    }),
  );

  const formPurpose = (id: string, person: string) => `decide ${id} ${person}`;
  const noSuchAction = (viewer: Viewer) =>
    messagePage("No such change", "It does not exist, or it was prepared for somebody else.", viewer);

  app.get(
    "/actions/:id",
    forViewer(false, async (viewer, req, res) => {
      const action = await ledger.find(String(req.params.id), viewer.person);
      if (!action) res.status(404).send(noSuchAction(viewer));
      else res.send(actionPage(viewer, action, signer.sign(formPurpose(action.id, viewer.person), true, FORM_MS)));
    }),
  );

  app.post(
    "/actions/:id",
    express.urlencoded({ extended: false, limit: "10kb" }),
    forViewer(false, async (viewer, req, res) => {
      const id = String(req.params.id);
      // Proves that the decision comes from a page this console showed to this person for this very action.
      if (!signer.open(formPurpose(id, viewer.person), String(req.body?.token ?? ""))) {
        res.status(403).send(messagePage("Not decided", "Open the change again and decide there.", viewer));
        return;
      }
      const decision: unknown = req.body.decision;
      if (decision !== "approve" && decision !== "reject") {
        res.status(400).send(messagePage("Not decided", "Choose one of the two buttons.", viewer));
        return;
      }
      const action = await approvals[decision](id, viewer.person, "approval page");
      if (action) res.redirect(303, `/actions/${id}`);
      else res.status(404).send(noSuchAction(viewer));
    }),
  );

  app.get(
    "/calls",
    forViewer(true, async (viewer, req, res) => {
      const text = (name: string) => (typeof req.query[name] === "string" ? (req.query[name] as string) : undefined);
      const kind = text("kind") === "admin" ? "admin" : undefined;
      const filter = { outcome: text("outcome"), person: text("person"), kind };
      const before = Number(text("before"));
      const last = Number.isSafeInteger(before) && before > 0 && before < 2 ** 31 ? before : undefined;
      const calls = await log.list({ ...filter, before: last }, PAGE + 1);
      res.send(callsPage(viewer, calls.slice(0, PAGE), filter, calls.length > PAGE));
    }),
  );

  // The whole log from one record on, for copying into another system. The last line says where to go on.
  app.get(
    "/audit.jsonl",
    forViewer(true, async (viewer, req, res) => {
      const after = Number(req.query.after);
      const { lines, last } = await log.export(Number.isSafeInteger(after) && after > 0 ? after : 0);
      await log.admin({ person: viewer.person, role: "console" }, "log exported", { after: after || 0, through: last });
      res.type("application/x-ndjson").send(`${[...lines, JSON.stringify({ record: "end", last })].join("\n")}\n`);
    }),
  );

  app.get(
    "/usage",
    forViewer(true, async (viewer, _req, res) => {
      res.send(usagePage(viewer, await log.usage(7)));
    }),
  );

  app.post("/logout", (_req, res) => {
    sessions.end(res);
    res.send(signedOutPage());
  });

  app.use((_req, res) => {
    res.status(404).send(messagePage("Page not found", "There is nothing at this address."));
  });
  app.use(((err, _req, res, _next) => {
    console.error("console:", err);
    const advice = "If you were deciding on a change, open it again: it shows whether it was carried out.";
    res.status(500).send(messagePage("Something went wrong", advice));
  }) satisfies express.ErrorRequestHandler);
  return app;
}
