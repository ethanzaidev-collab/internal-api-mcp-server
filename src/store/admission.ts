import { createHash, randomBytes } from "node:crypto";
import { oneLine } from "../shared/text.ts";
import type { Database } from "./database.ts";

export interface Connection {
  person: string;
  client_id: string;
  client_name: string;
  first_seen: Date;
  last_seen: Date;
  blocked_at: Date | null;
}
export interface Suspension {
  person: string;
  suspended_by: string;
  reason: string;
  suspended_at: Date;
}

const REMEMBER_EVERY_MS = 60_000;

/**
 * Who is kept out although the policy and the token say yes: people that an administrator suspended, and apps that a
 * person disconnected. Both are looked up on every request, so they hold from the next request on, whatever the
 * identity system and the tokens in circulation say.
 */
export class Admission {
  readonly #db: Database;
  readonly #remembered = new Map<string, number>();

  constructor(db: Database) {
    this.#db = db;
  }

  async check(person: string, clientId: string): Promise<"ok" | "suspended" | "disconnected"> {
    const [row] = await this.#db.query<{ suspended: boolean; blocked: boolean | null }>(
      `SELECT EXISTS (SELECT 1 FROM suspensions WHERE person = $1) AS suspended,
              (SELECT blocked_at IS NOT NULL FROM connections WHERE person = $1 AND client_id = $2) AS blocked`,
      [person, clientId],
    );
    return row?.suspended ? "suspended" : row?.blocked ? "disconnected" : "ok";
  }

  async isSuspended(person: string): Promise<boolean> {
    return (await this.#db.query("SELECT 1 FROM suspensions WHERE person = $1", [person])).length > 0;
  }

  /** Does `write` now and then, not on every request. Losing one in a crash does no harm. */
  #sometimes(key: string, write: () => Promise<unknown>) {
    if ((this.#remembered.get(key) ?? 0) > Date.now() - REMEMBER_EVERY_MS) return;
    if (this.#remembered.size > 10_000) this.#remembered.clear();
    this.#remembered.set(key, Date.now());
    void write().catch((err) => console.error("admission:", err.message));
  }

  /** Notes which app acted for whom, for the person's list of connected apps. The name is what the app calls itself. */
  seen(person: string, clientId: string, clientName: string) {
    this.#sometimes(`c ${person} ${clientId}`, () =>
      this.#db.queryRelaxed(
        `INSERT INTO connections (person, client_id, client_name) VALUES ($1, $2, $3)
         ON CONFLICT (person, client_id) DO UPDATE SET last_seen = now(), client_name = $3`,
        [person, clientId, oneLine(clientName, 80)],
      ),
    );
  }

  /**
   * Keeps the groups that the identity system last reported, for decisions that are made without a token at hand.
   * Waited for when there is something new to write, because such a decision can follow within milliseconds.
   */
  async remember(person: string, groups: readonly string[]): Promise<void> {
    const key = `g ${person} ${groups.join("\\n")}`;
    if ((this.#remembered.get(key) ?? 0) > Date.now() - REMEMBER_EVERY_MS) return;
    await this.#db.queryRelaxed(
      `INSERT INTO memberships (person, groups) VALUES ($1, $2::jsonb)
       ON CONFLICT (person) DO UPDATE SET groups = $2::jsonb, seen_at = now()`,
      [person, JSON.stringify(groups)],
    );
    if (this.#remembered.size > 10_000) this.#remembered.clear();
    this.#remembered.set(key, Date.now());
  }

  async groupsOf(person: string): Promise<string[]> {
    const [row] = await this.#db.query<{ groups: string[] }>("SELECT groups FROM memberships WHERE person = $1", [
      person,
    ]);
    return row?.groups ?? [];
  }

  connections(person: string) {
    return this.#db.query<Connection>(
      "SELECT * FROM connections WHERE person = $1 ORDER BY last_seen DESC, client_id",
      [person],
    );
  }

  /** True when there was such a connection. */
  async setBlocked(person: string, clientId: string, blocked: boolean): Promise<boolean> {
    const rows = await this.#db.query(
      `UPDATE connections SET blocked_at = CASE WHEN $3 THEN COALESCE(blocked_at, now()) END
       WHERE person = $1 AND client_id = $2 RETURNING 1`,
      [person, clientId, blocked],
    );
    return rows.length > 0;
  }

  suspensions() {
    return this.#db.query<Suspension>("SELECT * FROM suspensions ORDER BY suspended_at DESC");
  }

  async suspend(person: string, by: string, reason: string): Promise<void> {
    await this.#db.query(
      `INSERT INTO suspensions (person, suspended_by, reason) VALUES ($1, $2, $3) ON CONFLICT (person) DO NOTHING`,
      [person, by, oneLine(reason, 200)],
    );
    // Whoever is signed in to the console as this person is signed out.
    await this.#db.query("DELETE FROM console_sessions WHERE person = $1", [person]);
  }

  async reinstate(person: string): Promise<void> {
    await this.#db.query("DELETE FROM suspensions WHERE person = $1", [person]);
  }
}

export interface AgentKey {
  id: string;
  agent: string;
  created_by: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  last_used: Date | null;
}

export const AGENT_KEY_PREFIX = "bck_";
const digest = (key: string) => createHash("sha256").update(key).digest("hex");

/**
 * Keys for programs that work without a person in front of them. Only a digest is stored: a key is shown once, when
 * it is made, and cannot be read out again.
 */
export class AgentKeys {
  readonly #db: Database;
  readonly #touched = new Map<string, number>();

  constructor(db: Database) {
    this.#db = db;
  }

  async create(agent: string, by: string, days = 90): Promise<{ id: string; key: string }> {
    const id = randomBytes(6).toString("hex");
    const key = `${AGENT_KEY_PREFIX}${id}_${randomBytes(32).toString("base64url")}`;
    await this.#db.query(
      `INSERT INTO agent_keys (id, agent, hash, created_by, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))`,
      [id, agent, digest(key), by, days],
    );
    return { id, key };
  }

  /** The agent that a key belongs to, or null when the key is unknown, revoked or too old. */
  async find(key: string): Promise<{ id: string; agent: string; expires_at: Date } | null> {
    const [row] = await this.#db.query<AgentKey>(
      "SELECT * FROM agent_keys WHERE hash = $1 AND revoked_at IS NULL AND expires_at > now()",
      [digest(key)],
    );
    if (!row) return null;
    if ((this.#touched.get(row.id) ?? 0) < Date.now() - REMEMBER_EVERY_MS) {
      this.#touched.set(row.id, Date.now());
      void this.#db.queryRelaxed("UPDATE agent_keys SET last_used = now() WHERE id = $1", [row.id]).catch(() => {});
    }
    return row;
  }

  list() {
    return this.#db.query<AgentKey>(
      "SELECT id, agent, created_by, created_at, expires_at, revoked_at, last_used FROM agent_keys ORDER BY created_at DESC",
    );
  }

  async revoke(id: string): Promise<boolean> {
    const rows = await this.#db.query(
      "UPDATE agent_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING 1",
      [id],
    );
    return rows.length > 0;
  }
}
