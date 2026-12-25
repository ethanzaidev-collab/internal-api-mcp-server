import express, { type Express } from "express";
import * as z from "zod";
import { sameSecret } from "../shared/secrets.ts";
import { openApiDocument } from "./openapi.ts";
import { type CompanyState, Refusal, ROUTES } from "./routes.ts";
import type { Dataset } from "./types.ts";

export interface CompanyApiOptions {
  data: Dataset;
  /** The one credential this API accepts. It belongs to the MCP server, not to a person. */
  serviceKey: string;
  url: string;
  /** Called for every request, before anything is checked. Tests use it to see what the MCP server sends. */
  onRequest?: (request: { method: string; url: string; headers: Record<string, unknown> }) => void;
}

export function createCompanyApi({ data, serviceKey, url, onRequest }: CompanyApiOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, _res, next) => {
    onRequest?.({ method: req.method, url: req.originalUrl, headers: req.headers });
    next();
  });
  app.get("/openapi.json", (_req, res) => {
    res.json(openApiDocument(url));
  });
  app.use((req, res, next) => {
    const presented = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (presented && sameSecret(presented, serviceKey)) next();
    else res.status(401).json({ error: "The service credential is missing or wrong" });
  });
  app.use(express.json({ limit: "20kb" }));
  const { customers, orders, notes } = data;
  const state: CompanyState = {
    ...data,
    customers: [...customers],
    orders: [...orders],
    notes: [...notes],
    credits: [],
  };
  // Where the evaluation looks for what was really changed.
  app.locals.state = state;
  /** First answers by Idempotency-Key. A real system keeps these in its database. */
  const answers = new Map<string, { request: string; status: number; body: unknown }>();
  for (const route of ROUTES) {
    app[route.method](route.path.replace(/\{(\w+)\}/g, ":$1"), (req, res) => {
      const query = (route.query ?? z.object({})).strict().safeParse(req.query);
      const body = (route.body ?? z.object({})).strict().safeParse(req.body ?? {});
      const wrong = query.error ?? body.error;
      if (wrong) {
        res.status(400).json({ error: z.prettifyError(wrong) });
        return;
      }
      const key = req.get("idempotency-key");
      if (route.body && !key) {
        res.status(400).json({ error: "Idempotency-Key is missing" });
        return;
      }
      const request = JSON.stringify([req.path, body.data]);
      const earlier = route.body && key ? answers.get(key) : undefined;
      if (earlier) {
        if (earlier.request === request) res.status(earlier.status).json(earlier.body);
        else res.status(422).json({ error: "This Idempotency-Key was used for a different request" });
        return;
      }
      let answer: { status: number; body: unknown };
      try {
        const result = route.handle(state, { ...query.data, ...body.data, ...req.params });
        answer = result === undefined ? { status: 404, body: { error: "Not found" } } : { status: 200, body: result };
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        answer = { status: 409, body: { error: err.message } };
      }
      if (route.body && key) answers.set(key, { request, ...answer });
      res.status(answer.status).json(answer.body);
    });
  }
  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  return app;
}
