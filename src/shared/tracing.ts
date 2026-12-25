import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

type Attributes = Record<string, string | number | boolean>;
interface Position {
  traceId: string;
  spanId: string;
}

export interface Tracer {
  /** Runs something as part of the caller's trace, when the request named one. */
  continueFrom<T>(traceparent: unknown, run: () => T): T;
  /** Times one step. `describe` adds what is known only at the end, and says whether it failed. */
  span<T>(
    name: string,
    kind: "server" | "client",
    run: (describe: (attributes: Attributes, failed?: boolean) => void) => Promise<T>,
  ): Promise<T>;
  /** The header that carries the trace to the next service. */
  traceparent(): string | undefined;
  flush(): Promise<void>;
  stop(): void;
}

export const NO_TRACING: Tracer = {
  continueFrom: (_traceparent, run) => run(),
  span: (_name, _kind, run) => run(() => {}),
  traceparent: () => undefined,
  flush: async () => {},
  stop: () => {},
};

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const KINDS = { server: 2, client: 3 };
const EXPORT_EVERY_MS = 2_000;
const QUEUE = 2_000;

const value = (item: string | number | boolean) =>
  typeof item === "string"
    ? { stringValue: item }
    : typeof item === "boolean"
      ? { boolValue: item }
      : Number.isInteger(item)
        ? { intValue: String(item) }
        : { doubleValue: item };
const attributes = (items: Attributes) => Object.entries(items).map(([key, item]) => ({ key, value: value(item) }));

/**
 * Traces in the OpenTelemetry format, sent as OTLP over HTTP with JSON. One span per tool call and one per request
 * to the company API, joined to the caller's trace by the W3C traceparent header. Written by hand, because the
 * official SDK would be a few dozen packages for these two kinds of span.
 */
export function createTracer(options: { endpoint: string; service: string; instance: string }): Tracer {
  const position = new AsyncLocalStorage<Position>();
  const resource = {
    attributes: attributes({ "service.name": options.service, "service.instance.id": options.instance }),
  };
  let waiting: object[] = [];
  let complained = 0;

  const flush = async () => {
    if (waiting.length === 0) return;
    const spans = waiting;
    waiting = [];
    const body = { resourceSpans: [{ resource, scopeSpans: [{ scope: { name: "internal-api-mcp-server" }, spans }] }] };
    try {
      const response = await fetch(new URL("/v1/traces", options.endpoint), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
    } catch (err) {
      // Traces are for looking into problems. Losing some must never become a problem of its own.
      if (Date.now() - complained > 60_000)
        console.error(`tracing: ${spans.length} spans not sent:`, (err as Error).message);
      complained = Date.now();
    }
  };
  const timer = setInterval(() => void flush(), EXPORT_EVERY_MS).unref();

  return {
    continueFrom(traceparent, run) {
      const [, traceId, spanId] = TRACEPARENT.exec(String(traceparent)) ?? [];
      return traceId && spanId ? position.run({ traceId, spanId }, run) : run();
    },
    async span(name, kind, run) {
      const parent = position.getStore();
      const here = {
        traceId: parent?.traceId ?? randomBytes(16).toString("hex"),
        spanId: randomBytes(8).toString("hex"),
      };
      const started = BigInt(Date.now()) * 1_000_000n;
      const clock = performance.now();
      let described: Attributes = {};
      let failed = false;
      try {
        return await position.run(here, () =>
          run((more, didFail = false) => {
            described = { ...described, ...more };
            failed ||= didFail;
          }),
        );
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        if (waiting.length < QUEUE) {
          waiting.push({
            ...here,
            ...(parent && { parentSpanId: parent.spanId }),
            name,
            kind: KINDS[kind],
            startTimeUnixNano: String(started),
            endTimeUnixNano: String(started + BigInt(Math.round((performance.now() - clock) * 1e6))),
            attributes: attributes(described),
            status: { code: failed ? 2 : 1 },
          });
        }
      }
    },
    traceparent() {
      const here = position.getStore();
      return here && `00-${here.traceId}-${here.spanId}-01`;
    },
    flush,
    stop: () => clearInterval(timer),
  };
}
