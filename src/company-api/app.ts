import express, { type Express } from "express";
import * as z from "zod";
import { sameSecret } from "../shared/secrets.ts";
import { openApiDocument } from "./openapi.ts";
import { ROUTES } from "./routes.ts";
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
  for (const route of ROUTES) {
    app[route.method](route.path.replace(/\{(\w+)\}/g, ":$1"), (req, res) => {
      const query = (route.query ?? z.object({})).strict().safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: z.prettifyError(query.error) });
        return;
      }
      const result = route.handle(data, { ...query.data, ...req.params });
      if (result === undefined) res.status(404).json({ error: "Not found" });
      else res.json(result);
    });
  }
  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  return app;
}
