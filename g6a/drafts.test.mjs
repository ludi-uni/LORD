import test from "node:test";
import assert from "node:assert/strict";
import { createDraftStore } from "./request-ui/drafts.mjs";

class Storage {
  constructor(seed = {}) {
    this.data = new Map(Object.entries(seed));
    this.fail = false;
  }
  get length() {
    return this.data.size;
  }
  key(n) {
    return [...this.data.keys()][n] ?? null;
  }
  getItem(k) {
    if (this.fail) throw Error("blocked");
    return this.data.get(k) ?? null;
  }
  setItem(k, v) {
    if (this.fail) throw Error("blocked");
    this.data.set(k, String(v));
  }
  removeItem(k) {
    if (this.fail) throw Error("blocked");
    this.data.delete(k);
  }
}
class Locks {
  active = new Map();
  writes = new Map();
  async request(name, options, callback) {
    if (name.includes(".owner:")) {
      if (options.ifAvailable && this.active.has(name)) return callback(null);
      if (options.steal) this.active.get(name)?.revoke();
      let revoke;
      const revoked = new Promise((_, reject) => {
        revoke = () => reject(new DOMException("stolen", "AbortError"));
      });
      const record = { revoke };
      this.active.set(name, record);
      try {
        return await Promise.race([callback({}), revoked]);
      } finally {
        if (this.active.get(name) === record) this.active.delete(name);
      }
    }
    const previous = this.writes.get(name) ?? Promise.resolve();
    let done;
    const current = new Promise((resolve) => (done = resolve));
    this.writes.set(
      name,
      previous.then(() => current),
    );
    await previous;
    try {
      return await callback({});
    } finally {
      done();
    }
  }
}
const waitFor = async (store, id, status = "editing") => {
  for (let n = 0; n < 30; n++) {
    if (store.snapshot().editors[id] === status) return;
    await new Promise(setImmediate);
  }
  assert.equal(store.snapshot().editors[id], status);
};
const watch = async (store, id) => {
  const stop = store.watchEditor(id);
  await waitFor(store, id);
  return stop;
};

