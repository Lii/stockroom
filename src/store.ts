// The event log in SQLite.
//
// Events are the only thing written. On start-up they are replayed into an
// engine, and before each new event the store catches up on anything another
// process wrote, inside a write transaction, so several servers can share one
// database file without their views drifting apart.
//
// Clients can send an idempotency key with an event. Retrying a request with
// the same key returns the original result instead of, say, receiving the
// same delivery twice; reusing a key for a different event is refused.

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Engine, StockError, type Event, type Movement, type Stamped } from "./engine";

export interface Recorded {
  event: Stamped;
  movements: Movement[];
  /** True when this was a retry of an event already recorded with the same idempotency key. */
  replayed: boolean;
}

export class Store {
  private current = new Engine();
  private readonly db: DatabaseSync;

  /** The current state. Replaced wholesale if it ever has to be rebuilt, so do not hold on to it. */
  get engine(): Engine {
    return this.current;
  }

  constructor(path = ":memory:", private readonly now: () => Date = () => new Date()) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        key TEXT UNIQUE,
        digest TEXT NOT NULL,
        data TEXT NOT NULL
      );
    `);
    this.catchUp();
  }

  /** Records an event, or throws StockError and records nothing. */
  record(event: Event, idempotencyKey?: string): Recorded {
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 200)) {
      throw new StockError("the idempotency key must be 1 to 200 characters");
    }
    const digest = createHash("sha256").update(canonical(event)).digest("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.catchUp();
      if (idempotencyKey !== undefined) {
        const row = this.db.prepare("SELECT seq, digest FROM events WHERE key = ?").get(idempotencyKey);
        if (row) {
          if (row.digest !== digest) throw new StockError("this idempotency key was already used for a different request", "conflict");
          this.db.exec("COMMIT");
          const seq = Number(row.seq);
          return { event: this.load(seq), movements: this.engine.movements.filter((m) => m.seq === seq), replayed: true };
        }
      }
      const seq = this.engine.sequence + 1;
      let at = this.now().toISOString();
      // Clocks can step backwards; the log must not.
      const last = this.db.prepare("SELECT at FROM events ORDER BY seq DESC LIMIT 1").get();
      if (last && (last.at as string) > at) at = last.at as string;
      const stamped = { ...event, seq, at, ...(idempotencyKey !== undefined ? { key: idempotencyKey } : {}) } as Stamped;
      const movements = this.engine.apply(stamped);
      try {
        this.db.prepare("INSERT INTO events (seq, at, key, digest, data) VALUES (?, ?, ?, ?, ?)").run(seq, at, idempotencyKey ?? null, digest, JSON.stringify(event));
        this.db.exec("COMMIT");
      } catch (error) {
        // The engine has already changed, so it can no longer be trusted: rebuild it from the log.
        this.rebuild();
        throw error;
      }
      return { event: stamped, movements, replayed: false };
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Every recorded event in order, for audits and exports. */
  events(afterSeq = 0, limit = 1000): Stamped[] {
    return this.db
      .prepare("SELECT seq, at, key, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(afterSeq, limit)
      .map((row) => toStamped(row));
  }

  close(): void {
    this.db.close();
  }

  private load(seq: number): Stamped {
    return toStamped(this.db.prepare("SELECT seq, at, key, data FROM events WHERE seq = ?").get(seq)!);
  }

  /** Applies events written since the engine last looked, by this process or another one. */
  private catchUp(): void {
    for (const row of this.db.prepare("SELECT seq, at, key, data FROM events WHERE seq > ? ORDER BY seq").all(this.engine.sequence)) {
      this.engine.apply(toStamped(row));
    }
  }

  private rebuild(): void {
    this.current = new Engine();
    this.catchUp();
  }
}

function toStamped(row: Record<string, unknown>): Stamped {
  return { ...(JSON.parse(row.data as string) as Event), seq: Number(row.seq), at: row.at as string, ...(row.key ? { key: row.key as string } : {}) };
}

/** JSON with sorted keys, so the same request always has the same digest. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
