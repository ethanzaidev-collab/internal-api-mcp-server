import { oneLine } from "../shared/text.ts";
import type { Database } from "./database.ts";

/** Where a call was stopped. The order is the order of the checks. */
export const GATES = ["token", "role", "rate", "input", "region", "confirmation", "company API"] as const;
export type Gate = (typeof GATES)[number];

export type Outcome = "answered" | "waiting" | "denied" | "limited" | "invalid" | "failed";

export interface CallStart {
  person: string;
  role: string;
  tool: string;
  /** Already reduced by summarizeArguments. */
  arguments: Record<string, unknown>;
  client: string;
}
export interface CallEnd {
  outcome: Outcome;
  stopped_at?: Gate;
  /** For the people who read the log. It may say more than the caller was told. */
  reason?: string;
  duration_ms: number;
  action_id?: string;
}
export interface CallRecord extends CallStart {
  id: number;
  started_at: Date;
  outcome: Outcome | "started";
  stopped_at: Gate | null;
  reason: string | null;
  duration_ms: number | null;
  action_id: string | null;
  instance: string;
}

/** Arguments that identify a record or a filter. Everything else is free text and only its length is kept. */
const KEPT = new Set([
  "customer_id",
  "order_id",
  "action_id",
  "region",
  "status",
  "placed_from",
  "placed_to",
  "from",
  "to",
  "group_by",
  "percent",
]);

export function summarizeArguments(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return {};
  const entries = Object.entries(input).slice(0, 12);
  return Object.fromEntries(
    entries.map(([name, value]) => {
      // Even a known argument can hold anything until it has been validated.
      const plain = (typeof value === "string" && /^[\w.-]{1,24}$/.test(value)) || typeof value === "number";
      if (KEPT.has(name) && plain) return [name, value];
      return [oneLine(name, 40), typeof value === "string" ? `${value.length} characters` : typeof value];
    }),
  );
}

export class CallLog {
  readonly #db: Database;
  readonly #instance: string;

  constructor(db: Database, instance: string) {
    this.#db = db;
    this.#instance = instance;
  }

  /**
   * Written before anything is done, so that even a call that never finishes leaves a trace. The names of tool and
   * client come from outside. A character that the database refuses must not be a way to stay out of the log.
   */
  async begin(call: CallStart): Promise<number> {
    const [row] = await this.#db.query<{ id: number }>(
      `INSERT INTO calls (person, role, tool, arguments, client, instance)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id`,
      [
        call.person,
        call.role,
        oneLine(call.tool, 60),
        JSON.stringify(call.arguments),
        oneLine(call.client, 80),
        this.#instance,
      ],
    );
    return (row as { id: number }).id;
  }

  async finish(id: number, end: CallEnd): Promise<void> {
    const rows = await this.#db.query(
      `UPDATE calls SET outcome = $2, stopped_at = $3, reason = $4, duration_ms = $5, action_id = $6
       WHERE id = $1 RETURNING id`,
      [
        id,
        end.outcome,
        end.stopped_at ?? null,
        end.reason?.slice(0, 500) ?? null,
        Math.round(end.duration_ms),
        end.action_id ?? null,
      ],
    );
    if (!rows.length) throw new Error(`Call ${id} is missing from the log`);
  }

  async refused(call: CallStart, gate: Gate, reason: string): Promise<void> {
    await this.finish(await this.begin(call), { outcome: "denied", stopped_at: gate, reason, duration_ms: 0 });
  }

  /** Newest first. Pass the id of the last record to go further back. */
  list({ outcome, person, before }: { outcome?: string; person?: string; before?: number }, limit = 50) {
    return this.#db.query<CallRecord>(
      `SELECT * FROM calls
       WHERE ($1::text IS NULL OR outcome = $1) AND ($2::text IS NULL OR person = $2) AND ($3::integer IS NULL OR id < $3)
       ORDER BY id DESC LIMIT $4`,
      [outcome ?? null, person ?? null, before ?? null, limit],
    );
  }

  usage(days: number) {
    return this.#db.query<{
      person: string;
      calls: number;
      denied: number;
      limited: number;
      writes: number;
      median_ms: number;
    }>(
      `SELECT person, count(*)::integer AS calls,
              count(*) FILTER (WHERE outcome = 'denied')::integer AS denied,
              count(*) FILTER (WHERE outcome = 'limited')::integer AS limited,
              count(DISTINCT action_id)::integer AS writes,
              COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms), 0)::integer AS median_ms
       FROM calls WHERE started_at > now() - make_interval(days => $1)
       GROUP BY person ORDER BY calls DESC, person`,
      [days],
    );
  }

  /** The log holds who asked what, so it is not kept for longer than needed. */
  async forgetOlderThan(days: number): Promise<void> {
    await this.#db.query(`DELETE FROM calls WHERE started_at < now() - make_interval(days => $1)`, [days]);
  }
}
