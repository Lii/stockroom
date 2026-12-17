// The HTTP API. Every request needs the API key, when one is set, as
// "Authorization: Bearer <key>". Requests that change stock accept an
// Idempotency-Key header, so a client can safely retry them.
//
//   PUT  /items/:sku                   create or update an item
//   GET  /items                        GET /items/:sku (with stock by location and lots)
//   POST /receipts                     { sku, location, qty, unitCost, lot?, expires?, po? }
//   POST /shipments                    { sku, location, qty, order? }
//   POST /transfers                    { sku, from, to, qty }
//   POST /counts                       { sku, location, counted }
//   POST /reservations                 { order, sku, location, qty }
//   DELETE /reservations/:order        release everything an order holds
//   POST /purchase-orders              { id, sku, qty, unitCost, due? }
//   POST /purchase-orders/:id/close    GET /purchase-orders
//   POST /expire                       { location? } write off stock past its date
//
//   GET  /valuation                    GET /cost-of-goods?from=&to=
//   GET  /expiring?days=30             GET /reorder
//   GET  /movements?sku=&limit=        GET /events?after=

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StockError, type Event } from "./engine";
import { addDays, costOfGoods, expiring, reorderPlan, valuation } from "./plan";
import { type Store } from "./store";

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = "error") {
    super(message);
  }
}

const STATUS: Record<string, number> = { invalid: 400, not_found: 404, conflict: 409, insufficient_stock: 409 };

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 100_000) throw new HttpError(413, "request body is too large");
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new HttpError(400, "body must be JSON", "invalid");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "body must be a JSON object", "invalid");
  return body as Record<string, unknown>;
}

function authorized(req: IncomingMessage, key: string | undefined): boolean {
  if (!key) return true;
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(key);
  return given.length === want.length && timingSafeEqual(given, want);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, (_, v) => (v === Infinity ? null : v));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function date(value: string | null, fallback: string, name: string): string {
  if (value === null) return fallback;
  if (!DATE.test(value)) throw new HttpError(400, `${name} must be a date, YYYY-MM-DD`, "invalid");
  return value;
}

/** Keeps only the fields an event type takes, so unknown fields cannot sneak into the log. */
function pick(body: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((f) => body[f] !== undefined).map((f) => [f, body[f]]));
}

const ROUTES: Record<string, [Event["type"], string[]]> = {
  "/receipts": ["receive", ["sku", "location", "qty", "unitCost", "lot", "expires", "po"]],
  "/shipments": ["ship", ["sku", "location", "qty", "order"]],
  "/transfers": ["transfer", ["sku", "from", "to", "qty"]],
  "/counts": ["count", ["sku", "location", "counted"]],
  "/reservations": ["reserve", ["order", "sku", "location", "qty"]],
  "/purchase-orders": ["po", ["id", "sku", "qty", "unitCost", "due"]],
  "/expire": ["expire", ["location"]],
};

const ITEM_FIELDS = ["name", "costing", "perishable", "leadTimeDays", "serviceLevel", "orderCost", "holdingRate", "packSize", "minOrder"];

export function createApp(store: Store, options: { apiKey?: string } = {}) {
  const write = (res: ServerResponse, req: IncomingMessage, event: Event, status = 201) => {
    const key = req.headers["idempotency-key"];
    const result = store.record(event, typeof key === "string" ? key : undefined);
    send(res, result.replayed ? 200 : status, { seq: result.event.seq, at: result.event.at, movements: result.movements, replayed: result.replayed });
  };

  return createServer(async (req, res) => {
    try {
      if (!authorized(req, options.apiKey)) throw new HttpError(401, "a valid API key is required", "unauthorized");
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const engine = store.engine;
      const method = req.method ?? "GET";
      let m: RegExpMatchArray | null;

      if (method === "GET" && path === "/health") return send(res, 200, { ok: true, sequence: engine.sequence });

      if ((m = path.match(/^\/items\/([^/]+)$/))) {
        const sku = decodeURIComponent(m[1]);
        if (method === "PUT") return write(res, req, { type: "item", sku, ...pick(await readJson(req), ITEM_FIELDS) } as Event, 200);
        if (method === "GET") {
          const item = engine.item(sku);
          if (!item) throw new HttpError(404, `there is no item ${sku}`, "not_found");
          const locations = engine.locations(sku).map((location) => ({
            location,
            onHand: engine.onHand(sku, location),
            reserved: engine.reserved(sku, location),
            available: engine.available(sku, location),
          }));
          return send(res, 200, { item, onHand: engine.onHand(sku), value: engine.value(sku), onOrder: engine.onOrder(sku), locations, lots: engine.lots(sku) });
        }
      }
      if (method === "GET" && path === "/items") return send(res, 200, engine.listItems().map((item) => ({ ...item, onHand: engine.onHand(item.sku), available: engine.locations(item.sku).reduce((s, l) => s + engine.available(item.sku, l), 0) })));

      if (method === "POST" && ROUTES[path]) {
        const [type, fields] = ROUTES[path];
        return write(res, req, { type, ...pick(await readJson(req), fields) } as Event);
      }
      if (method === "DELETE" && (m = path.match(/^\/reservations\/([^/]+)$/))) return write(res, req, { type: "release", order: decodeURIComponent(m[1]) }, 200);
      if (method === "POST" && (m = path.match(/^\/purchase-orders\/([^/]+)\/close$/))) return write(res, req, { type: "po-close", id: decodeURIComponent(m[1]) }, 200);
      if (method === "GET" && path === "/purchase-orders") return send(res, 200, engine.purchaseOrders());

      if (method === "GET" && path === "/valuation") return send(res, 200, valuation(engine));
      if (method === "GET" && path === "/cost-of-goods") {
        const today = engine.today();
        const from = date(url.searchParams.get("from"), `${today.slice(0, 7)}-01`, "from");
        const to = date(url.searchParams.get("to"), addDays(today, 1), "to");
        return send(res, 200, { from, to, ...costOfGoods(engine, from, to) });
      }
      if (method === "GET" && path === "/expiring") {
        const days = Number(url.searchParams.get("days") ?? 30);
        if (!Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, "days must be a whole number from 0 to 3650", "invalid");
        return send(res, 200, expiring(engine, days));
      }
      if (method === "GET" && path === "/reorder") {
        const lines = reorderPlan(engine);
        return send(res, 200, { lines, toOrder: lines.filter((l) => l.orderQty > 0).length, value: lines.reduce((s, l) => s + l.orderValue, 0) });
      }
      if (method === "GET" && path === "/movements") {
        const sku = url.searchParams.get("sku");
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
        return send(res, 200, engine.movements.filter((mv) => !sku || mv.sku === sku).slice(-limit).reverse());
      }
      if (method === "GET" && path === "/events") {
        const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
        return send(res, 200, store.events(after));
      }
      throw new HttpError(404, "no such endpoint", "not_found");
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.code, message: error.message });
      if (error instanceof StockError) return send(res, STATUS[error.code] ?? 400, { error: error.code, message: error.message });
      console.error(error);
      return send(res, 500, { error: "internal", message: "something went wrong" });
    }
  });
}
