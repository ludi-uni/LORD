const LEGACY_KEY = "lord.request-ui.drafts.v1";
const PREFIX = "lord.request-ui.drafts.v2.";
const OWNER_PREFIX = "lord.request-ui.drafts.owner.v1.";

const validId = (id) => typeof id === "string" && id.length > 0;
const draftKey = (id) => PREFIX + encodeURIComponent(id);
const ownerKey = (id) => OWNER_PREFIX + encodeURIComponent(id);
const freeze = (value) => Object.freeze(value);
const objectFrom = (map) => Object.fromEntries(map);
const safely = (read, fallback = null) => {
  try {
    return read();
  } catch {
    return fallback;
  }
};
const decodedId = (key) => safely(() => decodeURIComponent(key.slice(PREFIX.length)));
const browserStorage = (options) =>
  safely(() => (Object.hasOwn(options, "storage") ? options.storage : globalThis.localStorage));
const browserLocks = (options) =>
  safely(() => (Object.hasOwn(options, "locks") ? options.locks : globalThis.navigator?.locks));
const browserWindow = (options) =>
  safely(() => (Object.hasOwn(options, "window") ? options.window : globalThis), null);

function readRecord(raw) {
  try {
    const value = JSON.parse(raw);
    return value &&
      value.v === 2 &&
      typeof value.token === "string" &&
      typeof value.text === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}
function readOwner(raw) {
  try {
    const value = JSON.parse(raw);
    return value && value.v === 1 && typeof value.owner === "string" ? value : null;
  } catch {
    return null;
  }
}
function readLegacy(storage) {
  const raw = storage.getItem(LEGACY_KEY);
  if (!raw) return new Map();
  try {
    const value = JSON.parse(raw),
      drafts =
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        (value.drafts && typeof value.drafts === "object" ? value.drafts : value);
    return new Map(
      Object.entries(drafts).filter(([id, text]) => validId(id) && typeof text === "string"),
    );
  } catch {
    return new Map();
  }
}
function legacyText(storage, id) {
  const raw = storage.getItem(LEGACY_KEY);
  if (!raw) return { ok: true, text: null };
  const value = JSON.parse(raw),
    drafts =
      value && typeof value === "object" && !Array.isArray(value)
        ? value.drafts && typeof value.drafts === "object" && !Array.isArray(value.drafts)
          ? value.drafts
          : value
        : null;
  if (!drafts) return { ok: false };
  if (!Object.hasOwn(drafts, id)) return { ok: true, text: null };
  return typeof drafts[id] === "string" ? { ok: true, text: drafts[id] } : { ok: false };
}

export function createDraftStore(options = {}) {
  let storage = browserStorage(options),
    locks = browserLocks(options);
  const window = browserWindow(options);
  let drafts = new Map(),
    persisted = new Map(),
    tokens = new Map(),
    snapshot = freeze({ drafts: freeze({}), persisted: freeze({}), editors: freeze({}) });
  let listeners = new Set(),
    listening = false,
    sequence = 0;
  const editors = new Map(),
    owners = new Map(),
    watches = new Map(),
    retiring = new Map(),
    recovered = new Map(),
    results = new Map();
  const publish = () => {
    snapshot = freeze({
      drafts: freeze(objectFrom(drafts)),
      persisted: freeze(objectFrom(persisted)),
      editors: freeze(objectFrom(editors)),
      recovered: freeze(objectFrom(recovered)),
    });
    for (const listener of listeners) listener();
  };
  const nextToken = () =>
    `${Date.now().toString(36)}-${++sequence}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  let requestLock = safely(() => locks?.request, null);
  const withLock = (id, work) => {
    if (!requestLock) return work();
    return requestLock.call(locks, `lord.request-ui.drafts:${id}`, { mode: "exclusive" }, work);
  };
  const ownershipLockName = (id) => `lord.request-ui.drafts.owner:${id}`;
  const sortedIds = (ids, max = 8) =>
    Array.isArray(ids) && ids.length > 0 && ids.length <= max && ids.every(validId) && new Set(ids).size === ids.length
      ? [...ids].sort()
      : null;
  const withLocks = (ids, work, index = 0) =>
    index === ids.length ? work() : withLock(ids[index], () => withLocks(ids, work, index + 1));
  const withAvailableOwners = (ids, work, index = 0) =>
    index === ids.length
      ? work()
      : requestLock.call(locks, ownershipLockName(ids[index]), { mode: "exclusive", ifAvailable: true }, (lock) =>
          lock ? withAvailableOwners(ids, work, index + 1) : false,
        );
  const setMemory = (id, text, isPersisted, token) => {
    drafts.set(id, text);
    persisted.set(id, isPersisted);
    tokens.set(id, token);
  };
  const forgetMemory = (id) => {
    drafts.delete(id);
    persisted.delete(id);
    tokens.delete(id);
  };
  const setEditor = (id, status) => {
    if (editors.get(id) !== status) {
      editors.set(id, status);
      publish();
    }
  };
  const durableOwnerIs = (id, owner) =>
    typeof owner === "string" &&
    safely(() => readOwner(storage.getItem(ownerKey(id)))?.owner === owner, false);
  const isEditor = (id, owner = owners.get(id)) =>
    watches.has(id) &&
    editors.get(id) === "editing" &&
    owners.get(id) === owner &&
    durableOwnerIs(id, owner);
  const dirty = (id) => drafts.has(id) && persisted.get(id) === false;
  const rawFor = (id) => {
    try {
      return { ok: true, value: storage?.getItem(draftKey(id)) };
    } catch {
      return { ok: false };
    }
  };
  const legacyFor = () => {
    try {
      return { ok: true, value: readLegacy(storage) };
    } catch {
      return { ok: false };
    }
  };
  const emptyForDeletion = (id) => {
    if (editors.get(id) === "editing" || (drafts.get(id) ?? "") || (recovered.get(id) ?? "")) return false;
    try {
      const raw = storage.getItem(draftKey(id)), record = readRecord(raw);
      if (raw !== null && !record || record?.text) return false;
      const legacy = legacyText(storage, id);
      return legacy.ok && !legacy.text;
    } catch {
      return false;
    }
  };
  const reconcileId = (id, { allowLegacy = true, force = false } = {}) => {
    if (!validId(id) || (!force && dirty(id))) return;
    const source = rawFor(id);
    if (!source.ok) return;
    const current = readRecord(source.value);
    if (current?.text) {
      if (current.result) results.set(id, { token: current.token, result: current.result });
      else results.delete(id);
      setMemory(id, current.text, true, current.token);
      return;
    }
    if (current) {
      forgetMemory(id);
      return;
    }
    if (allowLegacy) {
      const legacy = legacyFor();
      if (!legacy.ok) return;
      const text = legacy.value.get(id);
      if (typeof text === "string") {
        setMemory(id, text, true, `legacy:${text}`);
        return;
      }
    }
    forgetMemory(id);
  };
  const reconcileAll = () => {
    if (!storage) return;
    const ids = new Set(drafts.keys());
    const length = safely(() => storage.length, null);
    if (!Number.isSafeInteger(length) || length < 0) return;
    for (let index = 0; index < length; index++) {
      const k = safely(() => storage.key(index));
      if (!k?.startsWith(PREFIX)) continue;
      const id = decodedId(k);
      if (validId(id)) ids.add(id);
    }
    const legacy = legacyFor();
    if (!legacy.ok) return;
    for (const id of legacy.value.keys()) ids.add(id);
    for (const id of ids) reconcileId(id);
  };
  function keepUnsaved(id) {
    if (dirty(id) && drafts.get(id) && readRecord(rawFor(id).value)?.token !== tokens.get(id)) {
      recovered.set(id, drafts.get(id));
    }
  }

  // The long-lived Web Lock detects a closed tab without guessing from a heartbeat.
  // The generation in storage fences writes even before the old tab receives its lock-loss event.
  function acquire(id, watch, takeover) {
    if (watch.acquiring) return watch.acquiring;
    if (!storage || !requestLock) {
      setEditor(id, "unavailable");
      return Promise.resolve(false);
    }
    watch.unlock?.();
    const owner = nextToken();
    let finish, unlock;
    const ready = new Promise((resolve) => {
      finish = resolve;
    });
    const held = new Promise((resolve) => {
      unlock = resolve;
    });
    const active = () => watches.get(id) === watch && watch.owner === owner;
    watch.owner = owner;
    watch.unlock = unlock;
    watch.acquiring = ready;
    setEditor(id, "pending");
    const options = takeover
      ? { mode: "exclusive", steal: true }
      : { mode: "exclusive", ifAvailable: true };

    const run = async () => {
      // A quick navigation back to this composer should not compete with this tab's own cleanup.
      const draining = retiring.get(id);
      if (draining) await draining;
      if (!active()) return;
      await requestLock.call(locks, ownershipLockName(id), options, async (lock) => {
        if (!active()) return;
        if (!lock) {
          finish(false);
          watch.acquiring = null;
          reconcileId(id);
          setEditor(id, "readonly");
          return;
        }
        try {
          await withLock(id, () => {
            if (!active()) return;
            if (readRecord(storage.getItem(draftKey(id)))?.deleted === true) {
              throw Error("draft request was deleted");
            }
            // A leftover marker from a crashed tab cannot represent an active Web Lock.
            storage.setItem(ownerKey(id), JSON.stringify({ v: 1, owner }));
            keepUnsaved(id);
            reconcileId(id, { force: true });
            owners.set(id, owner);
            setEditor(id, "editing");
            finish(true);
          });
          if (active()) await held;
        } finally {
          await withLock(id, () => {
            if (durableOwnerIs(id, owner)) storage.removeItem(ownerKey(id));
          });
        }
      });
    };
    watch.done = run()
      .catch((error) => {
        if (active()) {
          watch.owner = null;
          keepUnsaved(id);
          reconcileId(id, { force: true });
          setEditor(id, error?.name === "AbortError" ? "readonly" : "unavailable");
        }
      })
      .finally(() => {
        unlock();
        if (owners.get(id) === owner) owners.delete(id);
        finish(false);
      });
    ready.then(() => {
      if (watch.acquiring === ready) watch.acquiring = null;
    });
    return ready;
  }

  function unwatch(id, watch) {
    if (watches.get(id) !== watch) return;
    watches.delete(id);
    watch.unlock?.();
    if (owners.get(id) === watch.owner) owners.delete(id);
    editors.delete(id);
    if (watch.done) {
      const done = watch.done;
      retiring.set(id, done);
      done.finally(() => {
        if (retiring.get(id) === done) retiring.delete(id);
      });
    }
    publish();
  }
  function checkOwnerRecord(id) {
    const watch = watches.get(id);
    if (!watch || !owners.has(id) || durableOwnerIs(id, owners.get(id))) return;
    keepUnsaved(id);
    reconcileId(id, { force: true });
    editors.set(id, "readonly");
    watch.unlock?.();
    publish();
  }
  const storageEvent = (event) => {
    if (storage && safely(() => event.storageArea !== storage, false)) return;
    const eventKey = safely(() => event.key);
    if (eventKey === null) {
      for (const id of watches.keys()) checkOwnerRecord(id);
      reconcileAll();
      publish();
      return;
    }
    if (eventKey === LEGACY_KEY) {
      const ids = new Set();
      for (const [id, token] of tokens) if (token.startsWith("legacy:")) ids.add(id);
      const legacy = legacyFor();
      if (legacy.ok) for (const id of legacy.value.keys()) ids.add(id);
      for (const id of ids) reconcileId(id);
      publish();
      return;
    }
    if (typeof eventKey === "string" && eventKey.startsWith(OWNER_PREFIX)) {
      const id = decodedId(eventKey.replace(OWNER_PREFIX, PREFIX));
      if (validId(id)) checkOwnerRecord(id);
      return;
    }
    if (typeof eventKey !== "string" || !eventKey.startsWith(PREFIX)) return;
    const id = decodedId(eventKey);
    if (!validId(id)) return;
    reconcileId(id);
    publish(); // Read storage, not stale event.newValue.
  };
  reconcileAll();
  publish();
  return {
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      if (!listening && window?.addEventListener) {
        window.addEventListener("storage", storageEvent);
        listening = true;
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size && listening) {
          window.removeEventListener("storage", storageEvent);
          listening = false;
        }
      };
    },
    async set(id, text) {
      const owner = owners.get(id);
      if (
        !validId(id) ||
        typeof text !== "string" ||
        !watches.has(id) ||
        !owner ||
        editors.get(id) !== "editing"
      )
        return false;
      try {
        if (readOwner(storage.getItem(ownerKey(id)))?.owner !== owner) {
          // Input can arrive just before the storage event makes the old textarea read-only.
          if (text) recovered.set(id, text);
          reconcileId(id, { force: true });
          setEditor(id, "readonly");
          return false;
        }
      } catch {
        // The browser rejected storage access after the keystroke. Preserve the input in this tab.
        setMemory(id, text, false, nextToken());
        keepUnsaved(id);
        setEditor(id, "unavailable");
        return false;
      }
      const token = nextToken();
      setMemory(id, text, false, token);
      publish();
      try {
        // Enqueue immediately on the same lock that will install the next owner.
        // Already accepted input may finish after unmount, but never past a new fence.
        return await withLock(id, () => {
          if (!durableOwnerIs(id, owner)) {
            if (tokens.get(id) === token) {
              keepUnsaved(id);
              reconcileId(id, { force: true });
              publish();
            }
            return false;
          }
          storage.setItem(draftKey(id), JSON.stringify({ v: 2, token, text }));
          if (tokens.get(id) === token) {
            persisted.set(id, true);
            publish();
          }
          return true;
        });
      } catch {
        if (tokens.get(id) === token && owners.get(id) === owner && watches.has(id)) {
          keepUnsaved(id);
          setEditor(id, "unavailable");
        }
        return false;
      }
    },
    async beginSend(captured) {
      if (!captured?.ownerToken) return { status: "changed" };
      const { id, token, text, ownerToken } = captured;
      try {
        return await withLock(id, () => {
          if (!isEditor(id, ownerToken) || tokens.get(id) !== token || drafts.get(id) !== text)
            return { status: "changed" };
          const raw = storage.getItem(draftKey(id));
          let record = readRecord(raw);
          if (raw === null && token === `legacy:${text}` && readLegacy(storage).get(id) === text)
            record = { v: 2, token: nextToken(), text };
          else if (!record || record.token !== token || record.text !== text)
            return { status: "changed" };
          if (record.result) {
            reconcileId(id);
            publish();
            return { status: "recorded" };
          }
          // Record uncertainty before dispatch, including when the browser closes mid-request.
          storage.setItem(draftKey(id), JSON.stringify({ ...record, result: "unknown" }));
          reconcileId(id, { force: true });
          publish();
          return { status: "ready", version: freeze({ ...captured, token: record.token }) };
        });
      } catch {
        return { status: "unavailable" };
      }
    },
    async recordResult(captured, result) {
      if (!captured?.token || !(result === "sent" || result === null)) return false;
      const { id, token } = captured;
      try {
        return await withLock(id, () => {
          const record = readRecord(storage.getItem(draftKey(id)));
          if (record?.token !== token || record.result !== "unknown") return false;
          if (result) record.result = result;
          else delete record.result;
          storage.setItem(draftKey(id), JSON.stringify(record));
          reconcileId(id);
          publish();
          return true;
        });
      } catch {
        return false;
      }
    },
    resultFor(id) {
      const receipt = results.get(id);
      return receipt && receipt.token === tokens.get(id) ? receipt.result : null;
    },
    capture(id) {
      return validId(id) && drafts.has(id)
        ? freeze({
            id,
            text: drafts.get(id),
            token: tokens.get(id),
            ownerToken: owners.get(id) ?? null,
          })
        : null;
    },
    watchEditor(id) {
      if (!validId(id)) return () => {};
      let watch = watches.get(id);
      if (!watch) {
        watch = { users: 0 };
        watches.set(id, watch);
        acquire(id, watch, false);
      }
      watch.users++;
      let stopped = false;
      return () => {
        if (!stopped) {
          stopped = true;
          if (--watch.users === 0) unwatch(id, watch);
        }
      };
    },
    takeOver(id) {
      const watch = watches.get(id);
      if (!watch) return Promise.resolve(false);
      return isEditor(id) ? Promise.resolve(true) : acquire(id, watch, true);
    },
    async retryEditor(id) {
      const watch = watches.get(id),
        status = editors.get(id);
      if (!watch || !(status === "unavailable" || (status === "editing" && dirty(id))))
        return false;
      storage ??= browserStorage(options);
      locks ??= browserLocks(options);
      requestLock ??= safely(() => locks?.request, null);
      if (!storage || !requestLock) return false;
      const owner = owners.get(id);
      if (owner && owner === watch.owner && durableOwnerIs(id, owner)) {
        try {
          return await withLock(id, () => {
            if (watches.get(id) !== watch || watch.owner !== owner || !durableOwnerIs(id, owner))
              return false;
            if (dirty(id)) {
              const text = drafts.get(id);
              storage.setItem(draftKey(id), JSON.stringify({ v: 2, token: tokens.get(id), text }));
              persisted.set(id, true);
              if (recovered.get(id) === text) recovered.delete(id);
            }
            editors.set(id, "editing");
            publish();
            return true;
          });
        } catch {
          return false;
        }
      }
      // The old fence is unavailable. Retain unsaved input locally and only
      // request an unoccupied lock; stealing belongs to the explicit takeover action.
      keepUnsaved(id);
      if (watch.done) {
        const done = watch.done;
        watch.owner = null;
        watch.unlock?.();
        retiring.set(id, done);
        done.finally(() => {
          if (retiring.get(id) === done) retiring.delete(id);
        });
      }
      return acquire(id, watch, false);
    },
    isEditor,
    async whileEditor(id, owner, update) {
      if (!owner || !isEditor(id, owner)) return false;
      return withLock(id, () => {
        if (!isEditor(id, owner)) return false;
        update();
        return true;
      });
    },
    getEditorToken(id) {
      return isEditor(id) ? owners.get(id) : null;
    },
    async withEmptyDrafts(dialogIds, perform) {
      const ids = sortedIds(dialogIds);
      if (!ids || typeof perform !== "function" || !storage || !requestLock) return false;
      try {
        // Hold ownership first, then the existing per-dialog write fences in one global order.
        // This makes a pending seed/save wait until the already-confirmed deletion request returns.
        return await withAvailableOwners(ids, () =>
          withLocks(ids, async () => {
            if (!ids.every(emptyForDeletion)) return false;
            const result = await perform();
            if (result?.deleted !== ids.length) return false;
            for (const id of ids) {
              // A stale tab may have queued a seed while its request was being deleted.
              storage.setItem(draftKey(id), JSON.stringify({v:2,token:nextToken(),text:"",deleted:true}));
              forgetMemory(id);
            }
            publish();
            return result;
          }),
        );
      } catch {
        return false;
      }
    },
    dismissRecovery(id) {
      if (recovered.delete(id)) publish();
    },
    async seed(id, text) {
      if (!validId(id) || typeof text !== "string" || !storage || !requestLock) return false;
      try {
        return await withLock(id, () => {
          const durableOwner = readOwner(storage.getItem(ownerKey(id)));
          if (
            storage.getItem(draftKey(id)) !== null ||
            readLegacy(storage).has(id) ||
            drafts.has(id) ||
            (durableOwner && !isEditor(id, durableOwner.owner))
          )
            return false;
          const token = nextToken();
          storage.setItem(draftKey(id), JSON.stringify({ v: 2, token, text }));
          setMemory(id, text, true, token);
          publish();
          return true;
        });
      } catch {
        return false;
      }
    },
    async clearIfCurrent(id, captured) {
      if (
        !validId(id) ||
        !captured?.ownerToken ||
        captured.id !== id ||
        !isEditor(id, captured.ownerToken)
      )
        return false;
      try {
        return await withLock(id, () => {
          if (
            !isEditor(id, captured.ownerToken) ||
            tokens.get(id) !== captured.token ||
            drafts.get(id) !== captured.text
          )
            return false;
          const durable = readRecord(storage.getItem(draftKey(id)));
          const matches = durable
            ? durable.token === captured.token && durable.text === captured.text
            : captured.token === `legacy:${captured.text}` &&
              readLegacy(storage).get(id) === captured.text;
          if (!matches) return false;
          storage.setItem(draftKey(id), JSON.stringify({ v: 2, token: nextToken(), text: "" }));
          forgetMemory(id);
          publish();
          return true;
        });
      } catch {
        return false;
      }
    },
    dispose() {
      for (const [id, watch] of watches) unwatch(id, watch);
      if (listening) {
        window.removeEventListener("storage", storageEvent);
        listening = false;
      }
      listeners.clear();
    },
  };
}
