import assert from "node:assert/strict";
import { test } from "node:test";
import { Engine, type Event, type Stamped } from "../src/engine";
import { croston, economicOrderQuantity, forecast, normalQuantile, safetyStock, ses } from "../src/forecast";
import { addDays, dailyDemand, reorderPlan } from "../src/plan";

test("the normal quantile matches published z values to full precision", () => {
  const table: [number, number][] = [
    [0.5, 0],
    [0.9, 1.2815515655446004],
    [0.95, 1.6448536269514722],
    [0.975, 1.959963984540054],
    [0.99, 2.3263478740408408],
    [0.999, 3.090232306167813],
    [0.01, -2.3263478740408408],
    [1e-6, -4.753424308822899],
  ];
  for (const [p, z] of table) assert.ok(Math.abs(normalQuantile(p) - z) < 1e-13, `p = ${p}: ${normalQuantile(p)} vs ${z}`);
  assert.throws(() => normalQuantile(1));
});

test("exponential smoothing by hand", () => {
  // Warm-up is the mean of the first seven days: 10. Then 20 moves it a fifth of the way.
  const { level } = ses([10, 10, 10, 10, 10, 10, 10, 20], 0.2);
  assert.equal(level, 12);
});

test("Croston: demand of 6 every third day is 2 a day, less the bias correction", () => {
  const history = Array.from({ length: 60 }, (_, i) => (i % 3 === 2 ? 6 : 0));
  const { daily } = croston(history, 0.2);
  assert.ok(Math.abs(daily - 0.9 * 2) < 1e-9, String(daily));
  const f = forecast(history);
  assert.equal(f.pattern, "intermittent");
  assert.equal(f.method, "croston-sba");
  assert.equal(f.interval, 3);
});

test("demand on most days is smooth; no demand is none", () => {
  const f = forecast(Array.from({ length: 30 }, (_, i) => 4 + (i % 3)));
  assert.equal(f.pattern, "smooth");
  assert.ok(Math.abs(f.daily - 5) < 0.6);
  assert.equal(forecast(new Array(30).fill(0)).pattern, "none");
});

test("textbook formulas", () => {
  // 1,000 a year, $10 an order, 50 cents a unit a year to hold: order 200 at a time.
  assert.equal(economicOrderQuantity(1000, 10, 0.5), 200);
  assert.equal(economicOrderQuantity(0, 10, 0.5), 0);
  // 95% service, sd 3 a day, 4 days: 1.645 * 3 * 2.
  assert.ok(Math.abs(safetyStock(3, 4, 0.95) - 9.869121761708833) < 1e-12);
});

test("daily demand buckets shipments by day and ignores everything else", () => {
  const engine = new Engine();
  const events: [string, Event][] = [
    ["2026-03-01T09:00:00Z", { type: "item", sku: "A", name: "A" }],
    ["2026-03-01T10:00:00Z", { type: "receive", sku: "A", location: "s", qty: 100, unitCost: 10 }],
    ["2026-03-02T10:00:00Z", { type: "ship", sku: "A", location: "s", qty: 3 }],
    ["2026-03-02T15:00:00Z", { type: "ship", sku: "A", location: "s", qty: 2 }],
    ["2026-03-04T10:00:00Z", { type: "transfer", sku: "A", from: "s", to: "t", qty: 9 }],
    ["2026-03-04T11:00:00Z", { type: "ship", sku: "A", location: "t", qty: 4 }],
  ];
  events.forEach(([at, e], i) => engine.apply({ ...e, seq: i + 1, at } as Stamped));
  assert.deepEqual(dailyDemand(engine.movements, "A", "2026-03-05", 5), [0, 0, 5, 0, 4]);
});

test("the reorder plan orders steady sellers below their reorder point, in whole packs", () => {
  const engine = new Engine();
  let seq = 0;
  const apply = (at: string, e: Event) => engine.apply({ ...e, seq: ++seq, at } as Stamped);
  apply("2026-01-01T08:00:00Z", { type: "item", sku: "CUP", name: "Paper cups", leadTimeDays: 5, packSize: 50, orderCost: 2000, holdingRate: 0.3 });
  apply("2026-01-01T08:00:00Z", { type: "item", sku: "VASE", name: "Vase" });
  apply("2026-01-01T09:00:00Z", { type: "receive", sku: "CUP", location: "s", qty: 2200, unitCost: 8 });
  apply("2026-01-01T09:00:00Z", { type: "receive", sku: "VASE", location: "s", qty: 5, unitCost: 3000 });
  let day = "2026-01-02";
  for (let i = 0; i < 60; i++) {
    apply(`${day}T12:00:00Z`, { type: "ship", sku: "CUP", location: "s", qty: 25 + (i % 5) * 5 });
    day = addDays(day, 1);
  }
  const [cup, vase] = reorderPlan(engine, { asOf: day });
  assert.equal(cup.forecast.pattern, "smooth");
  assert.ok(Math.abs(cup.forecast.daily - 35) < 3);
  assert.equal(cup.onHand, 2200 - 60 * 35);
  assert.ok(cup.position <= cup.reorderPoint);
  assert.ok(cup.orderQty > 0 && cup.orderQty % 50 === 0, `ordered ${cup.orderQty}`);
  assert.ok(cup.orderQty >= cup.economicOrderQuantity && cup.position + cup.orderQty > cup.reorderPoint);
  assert.equal(vase.orderQty, 0);
  assert.match(vase.reason, /no sales/);

  // Once the order is placed, the plan stops asking for it.
  apply(`${day}T08:00:00Z`, { type: "po", id: "PO-9", sku: "CUP", qty: cup.orderQty, unitCost: 8 });
  assert.equal(reorderPlan(engine, { asOf: day })[0].orderQty, 0);
});

test("perishables are never ordered in larger batches than sell before they expire", () => {
  const engine = new Engine();
  let seq = 0;
  const apply = (at: string, e: Event) => engine.apply({ ...e, seq: ++seq, at } as Stamped);
  apply("2026-01-01T05:00:00Z", { type: "item", sku: "MILK", name: "Milk", perishable: true, leadTimeDays: 2, orderCost: 5000 });
  let day = "2026-01-01";
  for (let i = 0; i < 40; i++) {
    if (i % 5 === 0) apply(`${day}T06:00:00Z`, { type: "receive", sku: "MILK", location: "f", qty: 50, unitCost: 150, expires: addDays(day, 6) });
    apply(`${day}T12:00:00Z`, { type: "ship", sku: "MILK", location: "f", qty: 10 });
    day = addDays(day, 1);
  }
  const [milk] = reorderPlan(engine, { asOf: day });
  assert.equal(milk.shelfLifeDays, 6);
  assert.ok(Math.abs(milk.forecast.daily - 10) < 1e-9);
  assert.equal(milk.economicOrderQuantity, 60, "the formula alone would say about 990");
});
