import { createHash, createHmac, randomBytes } from "node:crypto";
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
  /** "call" for the use of a tool, "admin" for something a person did in the console or to the policy. */
  kind: "call" | "admin";
  uid: string;
  started_at: Date;
  outcome: Outcome | "started";
  stopped_at: Gate | null;
  reason: string | null;
  duration_ms: number | null;
  action_id: string | null;
  instance: string;
  sig: string;
}
export interface Seal {
  id: number;
  from_id: number;
  to_id: number;
  records: number;
  digest: string;
  previous: string;
  sig: string;
  sealed_at: Date;
  pruned_sig: string | null;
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

/** The same text for the same content, whatever order the database returns the fields in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );

const SEAL_AFTER_SECONDS = 60;
const SEAL_AT_MOST = 5_000;

export interface Verification {
  records: number;
  seals: number;
  /** Records too new to be in a seal. Their own signatures were checked. */
  unsealed: number;
  problems: string[];
}

type Content = Omit<CallRecord, "id" | "sig">;

/**
 * The record of who did what. Three things make it hard to change afterwards: every record is signed with a key
 * that the database does not hold, records older than a minute are sealed in chained blocks, and both can be
 * exported. Somebody who can write to the database can still delete the newest minute or everything at once, and
 * somebody who also has the key can forge it all: `verify` shows the first, an exported copy elsewhere the second.
 */
export class CallLog {
  readonly #db: Database;
  readonly #instance: string;
  readonly #key: string;
  readonly #sink: ((line: string) => void) | undefined;

  constructor(db: Database, instance: string, key: string, sink?: (line: string) => void) {
    if (key.length < 32) throw new Error("The audit key must have at least 32 characters");
    this.#db = db;
    this.#instance = instance;
    this.#key = key;
    this.#sink = sink;
  }

  #hmac(content: unknown): string {
    return createHmac("sha256", this.#key).update(canonical(content)).digest("base64url");
  }

