import { randomBytes } from "node:crypto";
import type { Database } from "../store/database.ts";

export const APPROVAL_MINUTES = 10;
/** How long somebody else has to decide on a change that was sent to them for approval. */
export const APPROVER_HOURS = 24;
const MAX_PENDING = 20;
/** Longer than the timeout of a request to the company API, so that a slow request is not taken for a lost one. */
const LOST_AFTER_SECONDS = 15;

/** What a person is shown before deciding. Written by code from the company's records, never by the model. */
export interface Summary {
  title: string;
  lines: [label: string, value: string][];
  /** The approving button says what it does. */
  approve_label: string;
}

/** What the person who asked is shown when their yes only sends the change to somebody else. */
export const asRequest = (summary: Summary): Summary => ({
  ...summary,
  title: `Ask for approval: ${summary.title.charAt(0).toLowerCase()}${summary.title.slice(1)}`,
  approve_label: "Send for approval",
});

/**
 * pending: waiting for the person who asked. awaiting: that person has said yes, and somebody with more rights has
 * to approve it.
 */
export type ActionStatus = "pending" | "awaiting" | "expired" | "executing" | "done" | "rejected" | "failed";
export type DecidedVia = "client form" | "approval page";

export interface Action {
  id: string;
  person: string;
  tool: string;
  arguments_digest: string;
  params: Record<string, unknown>;
  summary: Summary;
  status: ActionStatus;
  /** True when the person who asked may not carry this out alone. */
  needs_approver: boolean;
  approver: string | null;
  created_at: Date;
  requested_at: Date | null;
  expires_at: Date;
  decided_at: Date | null;
  decided_via: DecidedVia | null;
  attempts: number;
  result: Record<string, unknown> | null;
  failure: string | null;
}

const COLUMNS = `id, person, tool, arguments_digest, params, summary, needs_approver, approver, created_at, requested_at,
  expires_at, decided_at, decided_via, attempts, result, failure,
  CASE WHEN status IN ('pending', 'awaiting') AND expires_at <= now() THEN 'expired' ELSE status END AS status`;

/**
 * Every change that was ever proposed, and what became of it. An action goes to executing once, in a single
 * statement, which is what makes "carried out only once" true with any number of instances and of people deciding.
 */
