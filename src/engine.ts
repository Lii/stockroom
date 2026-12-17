// The inventory ledger.
//
// Every change to stock is an event: receiving goods, shipping them, moving
// them between locations, counting them, reserving them for an order, raising
// and receiving purchase orders. The engine applies events one at a time and
// keeps the current state in memory; the store writes the same events to
// SQLite and replays them on start-up, so the state can always be rebuilt from
// the log and every number in a report can be traced to the events behind it.
//
// Stock is held in parcels: a quantity of one receipt (a lot) at one location.
// A lot keeps its cost and expiry date wherever it is moved, so moving half a
// pallet to the shop floor does not lose track of what it cost or when it
// expires. Money is in integer cents throughout, so reports add up exactly.

export type Costing = "fifo" | "average";

export interface Item {
  sku: string;
  name: string;
  /** fifo: the cost of what leaves is the cost of the lots it came from. average: the running average cost. */
  costing: Costing;
  /** Perishable items are picked earliest-expiry first, and expired stock is never shipped. */
  perishable: boolean;
  /** Planning inputs. */
  leadTimeDays: number;
  serviceLevel: number;
  orderCost: number;
  holdingRate: number;
  packSize: number;
  minOrder: number;
}

export type ItemInput = Pick<Item, "sku" | "name"> & Partial<Omit<Item, "sku" | "name">>;

export const ITEM_DEFAULTS: Omit<Item, "sku" | "name"> = {
  costing: "fifo",
  perishable: false,
  leadTimeDays: 7,
  serviceLevel: 0.95,
  orderCost: 2500,
  holdingRate: 0.25,
  packSize: 1,
  minOrder: 0,
};

export type Event =
  | ({ type: "item" } & ItemInput)
  | { type: "receive"; sku: string; location: string; qty: number; unitCost: number; lot?: string; expires?: string; po?: string }
  | { type: "ship"; sku: string; location: string; qty: number; order?: string }
  | { type: "transfer"; sku: string; from: string; to: string; qty: number }
  | { type: "count"; sku: string; location: string; counted: number }
  | { type: "reserve"; order: string; sku: string; location: string; qty: number }
  | { type: "release"; order: string }
  | { type: "po"; id: string; sku: string; qty: number; unitCost: number; due?: string }
  | { type: "po-close"; id: string }
  | { type: "expire"; location?: string };

export type Stamped = Event & { seq: number; at: string; key?: string };

export type MovementKind = "receive" | "ship" | "transfer-out" | "transfer-in" | "count-loss" | "count-gain" | "expired";

/** One line of the stock ledger. Quantities and values are signed: negative leaves stock. */
export interface Movement {
  seq: number;
  at: string;
  kind: MovementKind;
  sku: string;
  location: string;
  lot: string;
  qty: number;
  value: number;
  ref?: string;
  /** For receipts of dated stock: the expiry date. */
  expires?: string;
}

export interface Parcel {
  lot: string;
  /** The receipt's sequence number, which orders lots oldest first. */
  received: number;
  code?: string;
  location: string;
  qty: number;
  unitCost: number;
  expires?: string;
}

export interface PurchaseOrder {
  id: string;
  sku: string;
  qty: number;
  received: number;
  unitCost: number;
  due?: string;
  status: "open" | "closed";
}

interface Reservation {
  sku: string;
  location: string;
  qty: number;
}

/** The event is not allowed: not enough stock, an unknown item, and so on. Nothing was changed. */
export class StockError extends Error {
  constructor(message: string, readonly code: string = "invalid") {
    super(message);
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function positiveInt(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new StockError(`${name} must be a whole number above zero`);
  return value as number;
}

function nonNegativeInt(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new StockError(`${name} must be a whole number, zero or more`);
  return value as number;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 120) throw new StockError(`${name} is required`);
  return value;
}

export class Engine {
  private readonly items = new Map<string, Item>();
  /** Parcels by sku. */
  private readonly parcels = new Map<string, Parcel[]>();
  /** Running totals for average-cost items. */
  private readonly average = new Map<string, { qty: number; value: number }>();
  /** The cost of the most recent receipt, used to value stock found in a count. */
  private readonly lastCost = new Map<string, number>();
  private readonly reservations = new Map<string, Reservation[]>();
  private readonly orders = new Map<string, PurchaseOrder>();
  readonly movements: Movement[] = [];
  private lastAt = "";
  sequence = 0;