  #sign(r: Content): string {
    // biome-ignore format: one field per position, in a fixed order
    return this.#hmac([r.uid, r.kind, r.started_at.toISOString(), r.person, r.role, r.tool, r.arguments, r.outcome,
      r.stopped_at, r.reason, r.duration_ms, r.action_id, r.client, r.instance]);
  }

  /**
   * The names of tool and client come from outside. A character that the database refuses must not be a way to stay
   * out of the log, so they are cleaned first.
   */
  #content(call: CallStart, end?: CallEnd, kind: CallRecord["kind"] = "call"): Content {
    return {
      uid: randomBytes(16).toString("base64url"),
      kind,
      started_at: new Date(),
      person: call.person,
      role: call.role,
      tool: oneLine(call.tool, 60),
      arguments: call.arguments,
      client: oneLine(call.client, 80),
      instance: this.#instance,
      outcome: end?.outcome ?? "started",
      stopped_at: end?.stopped_at ?? null,
      reason: end?.reason?.slice(0, 500) ?? null,
      duration_ms: end ? Math.round(end.duration_ms) : null,
      action_id: end?.action_id ?? null,
    };
  }

  async #insert(r: Content): Promise<number> {
    const [row] = await this.#db.query<{ id: number }>(
      `INSERT INTO calls (uid, kind, started_at, person, role, tool, arguments, client, instance, outcome, stopped_at,
                          reason, duration_ms, action_id, sig)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      // biome-ignore format: in the order of the columns
      [r.uid, r.kind, r.started_at.toISOString(), r.person, r.role, r.tool, JSON.stringify(r.arguments), r.client,
        r.instance, r.outcome, r.stopped_at, r.reason, r.duration_ms, r.action_id, this.#sign(r)],
    );
    const { id } = row as { id: number };
    if (r.outcome !== "started") this.#sink?.(JSON.stringify({ record: r.kind, id, ...r }));
    return id;
  }

  /** One write, when everything is known. Enough for a call that changes nothing: no record, no answer. */
  async record(call: CallStart, end: CallEnd): Promise<void> {
    await this.#insert(this.#content(call, end));
  }

  /**
   * For a call that may change something: written before anything is done, so that even a call that never finishes
   * leaves a trace.
   */
  async begin(call: CallStart): Promise<{ id: number; content: Content }> {
    const content = this.#content(call);
    return { id: await this.#insert(content), content };
  }

  async finish(open: { id: number; content: Content }, end: CallEnd): Promise<void> {
    const r: Content = {
      ...open.content,
      outcome: end.outcome,
      stopped_at: end.stopped_at ?? null,
      reason: end.reason?.slice(0, 500) ?? null,
      duration_ms: Math.round(end.duration_ms),
      action_id: end.action_id ?? null,
    };
    const rows = await this.#db.query(
      `UPDATE calls SET outcome = $2, stopped_at = $3, reason = $4, duration_ms = $5, action_id = $6, sig = $7
       WHERE id = $1 AND outcome = 'started' RETURNING id`,
      [open.id, r.outcome, r.stopped_at, r.reason, r.duration_ms, r.action_id, this.#sign(r)],
    );
    if (!rows.length) throw new Error(`Call ${open.id} is missing from the log`);
    this.#sink?.(JSON.stringify({ record: r.kind, id: open.id, ...r }));
  }

  refused(call: CallStart, gate: Gate, reason: string): Promise<void> {
    return this.record(call, { outcome: "denied", stopped_at: gate, reason, duration_ms: 0 });
  }

  /**
   * Something a person did in the console, or a change to the policy. `once` names an event that several processes
   * notice at the same time, so that it is written down by one of them.
   */
  async admin(
    actor: { person: string; role: string },
    action: string,
    details: Record<string, unknown>,
    once?: string,
  ) {
    const content = this.#content(
      { ...actor, tool: action, arguments: details, client: "console" },
      { outcome: "answered", duration_ms: 0 },
      "admin",
    );
    if (!once) return void (await this.#insert(content));
    content.uid = createHash("sha256").update(once).digest("base64url").slice(0, 22);
    const known = await this.#db.query("SELECT 1 FROM calls WHERE uid = $1", [content.uid]);
    if (!known.length) await this.#insert(content).catch(() => {});
  }

  /** Newest first. Pass the id of the last record to go further back. */
  list(
    { outcome, person, kind, before }: { outcome?: string; person?: string; kind?: string; before?: number },
    limit = 50,
  ) {
    return this.#db.query<CallRecord>(
      `SELECT * FROM calls
       WHERE ($1::text IS NULL OR outcome = $1) AND ($2::text IS NULL OR person = $2) AND ($3::integer IS NULL OR id < $3)
         AND ($5::text IS NULL OR kind = $5)
       ORDER BY id DESC LIMIT $4`,
      [outcome ?? null, person ?? null, before ?? null, limit, kind ?? null],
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
       FROM calls WHERE kind = 'call' AND started_at > now() - make_interval(days => $1)
       GROUP BY person ORDER BY calls DESC, person`,
      [days],
    );
  }

  /** Oldest first, for copying the log to another system. Seals come with the records they close. */
  async export(after: number, limit = 10_000): Promise<{ lines: string[]; last: number }> {
    const records = await this.#db.query<CallRecord>("SELECT * FROM calls WHERE id > $1 ORDER BY id LIMIT $2", [
      after,
      limit,
    ]);
    const last = records.at(-1)?.id ?? after;
    const seals = await this.#db.query<Seal>("SELECT * FROM audit_seals WHERE to_id > $1 AND to_id <= $2 ORDER BY id", [
      after,
      last,
    ]);
    const lines = [
      ...records.map(({ kind, ...record }) => JSON.stringify({ record: kind, ...record })),
      ...seals.map((seal) => JSON.stringify({ record: "seal", ...seal })),
    ];
    return { lines, last };
  }

  #sealDigest(previous: string, records: { id: number; sig: string }[]): string {
    const hash = createHash("sha256").update(previous);
    for (const { id, sig } of records) hash.update(`\n${id}:${sig}`);
    return hash.digest("base64url");
  }
  #sealSignature = (s: Pick<Seal, "from_id" | "to_id" | "records" | "digest" | "previous">) =>
    this.#hmac(["seal", s.from_id, s.to_id, s.records, s.digest, s.previous]);
  #prunedSignature = (s: Pick<Seal, "from_id" | "to_id" | "digest">) =>
    this.#hmac(["pruned", s.from_id, s.to_id, s.digest]);

  /**
   * Closes the records that are old enough to be final into one block, chained to the block before. Every instance
   * tries this now and then. A block can follow each earlier block only once, so one of them wins.
   */
  async seal(afterSeconds = SEAL_AFTER_SECONDS): Promise<number> {
    const [last] = await this.#db.query<Seal>("SELECT * FROM audit_seals ORDER BY id DESC LIMIT 1");
    const from_id = last?.to_id ?? 0;
    const previous = last?.digest ?? "";
    const records = await this.#db.query<{ id: number; sig: string }>(
      `SELECT id, sig FROM calls
       WHERE id > $1 AND id <= (SELECT max(id) FROM calls WHERE started_at < now() - make_interval(secs => $2))
       ORDER BY id LIMIT $3`,
      [from_id, afterSeconds, SEAL_AT_MOST],
    );
    const to_id = records.at(-1)?.id;
    if (to_id === undefined) return 0;
    const seal = { from_id, to_id, records: records.length, digest: this.#sealDigest(previous, records), previous };
    const written = await this.#db.query(
      `INSERT INTO audit_seals (from_id, to_id, records, digest, previous, sig) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (previous) DO NOTHING RETURNING id`,
      [from_id, to_id, seal.records, seal.digest, previous, this.#sealSignature(seal)],
    );
    return written.length ? records.length : 0;
  }

  /** Checks every signature, every block and the chain between the blocks. */
  async verify(): Promise<Verification> {
    const result: Verification = { records: 0, seals: 0, unsealed: 0, problems: [] };
    const problem = (text: string) => {
      if (result.problems.length < 50) result.problems.push(text);
    };
    const check = async (from: number, to: number | null) => {
      const found: { id: number; sig: string }[] = [];
      for (let after = from; ; ) {
        const page = await this.#db.query<CallRecord>(
          "SELECT * FROM calls WHERE id > $1 AND ($2::integer IS NULL OR id <= $2) ORDER BY id LIMIT 1000",
          [after, to],
        );
        for (const record of page) {
          result.records++;
          if (record.sig !== this.#sign(record))
            problem(`record ${record.id} was changed or was not written by a server`);
          found.push({ id: record.id, sig: record.sig });
        }
        if (page.length < 1000) return found;
        after = (page.at(-1) as CallRecord).id;
      }
    };
    let previous = "";
    let end = 0;
    for (const seal of await this.#db.query<Seal>("SELECT * FROM audit_seals ORDER BY id")) {
      result.seals++;
      if (seal.sig !== this.#sealSignature(seal)) problem(`seal ${seal.id} is not genuine`);
      if (seal.previous !== previous || seal.from_id !== end) problem(`seal ${seal.id} does not follow the one before`);
      previous = seal.digest;
      end = seal.to_id;
      if (seal.pruned_sig !== null) {
        if (seal.pruned_sig !== this.#prunedSignature(seal))
          problem(`seal ${seal.id} is marked as cleared, but no server did that`);
        continue;
      }
      const records = await check(seal.from_id, seal.to_id);
      if (this.#sealDigest(seal.previous, records) !== seal.digest) {
        problem(`records ${seal.from_id + 1} to ${seal.to_id} are not the ${seal.records} that were sealed`);
      }
    }
    result.unsealed = (await check(end, null)).length;
    return result;
  }

  /** The log holds who asked what, so it is not kept for longer than needed. Whole blocks go, and say that they went. */
  async forgetOlderThan(days: number): Promise<void> {
    const old = await this.#db.query<Seal>(
      `SELECT * FROM audit_seals WHERE pruned_sig IS NULL AND sealed_at < now() - make_interval(days => $1) ORDER BY id`,
      [days],
    );
    for (const seal of old) {
      await this.#db.query("UPDATE audit_seals SET pruned_sig = $2 WHERE id = $1", [
        seal.id,
        this.#prunedSignature(seal),
      ]);
    }
    await this.#db.query(
      "DELETE FROM calls WHERE id <= COALESCE((SELECT max(to_id) FROM audit_seals WHERE pruned_sig IS NOT NULL), 0)",
    );
  }
}