export class Ledger {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /**
   * Null when this person already has too many undecided actions. `awaiting` skips the person's own yes, for callers
   * that have nobody to ask.
   */
  async propose(
    action: Pick<Action, "person" | "tool" | "arguments_digest" | "params" | "summary" | "needs_approver">,
    awaiting = false,
  ) {
    const [row] = await this.#db.query<Action>(
      `INSERT INTO actions (id, person, tool, arguments_digest, params, summary, needs_approver, status, requested_at,
                            expires_at)
       SELECT $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, CASE WHEN $8 = 'awaiting' THEN now() END,
              now() + make_interval(mins => $9)
       WHERE (SELECT count(*) FROM actions
              WHERE person = $2 AND status IN ('pending', 'awaiting') AND expires_at > now()) < $10
       RETURNING ${COLUMNS}`,
      [
        `act_${randomBytes(16).toString("base64url")}`,
        action.person,
        action.tool,
        action.arguments_digest,
        JSON.stringify(action.params),
        JSON.stringify(action.summary),
        action.needs_approver,
        awaiting ? "awaiting" : "pending",
        awaiting ? APPROVER_HOURS * 60 : APPROVAL_MINUTES,
        MAX_PENDING,
      ],
    );
    return row ?? null;
  }

  /** Only for the person who proposed it. For anybody else it does not exist. */
  async find(id: string, person: string): Promise<Action | null> {
    const sql = `SELECT ${COLUMNS} FROM actions WHERE id = $1 AND person = $2`;
    return (await this.#db.query<Action>(sql, [id, person]))[0] ?? null;
  }

  /** For somebody who is asked to approve. Whether they may is for the caller to check. */
  async findForApproval(id: string): Promise<Action | null> {
    const sql = `SELECT ${COLUMNS} FROM actions WHERE id = $1 AND needs_approver AND requested_at IS NOT NULL`;
    return (await this.#db.query<Action>(sql, [id]))[0] ?? null;
  }

  recent(person: string, limit = 20) {
    const sql = `SELECT ${COLUMNS} FROM actions WHERE person = $1 ORDER BY created_at DESC, id LIMIT $2`;
    return this.#db.query<Action>(sql, [person, limit]);
  }

  /** Everything that waits for somebody's approval, oldest first. */
  awaiting(limit = 200) {
    return this.#db.query<Action>(
      `SELECT ${COLUMNS} FROM actions WHERE status = 'awaiting' AND expires_at > now() ORDER BY requested_at, id LIMIT $1`,
      [limit],
    );
  }

  /** Records the person's yes. Whoever gets the row back carries the action out; everybody else gets null. */
  async claim(id: string, person: string, via: DecidedVia): Promise<Action | null> {
    const [row] = await this.#db.query<Action>(
      `UPDATE actions SET status = 'executing', decided_at = now(), decided_via = $3, claimed_at = now(), attempts = 1
       WHERE id = $1 AND person = $2 AND status = 'pending' AND NOT needs_approver AND expires_at > now()
       RETURNING ${COLUMNS}`,
      [id, person, via],
    );
    return row ?? null;
  }

  /** The person's yes to asking somebody else. From here on, their own yes is not enough and not needed. */
  async request(id: string, person: string): Promise<Action | null> {
    const [row] = await this.#db.query<Action>(
      `UPDATE actions SET status = 'awaiting', requested_at = now(), expires_at = now() + make_interval(hours => $3)
       WHERE id = $1 AND person = $2 AND status = 'pending' AND needs_approver AND expires_at > now()
       RETURNING ${COLUMNS}`,
      [id, person, APPROVER_HOURS],
    );
    return row ?? null;
  }

  /** Somebody else's yes. Never the person who asked, whatever rights they have by now. */
  async claimFor(id: string, approver: string, via: DecidedVia): Promise<Action | null> {
    const [row] = await this.#db.query<Action>(
      `UPDATE actions SET status = 'executing', decided_at = now(), decided_via = $3, approver = $2, claimed_at = now(),
                          attempts = 1
       WHERE id = $1 AND person <> $2 AND status = 'awaiting' AND expires_at > now() RETURNING ${COLUMNS}`,
      [id, approver, via],
    );
    return row ?? null;
  }

  /** The person who asked says no, or takes back what they sent for approval. */
  async reject(id: string, person: string, via: DecidedVia, failure: string | null = null): Promise<void> {
    await this.#db.query(
      `UPDATE actions SET status = 'rejected', decided_at = now(), decided_via = $3, failure = $4
       WHERE id = $1 AND person = $2 AND status IN ('pending', 'awaiting') AND expires_at > now()`,
      [id, person, via, failure],
    );
  }

  async rejectFor(id: string, approver: string, via: DecidedVia, failure: string): Promise<void> {
    await this.#db.query(
      `UPDATE actions SET status = 'rejected', decided_at = now(), decided_via = $3, approver = $2, failure = $4
       WHERE id = $1 AND person <> $2 AND status = 'awaiting' AND expires_at > now()`,
      [id, approver, via, failure],
    );
  }

  async complete(id: string, result: Record<string, unknown>): Promise<void> {
    const sql = `UPDATE actions SET status = 'done', result = $2::jsonb WHERE id = $1 AND status = 'executing'`;
    await this.#db.query(sql, [id, JSON.stringify(result)]);
  }

  async fail(id: string, failure: string): Promise<void> {
    await this.#db.query(`UPDATE actions SET status = 'failed', failure = $2 WHERE id = $1 AND status = 'executing'`, [
      id,
      failure.slice(0, 500),
    ]);
  }

  /** Approved actions whose outcome nobody recorded, because an instance stopped half-way or an answer got lost. */
  takeLost(): Promise<Action[]> {
    return this.#db.query<Action>(
      `UPDATE actions SET claimed_at = now(), attempts = attempts + 1
       WHERE id IN (SELECT id FROM actions WHERE status = 'executing' AND claimed_at < now() - make_interval(secs => $1)
                    ORDER BY claimed_at LIMIT 5 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`,
      [LOST_AFTER_SECONDS],
    );
  }

  /** Requests for approval that nobody has been told about yet. Each is handed to one caller at a time. */
  takeUnannounced(): Promise<Action[]> {
    return this.#db.query<Action>(
      `UPDATE actions SET notified_at = now()
       WHERE id IN (SELECT id FROM actions WHERE status = 'awaiting' AND notified_at IS NULL AND expires_at > now()
                    ORDER BY requested_at LIMIT 5 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`,
    );
  }

  /** The announcement did not get through. It is tried again. */
  async unannounce(id: string): Promise<void> {
    await this.#db.query("UPDATE actions SET notified_at = NULL WHERE id = $1 AND status = 'awaiting'", [id]);
  }
}