test("set requires a live editor owner and never changes memory for readonly views", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    options = { storage, window: null, locks };
  const owner = createDraftStore(options),
    other = createDraftStore(options);
  assert.equal(await owner.set("a", "blocked"), false);
  assert.equal(owner.snapshot().drafts.a, undefined);
  const stop = await watch(owner, "a");
  assert.equal(await owner.set("a", "owned"), true);
  other.watchEditor("a");
  await waitFor(other, "a", "readonly");
  assert.equal(await other.set("a", "must not enter memory"), false);
  assert.equal(other.snapshot().drafts.a, "owned");
  stop();
});
test("takeover fences an old pending write and carries text typed immediately before it", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    options = { storage, window: null, locks };
  const old = createDraftStore(options),
    next = createDraftStore(options);
  await watch(old, "a");
  next.watchEditor("a");
  await waitFor(next, "a", "readonly");
  const typed = old.set("a", "latest keystroke");
  assert.equal(await next.takeOver("a"), true);
  await typed;
  assert.equal(next.snapshot().editors.a, "editing");
  assert.equal(JSON.parse(storage.getItem("lord.request-ui.drafts.v2.a")).text, "latest keystroke");
  assert.equal(await old.set("a", "late old owner"), false);
  assert.equal(JSON.parse(storage.getItem("lord.request-ui.drafts.v2.a")).text, "latest keystroke");
});
test("clear is fenced by the captured owner token and cannot clear after ABA takeover", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    options = { storage, window: null, locks };
  const first = createDraftStore(options),
    second = createDraftStore(options);
  await watch(first, "a");
  await first.set("a", "send this");
  const captured = first.capture("a");
  second.watchEditor("a");
  await waitFor(second, "a", "readonly");
  assert.equal(await second.takeOver("a"), true);
  assert.equal(await first.takeOver("a"), true);
  assert.equal(await first.clearIfCurrent("a", captured), false);
  assert.equal(JSON.parse(storage.getItem("lord.request-ui.drafts.v2.a")).text, "send this");
});
test("a released lifetime lock permits a new watcher to claim its stale marker", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    options = { storage, window: null, locks };
  const first = createDraftStore(options),
    second = createDraftStore(options);
  const stop = await watch(first, "a");
  await first.set("a", "saved");
  stop();
  await new Promise(setImmediate);
  await watch(second, "a");
  assert.equal(second.snapshot().drafts.a, "saved");
  assert.equal(second.snapshot().editors.a, "editing");
});
test("seed only initializes an absent destination and never replaces v2 or legacy data", async () => {
  const storage = new Storage({ "lord.request-ui.drafts.v1": JSON.stringify({ old: "legacy" }) }),
    locks = new Locks();
  const store = createDraftStore({ storage, window: null, locks });
  assert.equal(await store.seed("fresh", "carry"), true);
  assert.equal(await store.seed("fresh", "replacement"), false);
  assert.equal(await store.seed("old", "replacement"), false);
  assert.equal(store.snapshot().drafts.fresh, "carry");
  assert.equal(store.snapshot().drafts.old, "legacy");
});
test("empty-draft guard holds sorted write fences and refuses active, durable, recovered, or unreliable drafts", async () => {
  const storage = new Storage(), locks = new Locks(), options = { storage, window: null, locks };
  const store = createDraftStore(options);
  let calls = 0, release;
  const entered = new Promise((resolve) => (release = resolve));
  const guarded = store.withEmptyDrafts(["b", "a"], async () => { calls++; await entered; return {deleted:2}; });
  for (let n = 0; n < 10 && !calls; n++) await new Promise(setImmediate);
  assert.equal(calls, 1);
  const seed = store.seed("a", "racing draft");
  await new Promise(setImmediate);
  assert.equal(storage.getItem("lord.request-ui.drafts.v2.a"), null, "seed waits behind deletion fence");
  release();
  assert.deepEqual(await guarded,{deleted:2});
  assert.equal(await seed,false,"a delayed seed must not attach to a deleted request");
  storage.setItem("lord.request-ui.drafts.v2.a", JSON.stringify({v:2,token:"later",text:"persistent draft"}));
  assert.equal(await store.withEmptyDrafts(["a"], () => ++calls), false, "v2 text blocks deletion");
  storage.setItem("lord.request-ui.drafts.v2.a", JSON.stringify({ v: 2, token: "t", text: "" }));
  const empty = createDraftStore(options);
  assert.deepEqual(await empty.withEmptyDrafts(["a"], () => {calls++;return {deleted:1};}),{deleted:1},"v2 tombstone is empty");
  storage.setItem("lord.request-ui.drafts.v1", JSON.stringify({ a: "legacy draft" }));
  assert.equal(await empty.withEmptyDrafts(["a"], () => ++calls), false, "legacy text blocks deletion");
  storage.fail = true;
  assert.equal(await empty.withEmptyDrafts(["b"], () => ++calls), false, "storage read failure fails closed");
});
test("empty-draft guard never steals an active editor and bounds a displayed deletion batch", async () => {
  const storage = new Storage(), locks = new Locks(), options = { storage, window: null, locks };
  const owner = createDraftStore(options), guard = createDraftStore(options);
  await watch(owner, "a");
  let called = false;
  assert.equal(await guard.withEmptyDrafts(["a"], () => { called = true; }), false);
  assert.equal(called, false);
  assert.equal(await guard.withEmptyDrafts(Array.from({ length: 9 }, (_, n) => `d${n}`), () => true), false);
});
test("storage failure after ownership preserves unsaved recovery text", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    store = createDraftStore({ storage, window: null, locks });
  await watch(store, "a");
  storage.fail = true;
  assert.equal(await store.set("a", "unsaved"), false);
  assert.equal(store.snapshot().drafts.a, "unsaved");
  assert.equal(store.snapshot().persisted.a, false);
});
test("retry saves the preserved keystroke after storage access returns without reloading", async () => {
  const storage = new Storage(),
    store = createDraftStore({ storage, window: null, locks: new Locks() });
  await watch(store, "a");
  await store.set("a", "old");
  storage.fail = true;
  assert.equal(await store.set("a", "latest"), false);
  assert.equal(store.snapshot().editors.a, "unavailable");
  storage.fail = false;
  assert.equal(await store.retryEditor("a"), true);
  assert.equal(store.snapshot().editors.a, "editing");
  assert.equal(store.snapshot().recovered.a, undefined);
  assert.equal(JSON.parse(storage.getItem("lord.request-ui.drafts.v2.a")).text, "latest");
});

test("retry after an initial access denial never takes over a different tab", async () => {
  const storage = new Storage(),
    locks = new Locks();
  const other = createDraftStore({ storage, locks, window: null });
  await watch(other, "a");
  await other.set("a", "belongs to the other tab");
  let allowed = false;
  const store = createDraftStore({
    get storage() {
      if (!allowed) throw Error("blocked");
      return storage;
    },
    locks,
    window: null,
  });
  store.watchEditor("a");
  assert.equal(store.snapshot().editors.a, "unavailable");
  allowed = true;
  assert.equal(await store.retryEditor("a"), false);
  assert.equal(store.snapshot().editors.a, "readonly");
  assert.equal(other.isEditor("a"), true);
  assert.equal(store.snapshot().drafts.a, "belongs to the other tab");
});

