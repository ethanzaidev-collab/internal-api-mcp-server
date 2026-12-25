import { Counter, Histogram, Registry } from "prom-client";
import { TOOL_NAMES } from "./policy.ts";

/** Numbers for a monitoring system. Nothing in them names a person or a record. */
export class Metrics {
  readonly registry = new Registry();
  readonly #calls = new Counter({
    name: "mcp_tool_calls_total",
    help: "Tool calls by tool and outcome",
    labelNames: ["tool", "outcome"],
    registers: [this.registry],
  });
  readonly #seconds = new Histogram({
    name: "mcp_tool_call_duration_seconds",
    help: "Time from the start of a tool call to its answer",
    labelNames: ["tool"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  observe(tool: string, outcome: string, milliseconds: number) {
    // The name of a tool comes from the caller. Anything that is not a tool would be a new series each time.
    const known = (TOOL_NAMES as readonly string[]).includes(tool) ? tool : "unknown";
    this.#calls.inc({ tool: known, outcome });
    this.#seconds.observe({ tool: known }, milliseconds / 1000);
  }
}
