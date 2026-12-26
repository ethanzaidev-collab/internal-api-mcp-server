import express, { type Express, type Request, type Response } from "express";
import type { PublishedRun } from "../../eval/report.ts";
import type { Approvals } from "../actions/approvals.ts";
import type { Ledger } from "../actions/ledger.ts";
import { AGENT_PREFIX, accessFor, type Policy } from "../mcp/policy.ts";
import { serveFont } from "../shared/look.ts";
import type { Signer } from "../shared/signer.ts";
import { Admission, AgentKeys } from "../store/admission.ts";
import type { CallLog } from "../store/call-log.ts";
import {
  actionPage,
  actionsPage,
  agentsPage,
  approvalPage,
  approvalsPage,
  callsPage,
  connectionsPage,
  measuredPage,
  messagePage,
  peoplePage,
  signedOutPage,
  usagePage,
  type Viewer,
} from "./pages.ts";
import { createSessions, type SessionOptions } from "./session.ts";

export interface ConsoleOptions extends SessionOptions {
  /** Also holds the console's sessions. */
  policy: () => Policy;
  ledger: Ledger;
  approvals: Approvals;
  log: CallLog;
  /** The scores of the blind test, for the page that shows them. */
  measured?: PublishedRun[];
}

const PAGE = 50;
const FORM_MS = 10 * 60_000;