test("legacy reads remain non-mutating and a legacy clear writes a v2 tombstone", async () => {
  const storage = new Storage({ "lord.request-ui.drafts.v1": JSON.stringify({ a: "legacy" }) }),
    locks = new Locks();
  const store = createDraftStore({ storage, window: null, locks });
  assert.equal(storage.data.size, 1);
  await watch(store, "a");
  assert.equal(await store.clearIfCurrent("a", store.capture("a")), true);
  assert.deepEqual(createDraftStore({ storage, window: null, locks }).snapshot().drafts, {});
  assert.equal(JSON.parse(storage.getItem("lord.request-ui.drafts.v2.a")).text, "");
});

test("clearing site data invalidates the displayed editor before the user types again", async () => {
  const storage = new Storage(),
    locks = new Locks();
  let notify;
  const store = createDraftStore({
    storage,
    locks,
    window: {
      addEventListener: (_, fn) => {
        notify = fn;
      },
      removeEventListener() {},
    },
  });
  store.subscribe(() => {});
  await watch(store, "a");
  await store.set("a", "draft");
  storage.data.clear();
  notify({ storageArea: storage, key: null });
  assert.equal(store.snapshot().editors.a, "readonly");
  assert.equal(await store.set("a", "stale write"), false);
  assert.equal(await store.takeOver("a"), true);
  assert.equal(await store.set("a", "fresh"), true);
});
test("storage events reconcile durable data but never replace a dirty local edit", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    handlers = new Set();
  const window = {
    addEventListener: (_n, fn) => handlers.add(fn),
    removeEventListener: (_n, fn) => handlers.delete(fn),
  };
  const store = createDraftStore({ storage, window, locks });
  store.subscribe(() => {});
  await watch(store, "a");
  storage.fail = true;
  assert.equal(await store.set("a", "local"), false);
  storage.data.set(
    "lord.request-ui.drafts.v2.a",
    JSON.stringify({ v: 2, token: "remote", text: "remote" }),
  );
  storage.fail = false;
  for (const fn of handlers) fn({ storageArea: storage, key: "lord.request-ui.drafts.v2.a" });
  assert.equal(store.snapshot().drafts.a, "local");
});
test("unavailable browser capabilities expose unavailable editor state without an unowned memory write", async () => {
  const broken = {
    get storage() {
      throw Error("security");
    },
    get locks() {
      throw Error("security");
    },
  };
  const store = createDraftStore(broken),
    stop = store.watchEditor("a");
  assert.equal(store.snapshot().editors.a, "unavailable");
  assert.equal(await store.set("a", "private"), false);
  assert.equal(store.snapshot().drafts.a, undefined);
  stop();
});

test("cleanup during acquisition or after takeover cannot leak the editor lock", async () => {
  const storage = new Storage(),
    locks = new Locks(),
    options = { storage, window: null, locks };
  const first = createDraftStore(options),
    next = createDraftStore(options);
  const unmount = first.watchEditor("a");
  unmount();
  await new Promise(setImmediate);
  await watch(first, "a");
  const stop = next.watchEditor("a");
  await waitFor(next, "a", "readonly");
  assert.equal(await next.takeOver("a"), true);
  stop();
  await new Promise(setImmediate);
  const final = createDraftStore(options);
  await watch(final, "a");
  assert.equal(await next.set("a", "stale"), false);
  assert.equal(await final.set("a", "survives"), true);
});

test("distinct drafts remain independently editable and a stale durable owner cannot block reopening", async () => {
  const storage = new Storage({
    "lord.request-ui.drafts.owner.v1.a": JSON.stringify({ v: 1, owner: "crashed" }),
  });
  const options = { storage, window: null, locks: new Locks() },
    a = createDraftStore(options),
    b = createDraftStore(options);
  await Promise.all([watch(a, "a"), watch(b, "b")]);
  await Promise.all([a.set("a", "first"), b.set("b", "second")]);
  assert.deepEqual(createDraftStore(options).snapshot().drafts, { a: "first", b: "second" });
});

test("takeover preserves a failed save for copying without applying it to the new editor", async () => {
  const storage = new Storage(),
    options = { storage, window: null, locks: new Locks() };
  const a = createDraftStore(options),
    b = createDraftStore(options);
  await watch(a, "a");
  await a.set("a", "saved");
  b.watchEditor("a");
  await waitFor(b, "a", "readonly");
  const write = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    if (key.endsWith("v2.a")) throw Error("quota");
    write(key, value);
  };
  assert.equal(await a.set("a", "not saved"), false);
  assert.equal(await b.takeOver("a"), true);
  await waitFor(a, "a", "readonly");
  assert.equal(a.snapshot().recovered.a, "not saved");
  assert.equal(b.snapshot().drafts.a, "saved");
  a.dismissRecovery("a");
  assert.equal(a.snapshot().recovered.a, undefined);
});

