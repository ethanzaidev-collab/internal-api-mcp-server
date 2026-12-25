import * as z from "zod";
import { ROUTES } from "./routes.ts";

const jsonSchema = (schema: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" });
  return rest;
};

function parameters(schema: z.ZodObject | undefined, location: "path" | "query") {
  if (!schema) return [];
  const { properties = {}, required = [] } = jsonSchema(schema, "input") as {
    properties?: Record<string, { description?: string }>;
    required?: string[];
  };
  return Object.entries(properties).map(([name, { description, ...property }]) => ({
    name,
    in: location,
    required: location === "path" || required.includes(name),
    ...(description && { description }),
    schema: property,
  }));
}

/** The OpenAPI 3.1 document of the company API, derived from the same table that serves it. */
export function openApiDocument(serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of ROUTES) {
    paths[route.path] = {
      ...paths[route.path],
      [route.method]: {
        operationId: route.operationId,
        summary: route.summary,
        tags: [route.tag],
        parameters: [
          ...parameters(route.params, "path"),
          ...parameters(route.query, "query"),
          ...(route.body
            ? [
                {
                  name: "Idempotency-Key",
                  in: "header",
                  required: true,
                  description: "Repeating a request with the same key returns the first answer and changes nothing",
                  schema: { type: "string" },
                },
              ]
            : []),
        ],
        ...(route.body && {
          requestBody: {
            required: true,
            content: { "application/json": { schema: jsonSchema(route.body, "input") } },
          },
        }),
        responses: {
          200: {
            description: "OK",
            content: { "application/json": { schema: jsonSchema(route.response, "output") } },
          },
          400: { description: "A parameter is not valid" },
          401: { description: "The service credential is missing or wrong" },
          ...(route.params && { 404: { description: "No such object" } }),
          ...(route.body && {
            409: { description: "The current state of the record does not allow this" },
            422: { description: "The Idempotency-Key was used for a different request" },
          }),
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Brindlecask Supply internal API", version: "1.0.0" },
    servers: [{ url: serverUrl }],
    security: [{ serviceKey: [] }],
    components: { securitySchemes: { serviceKey: { type: "http", scheme: "bearer" } } },
    paths,
  };
}
