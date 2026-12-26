import { randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { systemPrompt } from "../client/prompt.ts";
import { serveFont } from "../shared/look.ts";
import { type Assistant, AssistantError, type ToolReply } from "./assistant.ts";
import { type AppRegistration, Connection, type Form } from "./connection.ts";
import { answerItem, callItem, chatPage, formItem, problemItem, questionItem, resentItem, startPage } from "./pages.ts";

export interface ChatOptions {
  /** This window's own address. */
  chatUrl: string;
  mcpUrl: string;
  /** Shown as a link, for approvals and the person's connected apps. */
  consoleUrl?: string;
  assistant: Assistant;
  /** The claim of the ID token that names the person. Default: "sub". */
  personClaim?: string;
  /** How long a confirmation form waits for the person. Shorter than the server keeps the prepared change. */
  formMs?: number;
}

interface Calling {
  id: string;
  name: string;
  input: Record<string, unknown>;
  asked?: boolean;
}

interface Item {
  id: string;
  html: string;
}

interface Session {
  /** Sent back with every request that does something, so that another site cannot ask in the person's name. */
  token: string;
  connection: Connection;
  signedIn: boolean;
  /** Everything shown so far, in order. A later entry with the same id replaces the earlier one on the page. */
  log: Item[];
  busy: boolean;
  memory: unknown[];
  forms: Map<string, (yes: boolean) => void>;
  /** Requests that carried a yes, by the form they answered, with what the server made of them. */
  answered: Map<
    string,
    { form: Form; request: { input: string | URL; init: RequestInit }; call: Calling; first: ToolReply }
  >;
  /** The form that the person said yes to during the call that is on its way. */
  yes?: { id: string; form: Form };
  waiting: Set<() => void>;
  /** The call that is on its way, so that the page can say that it waits for the person. */
  calling?: Calling;
  counter: number;
  touched: number;
}

const COOKIE = "chat_session";
const IDLE_MS = 60 * 60_000;
const MAX_SESSIONS = 200;
const LONG_POLL_MS = 20_000;

/**
 * A small chat window for trying the server with a model in front of it. It is an MCP client like any other: it
 * signs the person in at the login service, gets the tools that the server gives that person, and shows the server's
 * confirmation form when a tool wants to change something. Conversations are kept in memory, one per browser.
 */
export function createChat(options: ChatOptions): Express {
  const { chatUrl, mcpUrl, consoleUrl, assistant, formMs = 9 * 60_000 } = options;
  const { host, origin } = new URL(chatUrl);
  const secure = chatUrl.startsWith("https:");
  const registration: AppRegistration = {};
  const sessions = new Map<string, Session>();

  const drop = (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    for (const answer of session.forms.values()) answer(false);
    for (const wake of session.waiting) wake();
    void session.connection.close();
  };
  const current = (req: Request): [string, Session] | [] => {
    const id = (req.headers.cookie ?? "")
      .split("; ")
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1);
    const session = id ? sessions.get(id) : undefined;
    if (!id || !session) return [];
    if (session.touched < Date.now() - IDLE_MS) {
      drop(id);
      return [];
    }
    session.touched = Date.now();
    return [id, session];
  };
  const sameToken = (session: Session, presented: unknown) => {
    const given = Buffer.from(String(presented ?? ""));
    const expected = Buffer.from(session.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  function emit(session: Session, item: Item) {
    session.log.push(item);
    for (const wake of session.waiting) wake();
  }
  const nextId = (session: Session, kind: string) => `${kind}-${++session.counter}`;

  /** Puts the server's question in front of the person and waits for the click. */
  function askPerson(session: Session, form: Form): Promise<boolean> {
    const id = nextId(session, "form");
    const { calling } = session;
    if (calling) {
      calling.asked = true;
      emit(session, { id: calling.id, html: callItem({ ...calling, asking: true }) });
    }
    emit(session, { id, html: formItem(id, form, "open") });
    return new Promise((resolve) => {
      const settle = (state: "yes" | "no" | "lapsed") => {
        clearTimeout(timer);
        if (!session.forms.delete(id)) return;
        if (state === "yes") session.yes = { id, form };
        emit(session, { id, html: formItem(id, form, state) });
        resolve(state === "yes");
      };
      const timer = setTimeout(() => settle("lapsed"), formMs);
      session.forms.set(id, (yes) => settle(yes ? "yes" : "no"));
    });
  }

  async function turn(session: Session, question: string) {
    const { connection } = session;
    const { person } = connection;
    if (!person) return;
    session.busy = true;
    const id = nextId(session, "question");
    emit(session, { id, html: questionItem(id, question) });
    try {
      const answer = await assistant.answer({
        system: systemPrompt(person, connection.instructions),
        tools: connection.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        memory: session.memory,
        question,
        async call(name, input) {
          const call: Calling = { id: nextId(session, "call"), name, input };
          emit(session, { id: call.id, html: callItem(call) });
          session.calling = call;
          const started = performance.now();
          const reply = await connection.call(name, input);
          session.calling = undefined;
          const request = connection.takeAnswered();
          if (request && session.yes && !reply.isError) {
            // From here on the page offers to send this very request again.
            const { id, form } = session.yes;
            session.answered.set(id, { form, request, call, first: reply });
            emit(session, { id, html: formItem(id, form, "yes", true) });
          }
          session.yes = undefined;
          // With a form in between, the time is the person's, not the server's.
          const ms = call.asked ? undefined : Math.round(performance.now() - started);
          emit(session, { id: call.id, html: callItem({ ...call, reply, ms }) });
          return reply;
        },
      });
      const answerId = nextId(session, "answer");
      emit(session, {
        id: answerId,
        html: answerItem(answerId, answer || "The model gave no answer.", assistant.scripted),
      });
    } catch (err) {
      if (!(err instanceof AssistantError)) console.error("chat:", err);
      const text = err instanceof AssistantError ? err.message : "Something went wrong in this window. Ask again.";
      const problemId = nextId(session, "problem");
      emit(session, { id: problemId, html: problemItem(problemId, text) });
    } finally {
      session.busy = false;
      for (const wake of session.waiting) wake();
    }
  }

  const app = express();
  app.disable("x-powered-by");
  serveFont(app);
  app.use((req, res, next) => {
    const nonce = randomBytes(16).toString("base64");
    res.locals.nonce = nonce;
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    });
    const foreign = req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== origin);
    if (foreign) res.status(403).type("text").send("This request came from somewhere else.");
    else next();
  });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/", (req, res) => {
    const [, session] = current(req);
    const person = session?.signedIn ? session.connection.person : undefined;
    if (!session || !person) {
      res.send(startPage(assistant.label));
      return;
    }
    // The newest version of each piece, in the order in which the pieces first appeared.
    const latest = new Map<string, string>();
    for (const item of session.log) latest.set(item.id, item.html);
    const { tools } = session.connection;
    res.send(
      chatPage({
        person,
        tools,
        assistant,
        suggestions: assistant.suggestions(tools.map((tool) => tool.name)),
        items: [...latest.values()],
        seen: session.log.length,
        busy: session.busy,
        token: session.token,
        nonce: res.locals.nonce,
        consoleUrl,
      }),
    );
  });

  app.get("/signin", async (req, res) => {
    const [old] = current(req);
    if (old) drop(old);
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions].sort(([, a], [, b]) => a.touched - b.touched)[0];
      if (oldest) drop(oldest[0]);
    }
    const id = randomBytes(32).toString("base64url");
    const session: Session = {
      token: randomBytes(24).toString("base64url"),
      connection: new Connection({
        mcpUrl,
        appUrl: chatUrl,
        registration,
        personClaim: options.personClaim,
        onForm: (form) => askPerson(session, form),
      }),
      signedIn: false,
      log: [],
      busy: false,
      memory: [],
      forms: new Map(),
      answered: new Map(),
      waiting: new Set(),
      counter: 0,
      touched: Date.now(),
    };
    try {
      const authorizationUrl = await session.connection.begin();
      sessions.set(id, session);
      res.cookie(COOKIE, id, { httpOnly: true, sameSite: "lax", secure, path: "/" });
      res.redirect(authorizationUrl.href);
    } catch (err) {
      console.error("chat sign-in:", err);
      res
        .status(502)
        .send(
          startPage(assistant.label, "The server could not be reached. Check that it is running, then sign in again."),
        );
    }
  });

  app.get("/callback", async (req, res) => {
    const [id, session] = current(req);
    try {
      if (!id || !session || session.signedIn) throw new Error("No sign-in was started in this browser");
      await session.connection.complete(new URL(req.originalUrl, chatUrl).searchParams);
      session.signedIn = true;
      res.redirect("/");
    } catch (err) {
      console.error("chat sign-in:", err);
      if (id) drop(id);
      res.clearCookie(COOKIE, { path: "/" });
      res.status(400).send(startPage(assistant.label, "Signing in did not work, or was cancelled. Start again."));
    }
  });

  app.post("/signout", express.urlencoded({ extended: false, limit: "2kb" }), (req, res) => {
    const [id, session] = current(req);
    if (id && session && sameToken(session, req.body?.token)) {
      drop(id);
      res.clearCookie(COOKIE, { path: "/" });
    }
    res.redirect("/");
  });

  /** For the requests that the page's script makes: signed in, and with the page's token. */
  const forPage =
    (handle: (session: Session, req: Request, res: Response) => void) => (req: Request, res: Response) => {
      const [, session] = current(req);
      if (!session?.signedIn) res.status(401).json({ error: "Signed out" });
      else if (req.method !== "GET" && !sameToken(session, req.headers["x-chat-token"]))
        res.status(403).json({ error: "Reload the page" });
      else handle(session, req, res);
    };
  const body = express.json({ limit: "10kb" });

  app.post(
    "/ask",
    body,
    forPage((session, req, res) => {
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text || text.length > 2000) res.status(400).json({ error: "Ask something, in at most 2,000 characters" });
      else if (session.busy) res.status(409).json({ error: "The last question is still being answered" });
      else {
        void turn(session, text);
        res.status(202).json({ status: "asked" });
      }
    }),
  );

  app.post(
    "/answer",
    body,
    forPage((session, req, res) => {
      const answer = session.forms.get(String(req.body?.form));
      if (!answer || !["yes", "no"].includes(req.body?.answer)) res.status(404).json({ error: "This form is closed" });
      else {
        answer(req.body.answer === "yes");
        res.status(202).json({ status: "answered" });
      }
    }),
  );

  /** The request that carried the yes to this form, once more. What the server answers is shown like any call. */
  app.post(
    "/resend",
    body,
    forPage((session, req, res) => {
      const answered = session.answered.get(String(req.body?.form));
      if (!answered) res.status(404).json({ error: "There is no answered request for this form" });
      else if (session.busy) res.status(409).json({ error: "The last question is still being answered" });
      else {
        session.busy = true;
        res.status(202).json({ status: "sent again" });
        const id = nextId(session, "call");
        const call = { id, name: answered.call.name, input: { request: "the same as before, sent again" } };
        emit(session, { id, html: callItem(call) });
        const started = performance.now();
        void session.connection
          .resend(answered.request)
          .then((reply) => {
            emit(session, { id, html: callItem({ ...call, reply, ms: Math.round(performance.now() - started) }) });
            const [first, again] = [answered.first.data?.result, reply.data?.result].map((result) =>
              JSON.stringify(result),
            );
            const result = (reply.data?.result ?? {}) as Record<string, unknown>;
            // The number that the company system gave the change, which is what would differ had it been made twice.
            const what = result.credit_id ?? result.note_id;
            const noteId = nextId(session, "note");
            emit(session, {
              id: noteId,
              html: resentItem(noteId, first !== undefined && first === again, String(what ?? "")),
            });
          })
          .catch((err) => {
            console.error("chat:", err);
            const problemId = nextId(session, "problem");
            emit(session, { id: problemId, html: problemItem(problemId, "The request could not be sent again.") });
          })
          .finally(() => {
            session.busy = false;
            for (const wake of session.waiting) wake();
          });
      }
    }),
  );

  /** What was added to the conversation after entry number `after`. Waits a while when there is nothing yet. */
  app.get(
    "/events",
    forPage(async (session, req, res) => {
      const after = Math.max(0, Number(req.query.after) || 0);
      if (session.log.length <= after && session.busy) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            session.waiting.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, LONG_POLL_MS);
          session.waiting.add(wake);
          req.on("close", wake);
        });
      }
      res.json({ items: session.log.slice(after), next: session.log.length, busy: session.busy });
    }),
  );

  app.use(((err, _req, res, _next) => {
    const status = (err as { status?: number }).status;
    if (!status || status >= 500) console.error("chat:", err);
    res
      .status(status && status < 500 ? status : 500)
      .type("text")
      .send("That request could not be handled.");
  }) satisfies express.ErrorRequestHandler);
  return app;
}