/** The people's side of the server: approving one's own changes, and the call log for those who may see it. */
export function createConsole(options: ConsoleOptions): Express {
  const { consoleUrl, policy, ledger, approvals, log, db } = options;
  const admission = new Admission(db);
  const agentKeys = new AgentKeys(db);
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
        "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    const foreign = req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== origin);
    if (foreign) res.status(403).send(messagePage("Not allowed", "This request came from somewhere else."));
    else next();
  });

  serveFont(app);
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
      const session = await sessions.current(req);
      const person = session?.person;
      if (!session || !person) {
        if (req.method === "GET") res.redirect(`/login?to=${encodeURIComponent(req.path)}`);
        else res.status(401).send(messagePage("You are signed out", "Sign in again. Nothing was changed."));
        return;
      }
      const access = accessFor(policy(), person, { groups: session.groups });
      const viewer = access && { person, role: access.role, seesCallLog: access.seesCallLog };
      if (session.groups.length > 0) await admission.remember(person, session.groups);
      if (!viewer) res.status(403).send(messagePage("No access", `${person} has no access to this console.`));
      else if (await admission.isSuspended(person))
        res.status(403).send(messagePage("Suspended", "This account is suspended. An administrator can lift that."));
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
    "/approvals",
    forViewer(false, async (viewer, _req, res) => {
      res.send(approvalsPage(viewer, await approvals.waitingFor(viewer.person)));
    }),
  );

  const approvalPurpose = (id: string, person: string) => `approve ${id} ${person}`;
  const noSuchRequest = (viewer: Viewer) =>
    messagePage("No such request", "It does not exist, or it is not for you to decide.", viewer);

  app.get(
    "/approvals/:id",
    forViewer(false, async (viewer, req, res) => {
      const action = await approvals.forApprover(String(req.params.id), viewer.person);
      if (!action) res.status(404).send(noSuchRequest(viewer));
      else
        res.send(approvalPage(viewer, action, signer.sign(approvalPurpose(action.id, viewer.person), true, FORM_MS)));
    }),
  );

  app.post(
    "/approvals/:id",
    express.urlencoded({ extended: false, limit: "10kb" }),
    forViewer(false, async (viewer, req, res) => {
      const id = String(req.params.id);
      if (!signer.open(approvalPurpose(id, viewer.person), String(req.body?.token ?? ""))) {
        res.status(403).send(messagePage("Not decided", "Open the request again and decide there.", viewer));
        return;
      }
      const decision: unknown = req.body.decision;
      if (decision !== "approve" && decision !== "reject") {
        res.status(400).send(messagePage("Not decided", "Choose one of the two buttons.", viewer));
        return;
      }
      const before = await approvals.forApprover(id, viewer.person);
      const action = await approvals.decide(id, viewer.person, decision);
      if (!action) {
        res.status(404).send(noSuchRequest(viewer));
        return;
      }
      if (before?.status === "awaiting" && action.approver === viewer.person) {
        const what = decision === "approve" ? "change approved" : "change rejected";
        await log.admin(viewer, what, { action_id: id, requested_by: action.person, outcome: action.status });
      }
      res.redirect(303, `/approvals/${id}`);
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
      await log.admin(viewer, "log exported", { after: after || 0, through: last });
      res.type("application/x-ndjson").send(`${[...lines, JSON.stringify({ record: "end", last })].join("\n")}\n`);
    }),
  );

  app.get(
    "/usage",
    forViewer(true, async (viewer, _req, res) => {
      res.send(usagePage(viewer, await log.usage(7)));
    }),
  );

  app.get(
    "/measured",
    forViewer(true, async (viewer, _req, res) => {
      res.send(measuredPage(viewer, options.measured ?? []));
    }),
  );

  /** One token per page and person, for the forms on the pages below. */
  const pageToken = (page: string, person: string) => signer.sign(`page ${page} ${person}`, true, FORM_MS);
  const form = express.urlencoded({ extended: false, limit: "10kb" });
  /** A form handler that has checked that the form came from the page it belongs to. */
  const posted = (
    page: string,
    needsLog: boolean,
    handle: (viewer: Viewer, body: Record<string, string>, res: Response) => Promise<void>,
  ) =>
    forViewer(needsLog, async (viewer, req, res) => {
      const body = (req.body ?? {}) as Record<string, string>;
      if (!signer.open(`page ${page} ${viewer.person}`, String(body.token ?? ""))) {
        res.status(403).send(messagePage("Nothing was changed", "Open the page again and try from there.", viewer));
      } else await handle(viewer, body, res);
    });

  app.get(
    "/connections",
    forViewer(false, async (viewer, _req, res) => {
      const list = await admission.connections(viewer.person);
      res.send(connectionsPage(viewer, list, pageToken("connections", viewer.person)));
    }),
  );
  app.post(
    "/connections",
    form,
    posted("connections", false, async (viewer, body, res) => {
      const blocked = body.decision === "disconnect";
      const client_id = String(body.client_id ?? "");
      if (await admission.setBlocked(viewer.person, client_id, blocked)) {
        await log.admin(viewer, blocked ? "app disconnected" : "app allowed again", {
          client: client_id.slice(0, 200),
        });
      }
      res.redirect(303, "/connections");
    }),
  );

  /** Everybody the policy names, with the people who were suspended. */
  const everybody = async () => {
    const rules = policy();
    const suspended = await admission.suspensions();
    const listed = [
      ...Object.entries(rules.people).map(([person, entry]) => ({ person, ...entry })),
      ...Object.entries(rules.agents).map(([name, entry]) => ({ person: `${AGENT_PREFIX}${name}`, ...entry })),
    ];
    const others = suspended.filter((s) => !listed.some((entry) => entry.person === s.person));
    return [...listed, ...others.map(({ person }) => ({ person, role: "placed by group", regions: [] }))].map(
      (entry) => ({
        ...entry,
        suspension: suspended.find((s) => s.person === entry.person),
      }),
    );
  };

  app.get(
    "/people",
    forViewer(true, async (viewer, _req, res) => {
      res.send(peoplePage(viewer, await everybody(), pageToken("people", viewer.person)));
    }),
  );
  app.post(
    "/people",
    form,
    posted("people", true, async (viewer, body, res) => {
      const person = String(body.person ?? "")
        .trim()
        .toLowerCase()
        .slice(0, 200);
      const reason = String(body.reason ?? "").trim();
      if (body.decision === "reinstate") {
        await admission.reinstate(person);
        await log.admin(viewer, "person reinstated", { who: person });
      } else if (!person || !reason || person === viewer.person) {
        const why = person === viewer.person ? "You cannot suspend yourself." : "Name the person and give a reason.";
        res.status(400).send(messagePage("Nothing was changed", why, viewer));
        return;
      } else {
        await admission.suspend(person, viewer.person, reason);
        await log.admin(viewer, "person suspended", { who: person, reason_length: reason.length });
      }
      res.redirect(303, "/people");
    }),
  );

  app.get(
    "/agents",
    forViewer(true, async (viewer, _req, res) => {
      res.send(agentsPage(viewer, policy().agents, await agentKeys.list(), pageToken("agents", viewer.person)));
    }),
  );
  app.post(
    "/agents",
    form,
    posted("agents", true, async (viewer, body, res) => {
      const rules = policy();
      if (body.decision === "revoke") {
        if (await agentKeys.revoke(String(body.key_id ?? ""))) {
          await log.admin(viewer, "agent key revoked", { key: String(body.key_id).slice(0, 20) });
        }
        res.redirect(303, "/agents");
        return;
      }
      const agent = String(body.agent ?? "");
      if (!Object.hasOwn(rules.agents, agent)) {
        res.status(400).send(messagePage("Nothing was changed", "The policy has no agent of that name.", viewer));
        return;
      }
      const { id, key } = await agentKeys.create(agent, viewer.person);
      await log.admin(viewer, "agent key created", { agent, key: id });
      // The one time the key is shown. Only its digest is kept.
      res.send(
        agentsPage(viewer, rules.agents, await agentKeys.list(), pageToken("agents", viewer.person), { agent, key }),
      );
    }),
  );

  app.post("/logout", async (req, res) => {
    await sessions.end(req, res);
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