test("late attachment changes cannot commit after a transfer or a transfer back", async () => {
  const options = { storage: new Storage(), locks: new Locks(), window: null };
  const a = createDraftStore(options),
    b = createDraftStore(options);
  await watch(a, "a");
  const initial = a.getEditorToken("a");
  b.watchEditor("a");
  await waitFor(b, "a", "readonly");
  await b.takeOver("a");
  await a.takeOver("a");
  let count = 0;
  assert.equal(await a.whileEditor("a", initial, () => count++), false);
  assert.equal(await a.whileEditor("a", a.getEditorToken("a"), () => count++), true);
  assert.equal(count, 1);
});

test("legacy deletions, malformed keys, and transient enumeration failures preserve the visible drafts", () => {
  const legacy = "lord.request-ui.drafts.v1",
    storage = new Storage({
      [legacy]: JSON.stringify({ old: "text" }),
      "lord.request-ui.drafts.v2.%": "invalid",
    });
  let onStorage;
  const store = createDraftStore({
    storage,
    window: {
      addEventListener: (_type, fn) => {
        onStorage = fn;
      },
      removeEventListener() {},
    },
    locks: new Locks(),
  });
  store.subscribe(() => {});
  assert.equal(store.snapshot().drafts.old, "text");
  Object.defineProperty(storage, "length", {
    get() {
      throw Error("blocked");
    },
    configurable: true,
  });
  onStorage({ storageArea: storage, key: null });
  assert.equal(store.snapshot().drafts.old, "text");
  delete storage.length;
  storage.removeItem(legacy);
  onStorage({ storageArea: storage, key: legacy });
  assert.deepEqual(store.snapshot().drafts, {});
});
test("pending and sent receipts survive navigation, reload, and takeover for the exact version", async () => {
  const options = { storage: new Storage(), locks: new Locks(), window: null };
  const first = createDraftStore(options);
  const leave = await watch(first, "a");
  await first.set("a", "first");
  const captured = first.capture("a");
  const attempt = await first.beginSend(captured);
  assert.equal(attempt.status, "ready");
  assert.equal((await first.beginSend(captured)).status, "recorded");
  let onStorage;
  const fresh = createDraftStore({...options, window: {
    addEventListener(_name, fn) { onStorage = fn; },
    removeEventListener() {},
  }});
  fresh.subscribe(() => {});
  assert.equal(fresh.resultFor("a"), "unknown");
  fresh.watchEditor("a");
  await waitFor(fresh, "a", "readonly");
  leave();
  await fresh.takeOver("a");
  await waitFor(fresh, "a");
  assert.equal((await fresh.beginSend(fresh.capture("a"))).status, "recorded");
  assert.equal(await first.recordResult(attempt.version, "sent"), true);
  onStorage({ storageArea: options.storage, key: "lord.request-ui.drafts.v2.a" });
  assert.equal(fresh.resultFor("a"), "sent");
  assert.equal(createDraftStore(options).resultFor("a"), "sent");
  await fresh.set("a", "second");
  await fresh.set("a", "first");
  assert.equal(await first.recordResult(attempt.version, "sent"), false);
  assert.equal(createDraftStore(options).resultFor("a"), null);
  assert.equal(fresh.snapshot().drafts.a, "first");
  fresh.dispose();
});

test("send preflight refuses changed text, lost ownership, and unavailable receipt storage", async () => {
  const storage = new Storage({ "lord.request-ui.drafts.v1": JSON.stringify({ a: "legacy" }) });
  const store = createDraftStore({ storage, locks: new Locks(), window: null });
  const stop = await watch(store, "a");
  const legacy = store.capture("a");
  const attempt = await store.beginSend(legacy);
  assert.equal(attempt.status, "ready");
  assert.ok(!attempt.version.token.includes("legacy"));
  assert.equal(await store.recordResult(attempt.version, null), true);
  assert.equal(store.resultFor("a"), null);
  await store.set("a", "replacement");
  assert.equal((await store.beginSend(attempt.version)).status, "changed");
  const captured = store.capture("a");
  const setItem = storage.setItem;
  storage.setItem = () => { throw Error("quota"); };
  assert.equal((await store.beginSend(captured)).status, "unavailable");
  storage.setItem = setItem;
  assert.equal(store.resultFor("a"), null);
  stop();
  assert.equal((await store.beginSend(captured)).status, "changed");
});
