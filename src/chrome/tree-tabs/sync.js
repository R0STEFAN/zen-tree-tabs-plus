/* Cross-device tree synchronization via Zen's Mozilla Sync Spaces engine.
 *
 * When Zen's Spaces sync + `zen.spaces-sync.normal-tabs` are enabled, embeds
 * each unpinned tab's `{ parent, collapsed }` link state as `data.ztt` on
 * outgoing `kind: "tab"` projections and applies incoming `data.ztt` values
 * after `ZenSpacesSyncApplier.applyBatch` reconciles tabs across devices.
 *
 * Unmodded Zen clients omit `data.ztt` (`undefined`), which is ignored locally so
 * mixing modded and unmodded devices on the same account never wipes trees.
 */
"use strict";

const SYNC_PREF = "zen.spaces-sync.normal-tabs";
const SIDEBAR_COLLECTED_TOPIC = "zen-sidebar-data-collected";
const SYNC_PATCH_KEY = Symbol.for("zenTreeTabs.syncPatch");
const SYNC_NOTIFY_DELAY_MS = 500;

function isNormalTabSyncEnabled() {
  try {
    return Services.prefs.getBoolPref(SYNC_PREF, false);
  } catch {
    return false;
  }
}

function parseZttJson(raw) {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const parent = typeof parsed?.parent === "string" && parsed.parent ? parsed.parent : null;
    const collapsed = !!parsed?.collapsed;
    return parent || collapsed ? { parent, collapsed } : null;
  } catch {
    return null;
  }
}

function serializeIncomingZtt(ztt) {
  if (ztt === undefined) {
    return undefined;
  }
  if (ztt === null) {
    return "";
  }
  if (typeof ztt !== "object") {
    return undefined;
  }
  const parent = typeof ztt.parent === "string" && ztt.parent ? ztt.parent : null;
  const collapsed = !!ztt.collapsed;
  return parent || collapsed ? JSON.stringify({ parent, collapsed }) : "";
}

function findLiveTab(tabId, WindowSync) {
  if (!tabId) {
    return null;
  }
  const candidates = [];
  const firstWin = WindowSync?.firstSyncedWindow;
  if (firstWin && !firstWin.closed) {
    candidates.push(firstWin);
  }
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (!win.closed && win !== firstWin) {
      candidates.push(win);
    }
  }
  for (const win of candidates) {
    const el = win.document?.getElementById(tabId);
    if (el && !el.closing && win.gBrowser?.isTab(el)) {
      return el;
    }
  }
  return null;
}

function readLiveTabZtt(tab) {
  if (tab?.ownerDocument?.defaultView?.gZenTreeTabs) {
    const parent = tab.getAttribute(ATTR.parent) || null;
    const collapsed = tab.hasAttribute(ATTR.collapsed);
    return parent || collapsed ? { parent, collapsed } : null;
  }
  return parseZttJson(SessionStore.getCustomTabValue(tab, STORE_KEY));
}

function readZttForId(tabId, WindowSync, ZenSessionStore) {
  const liveTab = findLiveTab(tabId, WindowSync);
  if (liveTab) {
    return readLiveTabZtt(liveTab);
  }
  const sidebarTabs = ZenSessionStore?.getSidebarData?.()?.tabs;
  if (Array.isArray(sidebarTabs)) {
    const entry = sidebarTabs.find(t => t?.zenSyncId === tabId);
    if (entry) {
      return parseZttJson(entry.extData?.[STORE_KEY]);
    }
  }
  return null;
}

function collectMirroredWindows(tabId, sourceWin, touchedWindows) {
  touchedWindows.add(sourceWin);
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (win === sourceWin || win.closed || !win.gZenTreeTabs) {
      continue;
    }
    const mirror = win.document?.getElementById(tabId);
    if (mirror && win.gBrowser?.isTab(mirror)) {
      touchedWindows.add(win);
    }
  }
}

function applyIncomingZttRecords(records, failed, WindowSync) {
  const failedIds = new Set(Array.isArray(failed) ? failed : []);
  const touchedWindows = new Set();

  for (const record of records) {
    if (!record || typeof record.id !== "string" || !record.id || record.deleted || failedIds.has(record.id)) {
      continue;
    }
    const cleartext = record.cleartext;
    if (!cleartext || cleartext.kind !== "tab") {
      continue;
    }
    const data = cleartext.data;
    if (!data || data.pinned !== false || !Object.hasOwn(data, "ztt")) {
      continue;
    }
    const value = serializeIncomingZtt(data.ztt);
    if (value === undefined) {
      continue;
    }
    const tab = findLiveTab(record.id, WindowSync);
    const win = tab?.ownerDocument?.defaultView;
    if (!tab || !win?.gZenTreeTabs) {
      continue;
    }
    win.gZenTreeTabs.receiveSyncState(tab, value);
    collectMirroredWindows(record.id, win, touchedWindows);
  }

  for (const win of touchedWindows) {
    win.gZenTreeTabs.reconcileSyncedTrees();
  }
}