  // ---- Reading -----------------------------------------------------------

  item(sku: string): Item | undefined {
    return this.items.get(sku);
  }

  listItems(): Item[] {
    return [...this.items.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  }

  lots(sku: string, location?: string): Parcel[] {
    return (this.parcels.get(sku) ?? []).filter((p) => !location || p.location === location).map((p) => ({ ...p }));
  }

  onHand(sku: string, location?: string): number {
    return this.lots(sku, location).reduce((sum, p) => sum + p.qty, 0);
  }

  reserved(sku: string, location?: string): number {
    let total = 0;
    for (const lines of this.reservations.values()) for (const r of lines) if (r.sku === sku && (!location || r.location === location)) total += r.qty;
    return total;
  }

  /** What can still be promised to a new order: unexpired stock that is not already reserved. */
  available(sku: string, location: string, on = this.today()): number {
    return this.sellable(sku, location, on) - this.reserved(sku, location);
  }

  onOrder(sku: string): number {
    let total = 0;
    for (const po of this.orders.values()) if (po.sku === sku && po.status === "open") total += po.qty - po.received;
    return total;
  }

  purchaseOrders(): PurchaseOrder[] {
    return [...this.orders.values()].map((po) => ({ ...po }));
  }

  locations(sku?: string): string[] {
    const found = new Set<string>();
    for (const [key, list] of this.parcels) if (!sku || key === sku) for (const p of list) found.add(p.location);
    return [...found].sort();
  }

  /** The value of stock on hand, in cents. */
  value(sku: string): number {
    const item = this.items.get(sku);
    if (!item) return 0;
    if (item.costing === "average") return this.average.get(sku)?.value ?? 0;
    return (this.parcels.get(sku) ?? []).reduce((sum, p) => sum + p.qty * p.unitCost, 0);
  }

  today(): string {
    return this.lastAt ? this.lastAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  }

  // ---- Changing ----------------------------------------------------------

  /**
   * Applies one event. Either the whole event takes effect or, if it is not
   * allowed, a StockError is thrown and nothing changes. Returns the stock
   * movements it caused.
   */
  apply(event: Stamped): Movement[] {
    if (event.at < this.lastAt) throw new StockError("events must be applied in time order");
    const before = this.movements.length;
    const run = this.plan(event);
    run();
    this.lastAt = event.at;
    this.sequence = event.seq;
    return this.movements.slice(before);
  }

  /** Validates an event and returns the function that applies it. Validation never changes state. */
  private plan(e: Stamped): () => void {
    const today = e.at.slice(0, 10);
    switch (e.type) {
      case "item": {
        text(e.sku, "sku");
        text(e.name, "name");
        const existing = this.items.get(e.sku);
        const given = Object.fromEntries(Object.keys(ITEM_DEFAULTS).filter((k) => (e as Record<string, unknown>)[k] !== undefined).map((k) => [k, (e as Record<string, unknown>)[k]]));
        const item = { ...ITEM_DEFAULTS, ...existing, ...given, sku: e.sku, name: e.name } as Item;
        if (item.costing !== "fifo" && item.costing !== "average") throw new StockError("costing must be fifo or average");
        if (existing && existing.costing !== item.costing && this.onHand(e.sku) > 0) throw new StockError("the costing method can only change when there is no stock");
        if (!(item.serviceLevel > 0.5 && item.serviceLevel < 1)) throw new StockError("serviceLevel must be between 0.5 and 1");
        nonNegativeInt(item.leadTimeDays, "leadTimeDays");
        nonNegativeInt(item.orderCost, "orderCost");
        positiveInt(item.packSize, "packSize");
        nonNegativeInt(item.minOrder, "minOrder");
        if (!(item.holdingRate > 0 && item.holdingRate <= 5)) throw new StockError("holdingRate must be a yearly fraction above zero");
        item.perishable = Boolean(item.perishable);
        return () => {
          this.items.set(item.sku, item);
          if (!this.parcels.has(item.sku)) this.parcels.set(item.sku, []);
        };
      }

      case "receive": {
        const item = this.need(e.sku);
        text(e.location, "location");
        positiveInt(e.qty, "qty");
        nonNegativeInt(e.unitCost, "unitCost");
        if (e.expires !== undefined && !DATE.test(e.expires)) throw new StockError("expires must be a date, YYYY-MM-DD");
        if (item.perishable && !e.expires) throw new StockError(`${e.sku} is perishable, so receipts need an expiry date`);
        let po: PurchaseOrder | undefined;
        if (e.po !== undefined) {
          po = this.orders.get(e.po);
          if (!po) throw new StockError(`there is no purchase order ${e.po}`, "not_found");
          if (po.sku !== e.sku) throw new StockError(`purchase order ${e.po} is for ${po.sku}, not ${e.sku}`);
          if (po.status !== "open") throw new StockError(`purchase order ${e.po} is closed`);
          if (e.qty > po.qty - po.received) throw new StockError(`purchase order ${e.po} has only ${po.qty - po.received} left to receive`);
        }
        return () => {
          const lot = String(e.seq);
          this.parcels.get(e.sku)!.push({ lot, received: e.seq, code: e.lot, location: e.location, qty: e.qty, unitCost: e.unitCost, expires: e.expires });
          this.lastCost.set(e.sku, e.unitCost);
          const value = e.qty * e.unitCost;
          if (item.costing === "average") this.addAverage(e.sku, e.qty, value);
          if (po) {
            po.received += e.qty;
            if (po.received === po.qty) po.status = "closed";
          }
          this.record(e, "receive", e.sku, e.location, lot, e.qty, value, e.po, e.expires);
        };
      }

      case "ship": {
        const item = this.need(e.sku);
        text(e.location, "location");
        positiveInt(e.qty, "qty");
        const mine = e.order ? (this.reservations.get(e.order) ?? []).filter((r) => r.sku === e.sku && r.location === e.location) : [];
        const ownReserved = mine.reduce((sum, r) => sum + r.qty, 0);
        const free = this.available(e.sku, e.location, today) + ownReserved;
        if (e.qty > free) {
          const reserved = this.reserved(e.sku, e.location) - ownReserved;
          throw new StockError(
            `only ${Math.max(0, free)} of ${e.sku} can be shipped from ${e.location}` + (reserved > 0 ? ` (${reserved} more is reserved for other orders)` : ""),
            "insufficient_stock",
          );
        }
        const picks = this.pick(item, e.location, e.qty, today);
        return () => {
          this.take(item, picks, e, "ship", e.order);
          let left = e.qty;
          for (const r of mine) {
            const used = Math.min(left, r.qty);
            r.qty -= used;
            left -= used;
          }
          if (e.order) this.tidy(e.order);
        };
      }

      case "transfer": {
        const item = this.need(e.sku);
        text(e.from, "from");
        text(e.to, "to");
        positiveInt(e.qty, "qty");
        if (e.from === e.to) throw new StockError("from and to must be different locations");
        // Reserved stock stays put; expired stock can still be moved (to a quarantine shelf, say).
        const free = this.onHand(e.sku, e.from) - Math.max(0, this.reserved(e.sku, e.from));
        if (e.qty > free) throw new StockError(`only ${Math.max(0, free)} of ${e.sku} at ${e.from} is free to move`, "insufficient_stock");
        const picks = this.pick(item, e.from, e.qty, null);
        return () => {
          for (const [parcel, qty] of picks) {
            parcel.qty -= qty;
            const value = this.parcelValue(item, parcel, qty);
            this.record(e, "transfer-out", e.sku, e.from, parcel.lot, -qty, -value);
            const list = this.parcels.get(e.sku)!;
            const there = list.find((p) => p.lot === parcel.lot && p.location === e.to);
            if (there) there.qty += qty;
            else list.push({ ...parcel, location: e.to, qty });
            this.record(e, "transfer-in", e.sku, e.to, parcel.lot, qty, value);
          }
          this.prune(e.sku);
        };
      }

      case "count": {
        const item = this.need(e.sku);
        text(e.location, "location");
        nonNegativeInt(e.counted, "counted");
        const difference = e.counted - this.onHand(e.sku, e.location);
        if (difference < 0) {
          // Stock that cannot be found is assumed to be the stock that would have been picked next.
          const picks = this.pick(item, e.location, -difference, null);
          return () => this.take(item, picks, e, "count-loss");
        }
        if (difference > 0) {
          const unitCost = this.unitCostFor(item);
          return () => {
            const lot = String(e.seq);
            this.parcels.get(e.sku)!.push({ lot, received: e.seq, code: "count", location: e.location, qty: difference, unitCost });
            const value = difference * unitCost;
            if (item.costing === "average") this.addAverage(e.sku, difference, value);
            this.record(e, "count-gain", e.sku, e.location, lot, difference, value);
          };
        }
        return () => {};
      }

      case "reserve": {
        this.need(e.sku);
        text(e.order, "order");
        text(e.location, "location");
        positiveInt(e.qty, "qty");
        const free = this.available(e.sku, e.location, today);
        if (e.qty > free) throw new StockError(`only ${Math.max(0, free)} of ${e.sku} at ${e.location} is available to reserve`, "insufficient_stock");
        return () => {
          const lines = this.reservations.get(e.order) ?? [];
          const line = lines.find((r) => r.sku === e.sku && r.location === e.location);
          if (line) line.qty += e.qty;
          else lines.push({ sku: e.sku, location: e.location, qty: e.qty });
          this.reservations.set(e.order, lines);
        };
      }

      case "release": {
        text(e.order, "order");
        if (!this.reservations.has(e.order)) throw new StockError(`order ${e.order} has nothing reserved`, "not_found");
        return () => void this.reservations.delete(e.order);
      }

      case "po": {
        this.need(e.sku);
        text(e.id, "id");
        positiveInt(e.qty, "qty");
        nonNegativeInt(e.unitCost, "unitCost");
        if (e.due !== undefined && !DATE.test(e.due)) throw new StockError("due must be a date, YYYY-MM-DD");
        if (this.orders.has(e.id)) throw new StockError(`purchase order ${e.id} already exists`, "conflict");
        return () => void this.orders.set(e.id, { id: e.id, sku: e.sku, qty: e.qty, received: 0, unitCost: e.unitCost, due: e.due, status: "open" });
      }

      case "po-close": {
        const po = this.orders.get(e.id);
        if (!po) throw new StockError(`there is no purchase order ${e.id}`, "not_found");
        return () => void (po.status = "closed");
      }

      case "expire": {
        // Writes off everything that expired before today, so it stops counting as stock.
        const work: [Item, [Parcel, number][]][] = [];
        for (const [sku, list] of this.parcels) {
          const item = this.items.get(sku)!;
          const gone = list.filter((p) => p.expires && p.expires < today && (!e.location || p.location === e.location));
          if (gone.length > 0) work.push([item, gone.map((p) => [p, p.qty])]);
        }
        return () => {
          for (const [item, picks] of work) this.take(item, picks, e, "expired");
        };
      }

      default:
        throw new StockError(`unknown event type ${(e as { type: unknown }).type}`);
    }
  }

  // ---- Helpers -----------------------------------------------------------

  private need(sku: unknown): Item {
    const item = typeof sku === "string" ? this.items.get(sku) : undefined;
    if (!item) throw new StockError(`there is no item ${String(sku)}`, "not_found");
    return item;
  }

  /** Stock at a location that is not past its expiry date. */
  private sellable(sku: string, location: string, on: string): number {
    return (this.parcels.get(sku) ?? []).filter((p) => p.location === location && !(p.expires && p.expires < on)).reduce((sum, p) => sum + p.qty, 0);
  }

  /**
   * Chooses which parcels stock leaves from: earliest expiry first for
   * perishable items, oldest receipt first for everything else. With a date,
   * expired parcels are skipped. Returns [parcel, quantity] pairs.
   */
  private pick(item: Item, location: string, qty: number, on: string | null): [Parcel, number][] {
    const candidates = (this.parcels.get(item.sku) ?? []).filter((p) => p.location === location && p.qty > 0 && !(on && p.expires && p.expires < on));
    candidates.sort((a, b) => {
      if (item.perishable && a.expires !== b.expires) return (a.expires ?? "9999") < (b.expires ?? "9999") ? -1 : 1;
      return a.received - b.received;
    });
    const picks: [Parcel, number][] = [];
    let left = qty;
    for (const parcel of candidates) {
      if (left === 0) break;
      const used = Math.min(left, parcel.qty);
      picks.push([parcel, used]);
      left -= used;
    }
    if (left > 0) throw new StockError(`not enough ${item.sku} at ${location}`, "insufficient_stock");
    return picks;
  }

  /** Removes picked stock and records what it was worth. */
  private take(item: Item, picks: [Parcel, number][], e: Stamped, kind: MovementKind, ref?: string): void {
    for (const [parcel, qty] of picks) {
      const value = this.parcelValue(item, parcel, qty);
      parcel.qty -= qty;
      if (item.costing === "average") {
        const avg = this.average.get(item.sku)!;
        avg.qty -= qty;
        avg.value -= value;
      }
      this.record(e, kind, item.sku, parcel.location, parcel.lot, -qty, -value, ref);
    }
    this.prune(item.sku);
  }

  /**
   * What a quantity from a parcel is worth. For FIFO, its own cost. For
   * average cost, a share of the running total, and the whole remainder when
   * the last unit goes, so rounding never leaves value behind with no stock.
   */
  private parcelValue(item: Item, parcel: Parcel, qty: number): number {
    if (item.costing === "fifo") return qty * parcel.unitCost;
    const avg = this.average.get(item.sku)!;
    return qty === avg.qty ? avg.value : Math.round((avg.value * qty) / avg.qty);
  }

  private addAverage(sku: string, qty: number, value: number): void {
    const avg = this.average.get(sku) ?? { qty: 0, value: 0 };
    avg.qty += qty;
    avg.value += value;
    this.average.set(sku, avg);
  }

  private unitCostFor(item: Item): number {
    const avg = this.average.get(item.sku);
    if (item.costing === "average" && avg && avg.qty > 0) return Math.round(avg.value / avg.qty);
    return this.lastCost.get(item.sku) ?? 0;
  }

  private prune(sku: string): void {
    const list = this.parcels.get(sku)!;
    this.parcels.set(sku, list.filter((p) => p.qty > 0));
  }

  private tidy(order: string): void {
    const lines = (this.reservations.get(order) ?? []).filter((r) => r.qty > 0);
    if (lines.length === 0) this.reservations.delete(order);
    else this.reservations.set(order, lines);
  }

  private record(e: Stamped, kind: MovementKind, sku: string, location: string, lot: string, qty: number, value: number, ref?: string, expires?: string): void {
    this.movements.push({ seq: e.seq, at: e.at, kind, sku, location, lot, qty, value, ...(ref ? { ref } : {}), ...(expires ? { expires } : {}) });
  }
}
