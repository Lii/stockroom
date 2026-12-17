// Reports and the reorder plan, built from the engine's state and ledger.

import { type Engine, type Item, type Movement } from "./engine";
import { economicOrderQuantity, forecast, safetyStock, type Forecast } from "./forecast";

const DAY = 86_400_000;

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** Units shipped per day for the `days` days before `asOf` (oldest first, zeros included). */
export function dailyDemand(movements: Movement[], sku: string, asOf: string, days: number): number[] {
  const start = addDays(asOf, -days);
  const totals = new Array<number>(days).fill(0);
  for (const m of movements) {
    if (m.sku !== sku || m.kind !== "ship") continue;
    const day = m.at.slice(0, 10);
    if (day < start || day >= asOf) continue;
    totals[Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY)] += -m.qty;
  }
  return totals;
}

export interface ReorderLine {
  sku: string;
  name: string;
  forecast: Forecast;
  onHand: number;
  reserved: number;
  onOrder: number;
  /** On hand, less reserved, plus on order: what will be there to sell. */
  position: number;
  safetyStock: number;
  reorderPoint: number;
  economicOrderQuantity: number;
  /** For perishables: days from delivery to expiry on the last receipt, which caps how much is worth ordering at once. */
  shelfLifeDays?: number;
  /** Days until the stock position runs out at the forecast rate. */
  daysOfCover: number;
  /** How many to order now, rounded to the pack size: zero when stock is above the reorder point. */
  orderQty: number;
  orderValue: number;
  reason: string;
}

export interface PlanOptions {
  asOf?: string;
  historyDays?: number;
  alpha?: number;
}

/**
 * For each item: forecast demand, set the reorder point to cover demand over
 * the lead time plus safety stock, and when the stock position is at or
 * below it, order enough to get back above it, at least an economic order
 * quantity, in whole packs and no less than the supplier's minimum.
 */
export function reorderPlan(engine: Engine, options: PlanOptions = {}): ReorderLine[] {
  const asOf = options.asOf ?? addDays(engine.today(), 1);
  const historyDays = options.historyDays ?? 90;
  return engine.listItems().map((item) => planItem(engine, item, asOf, historyDays, options.alpha ?? 0.2));
}

