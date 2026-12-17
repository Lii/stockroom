import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server";
import { Store } from "../src/store";

async function serve(store: Store, apiKey?: string) {
  const server = createApp(store, { apiKey });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { call, base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("a day in the shop over HTTP", async () => {
  const store = new Store();
  const { call, close } = await serve(store);
  try {
    assert.equal((await call("PUT", "/items/MUG", { name: "Mug", packSize: 6 })).status, 200);
    assert.equal((await call("POST", "/receipts", { sku: "MUG", location: "shop", qty: 12, unitCost: 450 })).status, 201);
    assert.equal((await call("POST", "/reservations", { order: "W-1", sku: "MUG", location: "shop", qty: 10 })).status, 201);
    const refused = await call("POST", "/shipments", { sku: "MUG", location: "shop", qty: 5 });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "insufficient_stock");
    assert.match(refused.body.message, /10 more is reserved/);
    const shipped = await call("POST", "/shipments", { sku: "MUG", location: "shop", qty: 10, order: "W-1" });
    assert.equal(shipped.status, 201);
    assert.equal(shipped.body.movements[0].value, -4500);

    const mug = await call("GET", "/items/MUG");
    assert.deepEqual(mug.body.locations, [{ location: "shop", onHand: 2, reserved: 0, available: 2 }]);
    assert.equal(mug.body.value, 900);
    assert.equal((await call("GET", "/valuation")).body.total, 900);
    assert.equal((await call("GET", "/cost-of-goods")).body.totals.costOfGoodsSold, 4500);
    assert.equal((await call("GET", "/movements?sku=MUG")).body.length, 2);
    assert.equal((await call("GET", "/reorder")).body.lines[0].sku, "MUG");

    assert.equal((await call("GET", "/items/NOPE")).status, 404);
    assert.equal((await call("POST", "/receipts", { sku: "MUG", location: "shop", qty: -1, unitCost: 1 })).status, 400);
    assert.equal((await call("GET", "/nowhere")).status, 404);
    assert.equal((await call("GET", "/expiring?days=-1")).status, 400);
  } finally {
    await close();
  }
});

test("unknown fields never reach the log", async () => {
  const store = new Store();
  const { call, close } = await serve(store);
  try {
    await call("PUT", "/items/A", { name: "A", type: "receive", qty: 999 });
    await call("POST", "/receipts", { sku: "A", location: "x", qty: 1, unitCost: 1, type: "ship", seq: 99, hack: true });
    const events = (await call("GET", "/events")).body;
    assert.deepEqual(events.map((e: any) => e.type), ["item", "receive"]);
    assert.equal(events[1].hack, undefined);
    assert.equal(events[1].seq, 2);
  } finally {
    await close();
  }
});

test("retrying with the same idempotency key does not receive the delivery twice", async () => {
  const store = new Store();
  const { call, close } = await serve(store);
  try {
    await call("PUT", "/items/A", { name: "A" });
    const body = { sku: "A", location: "x", qty: 5, unitCost: 100 };
    const first = await call("POST", "/receipts", body, { "idempotency-key": "delivery-77" });
    const again = await call("POST", "/receipts", body, { "idempotency-key": "delivery-77" });
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.body.replayed, true);
    assert.equal(again.body.seq, first.body.seq);
    assert.deepEqual(again.body.movements, first.body.movements);
    assert.equal(store.engine.onHand("A"), 5);
    const misuse = await call("POST", "/receipts", { ...body, qty: 6 }, { "idempotency-key": "delivery-77" });
    assert.equal(misuse.status, 409);
  } finally {
    await close();
  }
});

test("the API key is required when set", async () => {
  const store = new Store();
  const { base, call, close } = await serve(store, "s3cret");
  try {
    assert.equal((await fetch(`${base}/items`)).status, 401);
    assert.equal((await fetch(`${base}/items`, { headers: { authorization: "Bearer wrong!" } })).status, 401);
    assert.equal((await call("GET", "/items")).status, 200);
  } finally {
    await close();
  }
});

test("the log survives a restart, and two stores on one file stay in step", () => {
  const dir = mkdtempSync(join(tmpdir(), "stockroom-"));
  const file = join(dir, "stock.db");
  try {
    const a = new Store(file);
    a.record({ type: "item", sku: "A", name: "A", costing: "average" });
    a.record({ type: "receive", sku: "A", location: "x", qty: 7, unitCost: 333 });
    a.record({ type: "transfer", sku: "A", from: "x", to: "y", qty: 3 });

    // A second process opens the same database and writes to it.
    const b = new Store(file);
    assert.equal(b.engine.onHand("A", "y"), 3);
    b.record({ type: "ship", sku: "A", location: "y", qty: 2 });

    // The first one sees that before applying its own event, so it cannot oversell.
    assert.throws(() => a.record({ type: "ship", sku: "A", location: "y", qty: 2 }), /only 1/);
    a.record({ type: "count", sku: "A", location: "x", counted: 5 });
    const before = { movements: a.engine.movements, lots: a.engine.lots("A"), value: a.engine.value("A") };
    a.close();
    b.close();

    const reopened = new Store(file);
    assert.deepEqual(reopened.engine.movements, before.movements);
    assert.deepEqual(reopened.engine.lots("A"), before.lots);
    assert.equal(reopened.engine.value("A"), before.value);
    assert.equal(reopened.events().length, 5);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
