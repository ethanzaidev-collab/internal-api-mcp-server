import type { Database } from "./database.ts";

export interface RateLimit {
  perMinute: number;
  /** How many calls may come at once after a quiet time. */
  burst: number;
}

/** A token bucket per person, kept in the database so that all instances together keep to one limit. */
export class RateLimiter {
  readonly #db: Database;
  readonly #limit: RateLimit;

  constructor(db: Database, limit: RateLimit) {
    this.#db = db;
    this.#limit = limit;
  }

  async allow(person: string): Promise<boolean> {
    const refilled = `LEAST($2, r.tokens + GREATEST(0, EXTRACT(EPOCH FROM clock_timestamp() - r.updated_at)) * $3)`;
    const rows = await this.#db.queryRelaxed(
      `INSERT INTO rate_limits AS r (person, tokens, updated_at)
       VALUES ($1, $2::double precision - 1, clock_timestamp())
       ON CONFLICT (person) DO UPDATE SET tokens = ${refilled} - 1, updated_at = clock_timestamp()
       WHERE ${refilled} >= 1
       RETURNING tokens`,
      [person, this.#limit.burst, this.#limit.perMinute / 60],
    );
    return rows.length === 1;
  }

  get message() {
    return `Rate limit: more than ${this.#limit.perMinute} calls a minute. Wait a moment, then go on with fewer calls.`;
  }
}