function planItem(engine: Engine, item: Item, asOf: string, historyDays: number, alpha: number): ReorderLine {
  // Days before the item was first stocked are not days with no demand, so they are left out.
  const first = engine.movements.find((m) => m.sku === item.sku);
  const stocked = first ? Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${first.at.slice(0, 10)}T00:00:00Z`)) / DAY) : 0;
  const f = forecast(dailyDemand(engine.movements, item.sku, asOf, Math.max(0, Math.min(historyDays, stocked))), alpha);
  const onHand = engine.onHand(item.sku);
  const reserved = engine.reserved(item.sku);
  const onOrder = engine.onOrder(item.sku);
  const position = onHand - reserved + onOrder;
  const safety = Math.ceil(safetyStock(f.sigma, item.leadTimeDays, item.serviceLevel));
  const reorderPoint = Math.ceil(f.daily * item.leadTimeDays) + safety;
  const unitCost = costPerUnit(engine, item);
  let eoq = Math.round(economicOrderQuantity(f.daily * 365, item.orderCost, item.holdingRate * unitCost));
  // The formula knows nothing about spoilage: never suggest more than will sell before it goes off.
  const shelfLifeDays = item.perishable ? shelfLife(engine, item.sku) : undefined;
  if (shelfLifeDays !== undefined) eoq = Math.min(eoq, Math.floor(f.daily * shelfLifeDays));
  const daysOfCover = f.daily > 0 ? Math.max(0, position) / f.daily : Infinity;

  let orderQty = 0;
  let reason: string;
  if (f.pattern === "none" && position >= 0) {
    reason = "no sales in the history window";
  } else if (position > reorderPoint) {
    reason = `${position} in position is above the reorder point of ${reorderPoint}`;
  } else {
    const needed = Math.max(eoq, reorderPoint - position + 1, item.minOrder);
    orderQty = Math.ceil(needed / item.packSize) * item.packSize;
    reason = `${position} in position is at or below the reorder point of ${reorderPoint} (${f.daily.toFixed(2)} a day over ${item.leadTimeDays} days, plus ${safety} safety stock)`;
  }
  return {
    sku: item.sku,
    name: item.name,
    forecast: f,
    onHand,
    reserved,
    onOrder,
    position,
    safetyStock: safety,
    reorderPoint,
    economicOrderQuantity: eoq,
    ...(shelfLifeDays !== undefined ? { shelfLifeDays } : {}),
    daysOfCover,
    orderQty,
    orderValue: orderQty * unitCost,
    reason,
  };
}

function shelfLife(engine: Engine, sku: string): number | undefined {
  const last = [...engine.movements].reverse().find((m) => m.sku === sku && m.kind === "receive" && m.expires);
  if (!last) return undefined;
  return Math.max(0, Math.round((Date.parse(`${last.expires}T00:00:00Z`) - Date.parse(`${last.at.slice(0, 10)}T00:00:00Z`)) / DAY));
}

/** The best guess at what the next unit will cost: the current average, or the last price paid. */
function costPerUnit(engine: Engine, item: Item): number {
  const onHand = engine.onHand(item.sku);
  if (onHand > 0) return Math.round(engine.value(item.sku) / onHand);
  const last = [...engine.movements].reverse().find((m) => m.sku === item.sku && m.kind === "receive");
  return last ? Math.round(last.value / last.qty) : 0;
}

export interface ValuationLine {
  sku: string;
  name: string;
  costing: string;
  qty: number;
  value: number;
}

export function valuation(engine: Engine): { lines: ValuationLine[]; total: number } {
  const lines = engine.listItems().map((item) => ({ sku: item.sku, name: item.name, costing: item.costing, qty: engine.onHand(item.sku), value: engine.value(item.sku) }));
  return { lines, total: lines.reduce((sum, l) => sum + l.value, 0) };
}

export interface ProfitLine {
  sku: string;
  shipped: number;
  costOfGoodsSold: number;
  shrinkage: number;
  expired: number;
}

/** The cost of goods shipped, lost in counts and written off as expired, between two dates (from inclusive, to exclusive). */
export function costOfGoods(engine: Engine, from: string, to: string): { lines: ProfitLine[]; totals: Omit<ProfitLine, "sku"> } {
  const bySku = new Map<string, ProfitLine>();
  for (const m of engine.movements) {
    const day = m.at.slice(0, 10);
    if (day < from || day >= to) continue;
    const line = bySku.get(m.sku) ?? { sku: m.sku, shipped: 0, costOfGoodsSold: 0, shrinkage: 0, expired: 0 };
    if (m.kind === "ship") {
      line.shipped -= m.qty;
      line.costOfGoodsSold -= m.value;
    } else if (m.kind === "count-loss" || m.kind === "count-gain") line.shrinkage -= m.value;
    else if (m.kind === "expired") line.expired -= m.value;
    else continue;
    bySku.set(m.sku, line);
  }
  const lines = [...bySku.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  const totals = { shipped: 0, costOfGoodsSold: 0, shrinkage: 0, expired: 0 };
  for (const l of lines) {
    totals.shipped += l.shipped;
    totals.costOfGoodsSold += l.costOfGoodsSold;
    totals.shrinkage += l.shrinkage;
    totals.expired += l.expired;
  }
  return { lines, totals };
}

export interface ExpiringLot {
  sku: string;
  location: string;
  lot: string;
  code?: string;
  qty: number;
  expires: string;
  daysLeft: number;
  value: number;
}

/** Lots that expire within `days` days of `asOf`, soonest first, including any already past their date. */
export function expiring(engine: Engine, days: number, asOf = engine.today()): ExpiringLot[] {
  const limit = addDays(asOf, days);
  const found: ExpiringLot[] = [];
  for (const item of engine.listItems()) {
    for (const p of engine.lots(item.sku)) {
      if (!p.expires || p.expires > limit) continue;
      found.push({
        sku: item.sku,
        location: p.location,
        lot: p.lot,
        code: p.code,
        qty: p.qty,
        expires: p.expires,
        daysLeft: Math.round((Date.parse(`${p.expires}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / DAY),
        value: item.costing === "fifo" ? p.qty * p.unitCost : Math.round((engine.value(item.sku) * p.qty) / engine.onHand(item.sku)),
      });
    }
  }
  return found.sort((a, b) => a.expires.localeCompare(b.expires) || a.sku.localeCompare(b.sku));
}