function installSharedSyncPatch(Model, Applier, WindowSync, ZenSessionStore) {
  const origProjections = Model.projections;
  const origApplyBatch = Applier.applyBatch;

  const patch = {
    refs: 0,
    applying: false,
    uninstall: () => {
      if (Model.projections === wrappedProjections) {
        Model.projections = origProjections;
      }
      if (Applier.applyBatch === wrappedApplyBatch) {
        Applier.applyBatch = origApplyBatch;
      }
      Model.invalidate?.();
    },
  };

  function wrappedProjections(...args) {
    const map = origProjections.apply(this, args);
    if (!isNormalTabSyncEnabled() || typeof map?.[Symbol.iterator] !== "function") {
      return map;
    }
    for (const [id, entry] of map) {
      if (entry?.kind !== "tab" || entry.data?.pinned !== false) {
        continue;
      }
      entry.data.ztt = readZttForId(id, WindowSync, ZenSessionStore);
    }
    return map;
  }

  async function wrappedApplyBatch(records, ...rest) {
    patch.applying = true;
    try {
      const failed = await origApplyBatch.call(this, records, ...rest);
      if (isNormalTabSyncEnabled() && Array.isArray(records)) {
        applyIncomingZttRecords(records, failed, WindowSync);
      }
      return failed;
    } finally {
      patch.applying = false;
    }
  }

  Model.projections = wrappedProjections;
  Applier.applyBatch = wrappedApplyBatch;
  Model.invalidate?.();
  return patch;
}

function importOptionalESM(url, exportName) {
  try {
    return ChromeUtils.importESModule(url)?.[exportName] ?? null;
  } catch {
    return null;
  }
}

/**
 * Bridges per-window tree persistence with Zen's singleton Spaces sync modules.
 */
class TreeSync {
  #patch = null;
  #model = null;
  #notifyTimer = null;

  get isApplying() {
    return !!this.#patch?.applying;
  }

  /** Attaches ref-counted hooks onto ZenSpacesSyncModel and ZenSpacesSyncApplier. */
  attach() {
    const Model = importOptionalESM("resource:///modules/zen/ZenSpacesSyncModel.sys.mjs", "ZenSpacesSyncModel");
    const Applier = importOptionalESM("resource:///modules/zen/ZenSpacesSyncApplier.sys.mjs", "ZenSpacesSyncApplier");
    if (!Model || !Applier || typeof Model.projections !== "function" || typeof Applier.applyBatch !== "function") {
      return () => {};
    }

    const WindowSync = importOptionalESM("resource:///modules/zen/ZenWindowSync.sys.mjs", "ZenWindowSync");
    const ZenSessionStore = importOptionalESM("resource:///modules/zen/ZenSessionManager.sys.mjs", "ZenSessionStore");

    let patch = Model[SYNC_PATCH_KEY];
    if (!patch) {
      patch = installSharedSyncPatch(Model, Applier, WindowSync, ZenSessionStore);
      Model[SYNC_PATCH_KEY] = patch;
    }
    patch.refs++;
    this.#patch = patch;
    this.#model = Model;

    let detached = false;
    return () => {
      if (detached) {
        return;
      }
      detached = true;
      clearTimeout(this.#notifyTimer);
      this.#notifyTimer = null;
      this.#patch = null;
      this.#model = null;
      patch.refs--;
      if (patch.refs <= 0) {
        patch.uninstall();
        delete Model[SYNC_PATCH_KEY];
      }
    };
  }

  /** Schedules sync change detection after local tree links change. */
  notifyLocalChange() {
    if (!this.#patch || this.#patch.applying || !isNormalTabSyncEnabled()) {
      return;
    }
    clearTimeout(this.#notifyTimer);
    this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = null;
      if (!this.#patch || this.#patch.applying || !isNormalTabSyncEnabled()) {
        return;
      }
      this.#model?.invalidate?.();
      Services.obs.notifyObservers(null, SIDEBAR_COLLECTED_TOPIC);
    }, SYNC_NOTIFY_DELAY_MS);
  }
}
