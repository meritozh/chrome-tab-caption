/**
 * Stacks reclaim / recall (ADR Phase 4 / §5.6).
 * StackRecords only — not chrome.sessions.
 * Overflow: warn → export or discard (no silent LRU).
 * Reclaim closes mark closingTabIds (suppressClosed — don't pollute user recall lists).
 */

import { TAB_GROUP_ID_NONE } from '../shared/constants.js';
import { resolveTopicCacheSize } from '../shared/config.js';
import {
  createStackRecord,
  persistStackRecords,
} from '../shared/stack-records.js';
import {
  selectReclaimTargets,
  evaluateStackCapacity,
  slotsToFreeForOverflow,
  buildOverflowPending,
  isReclaimCandidate,
} from '../shared/reclaim-policy.js';
import { normalizeUrlKey, computeContentHash } from '../shared/url-normalize.js';
import { colorForTopicKey } from '../shared/physical-groups.js';
import { suppressClosedRemove } from '../shared/suppress-closed.js';
import { probeBeforeUnloadRisk } from '../shared/beforeunload-probe.js';
import { broadcastStacksOverflow } from '../shared/messages.js';
import { runAutoDedupe } from './dedupe.js';
import { resolveFocusedActiveTabId } from './focused-tab.js';

/**
 * @typedef {import('../shared/stack-records.js').StackRecordStore} StackRecordStore
 * @typedef {import('../shared/topic-cache.js').TopicCacheLru} TopicCacheLru
 */

/**
 * Resolve topic + live group metadata for a tab about to be reclaimed.
 * @param {chrome.tabs.Tab} tab
 * @param {TopicCacheLru | null | undefined} topicCache
 */
export async function resolveStackMetadata(tab, topicCache) {
  /** @type {{ topicKey?: string, topicLabel?: string, groupTitle?: string, groupColor?: string }} */
  const meta = {};

  const groupId = typeof tab.groupId === 'number' ? tab.groupId : TAB_GROUP_ID_NONE;
  if (groupId !== TAB_GROUP_ID_NONE && globalThis.chrome?.tabGroups?.get) {
    try {
      const group = await chrome.tabGroups.get(groupId);
      if (group?.title) meta.groupTitle = group.title;
      if (group?.color) meta.groupColor = String(group.color);
    } catch {
      // group gone
    }
  }

  if (topicCache) {
    const urlKey = normalizeUrlKey(tab.url || '');
    if (urlKey) {
      const contentHash = await computeContentHash({
        title: tab.title || '',
        excerpt: '',
        url: urlKey,
      });
      const best = topicCache.peekBestForUrl?.(urlKey, contentHash);
      if (best?.topicKey) {
        meta.topicKey = best.topicKey;
        meta.topicLabel = best.topicLabel || best.topicKey;
      }
    }
  }

  // Prefer group title as topic label fallback for recall restore.
  if (!meta.topicLabel && meta.groupTitle) {
    meta.topicLabel = meta.groupTitle;
  }
  if (!meta.topicKey && meta.topicLabel) {
    meta.topicKey = meta.topicLabel.toLowerCase().replace(/\s+/g, '-');
  }
  if (!meta.groupTitle && meta.topicLabel) {
    meta.groupTitle = meta.topicLabel;
  }
  if (!meta.groupColor && meta.topicKey) {
    meta.groupColor = colorForTopicKey(meta.topicKey);
  }

  return meta;
}

/**
 * Restore saved group metadata onto a newly created tab (ADR recall).
 * Same-window same title → join; else create group with saved color/title.
 * @param {number} tabId
 * @param {number} windowId
 * @param {{ groupTitle?: string, groupColor?: string, topicKey?: string, topicLabel?: string }} meta
 */
export async function restoreGroupMetadata(tabId, windowId, meta) {
  const title = (meta.groupTitle || meta.topicLabel || '').trim();
  if (!title || !globalThis.chrome?.tabs?.group) {
    return { restored: false, reason: 'no-metadata' };
  }

  try {
    /** @type {number | undefined} */
    let groupId;
    if (chrome.tabGroups?.query) {
      const existing = await chrome.tabGroups.query({ windowId });
      const match = existing.find(
        (g) => (g.title || '').toLowerCase() === title.toLowerCase(),
      );
      if (match) groupId = match.id;
    }

    if (typeof groupId === 'number') {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
    } else {
      groupId = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId },
      });
    }

    const color =
      meta.groupColor ||
      (meta.topicKey ? colorForTopicKey(meta.topicKey) : undefined);
    if (chrome.tabGroups?.update) {
      /** @type {chrome.tabGroups.UpdateProperties} */
      const update = { title: title.slice(0, 50) };
      if (color) update.color = /** @type {any} */ (color);
      await chrome.tabGroups.update(groupId, update);
    }
    return { restored: true, groupId, title };
  } catch (err) {
    return { restored: false, error: String(err?.message || err) };
  }
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.config
 * @param {StackRecordStore} opts.stackStore
 * @param {TopicCacheLru} [opts.topicCache]
 * @param {Set<number>} opts.closingTabIds
 * @param {(pending: object | null) => Promise<void> | void} [opts.setOverflowPending]
 * @param {object | null} [opts.overflowPending]
 * @param {typeof chrome.tabs} [opts.tabsApi]
 * @param {typeof chrome.windows} [opts.windowsApi]
 * @param {typeof chrome.scripting} [opts.scriptingApi]
 * @param {boolean} [opts.probeUnload]
 * @param {{ push: (e: object) => object }} [opts.activityLog]
 */
export async function maybeReclaim(opts) {
  const config = opts.config || {};
  const stackStore = opts.stackStore;
  const closingTabIds = opts.closingTabIds;
  const tabsApi = opts.tabsApi ?? globalThis.chrome?.tabs;

  // ADR order: always auto-dedupe before reclaim counting — even if stacking is off.
  const dedupe =
    closingTabIds != null
      ? await runAutoDedupe({
          config,
          closingTabIds,
          tabsApi,
          windowsApi: opts.windowsApi,
          scriptingApi: opts.scriptingApi,
          activityLog: opts.activityLog,
          probeUnload: opts.probeUnload,
          tabActivity: opts.tabActivity,
        })
      : { closed: 0, skipped: 'noClosingSet', stub: false };

  if (config.autoStackEnabled === false) {
    return { reclaimed: 0, skipped: 'autoStackDisabled', stub: false, dedupe };
  }

  if (!tabsApi?.query || !stackStore || !closingTabIds) {
    return { reclaimed: 0, skipped: 'unavailable', stub: false, dedupe };
  }

  if (opts.overflowPending?.needsUserAction) {
    return {
      reclaimed: 0,
      skipped: 'overflowPending',
      overflowPending: opts.overflowPending,
      stub: false,
      dedupe,
    };
  }

  /** @type {chrome.tabs.Tab[]} */
  const rawTabs = await tabsApi.query({});
  // Apply in-SW activation touches so a just-selected tab sorts as recent
  // even when Chrome's lastAccessed has not caught up yet.
  const tabs =
    typeof opts.tabActivity?.applyToTabs === 'function'
      ? opts.tabActivity.applyToTabs(rawTabs)
      : rawTabs;
  const maxOpenTabs = Math.max(1, Number(config.maxOpenTabs) || 50);
  const stackSize = resolveTopicCacheSize(config);
  stackStore.maxSize = stackSize;

  // Prefer the focused window's active tab (not an arbitrary window's .active).
  // Never reclaim this id — switching to a tab must not vanish it.
  const protectActiveTabId = await resolveFocusedActiveTabId(
    tabs,
    tabsApi,
    opts.windowsApi ?? globalThis.chrome?.windows,
  );

  // Probe unload risk only for sync-eligible candidates we might take (cap work).
  /** @type {Set<number>} */
  const beforeUnloadRiskIds = new Set();
  if (opts.probeUnload !== false) {
    const prelim = selectReclaimTargets(tabs, {
      maxOpenTabs,
      protectActiveTabId,
      limit: Math.max(8, excessCap(tabs.length, maxOpenTabs) + 4),
    });
    for (const tab of prelim) {
      if (await probeBeforeUnloadRisk(tab.id, opts.scriptingApi)) {
        beforeUnloadRiskIds.add(tab.id);
      }
    }
  }

  const targets = selectReclaimTargets(tabs, {
    maxOpenTabs,
    protectActiveTabId,
    beforeUnloadRiskIds,
  });

  if (!targets.length) {
    return { reclaimed: 0, candidates: 0, stub: false, dedupe };
  }

  const capacity = evaluateStackCapacity({
    size: stackStore.size,
    maxSize: stackSize,
    incoming: targets.length,
  });

  if (capacity.accept <= 0) {
    const pending = buildOverflowPending({
      size: stackStore.size,
      maxSize: stackSize,
      blockedIncoming: capacity.blocked || targets.length,
      reason: capacity.reason === 'partial' ? 'partial' : 'at_capacity',
    });
    await opts.setOverflowPending?.(pending);
    broadcastStacksOverflow(pending);
    return { reclaimed: 0, overflow: true, overflowPending: pending, stub: false, dedupe };
  }

  const toReclaim = targets.slice(0, capacity.accept);
  let reclaimed = 0;
  /** @type {string[]} */
  const errors = [];

  for (const tab of toReclaim) {
    if (!isReclaimCandidate(tab, { beforeUnloadRiskIds })) continue;
    if (!tab.url) continue;

    const meta = await resolveStackMetadata(tab, opts.topicCache);
    const record = createStackRecord({
      url: tab.url,
      title: tab.title || tab.url,
      favIconUrl: tab.favIconUrl,
      topicKey: meta.topicKey,
      topicLabel: meta.topicLabel,
      groupTitle: meta.groupTitle,
      groupColor: meta.groupColor,
      windowIdHint: tab.windowId,
      lastAccessedAt: Number(tab.lastAccessed) || Date.now(),
    });

    const pushed = stackStore.tryPush(record);
    if (!pushed.accepted) {
      const pending = buildOverflowPending({
        size: stackStore.size,
        maxSize: stackSize,
        blockedIncoming: toReclaim.length - reclaimed,
        reason: 'at_capacity',
      });
      await opts.setOverflowPending?.(pending);
      broadcastStacksOverflow(pending);
      break;
    }

    const closed = await suppressClosedRemove(tab.id, closingTabIds, tabsApi);
    if (!closed.ok || closed.alreadyClosed) {
      // Roll back — we did not close this tab (failure or someone else did).
      stackStore.remove(record.id);
      if (!closed.ok) {
        errors.push(closed.error || `failed to close ${tab.id}`);
      }
      continue;
    }
    reclaimed += 1;
  }

  if (reclaimed > 0) {
    await persistStackRecords(stackStore);
  }

  if (capacity.needsUserAction && capacity.blocked > 0) {
    const pending = buildOverflowPending({
      size: stackStore.size,
      maxSize: stackSize,
      blockedIncoming: capacity.blocked,
      reason: capacity.reason === 'partial' ? 'partial' : 'at_capacity',
    });
    await opts.setOverflowPending?.(pending);
    broadcastStacksOverflow(pending);
    return {
      reclaimed,
      overflow: true,
      overflowPending: pending,
      errors,
      stub: false,
      dedupe,
    };
  }

  return { reclaimed, errors, stub: false, dedupe };
}

function excessCap(openCount, maxOpenTabs) {
  return Math.max(0, openCount - maxOpenTabs);
}

/**
 * Reconcile overflowPending after removing a single record (delete or recall).
 * @param {StackRecordStore} store
 * @param {object | null | undefined} overflowPending
 * @param {(pending: object | null) => Promise<void> | void} [setOverflowPending]
 */
async function reconcileOverflowAfterRemoval(store, overflowPending, setOverflowPending) {
  if (!overflowPending?.needsUserAction) {
    return overflowPending ?? null;
  }
  const blocked = Math.max(0, Number(overflowPending.blocked) || 0);
  if (store.size > store.maxSize) {
    const next = buildOverflowPending({
      size: store.size,
      maxSize: store.maxSize,
      blockedIncoming: blocked,
      reason: overflowPending.reason === 'over_capacity' ? 'over_capacity' : undefined,
    });
    await setOverflowPending?.(next);
    broadcastStacksOverflow(next);
    return next;
  }
  const stillBlocked = blocked > 0 && store.size >= store.maxSize;
  if (!stillBlocked) {
    await setOverflowPending?.(null);
    broadcastStacksOverflow({
      needsUserAction: false,
      cleared: true,
      stackSize: store.maxSize,
      stackCount: store.size,
    });
    return null;
  }
  const next = buildOverflowPending({
    size: store.size,
    maxSize: store.maxSize,
    blockedIncoming: blocked,
    reason: overflowPending.reason || 'at_capacity',
  });
  await setOverflowPending?.(next);
  broadcastStacksOverflow(next);
  return next;
}

/**
 * Permanently delete a single stacked tab record (without opening a tab).
 * @param {string} stackId
 * @param {object} [opts]
 * @param {StackRecordStore} opts.stackStore
 * @param {object | null} [opts.overflowPending]
 * @param {(pending: object | null) => Promise<void> | void} [opts.setOverflowPending]
 * @param {typeof chrome.storage} [opts.storage]
 */
export async function deleteStack(stackId, opts = {}) {
  const store = opts.stackStore;
  if (!store) {
    return { ok: false, error: 'stack store unavailable' };
  }
  const id = String(stackId || '');
  const removed = store.remove(id);
  if (!removed) {
    return { ok: false, error: `unknown stackId: ${id}` };
  }
  await persistStackRecords(store, opts.storage);
  const nextOverflowPending = await reconcileOverflowAfterRemoval(
    store,
    opts.overflowPending,
    opts.setOverflowPending,
  );
  return {
    ok: true,
    stub: false,
    stackId: id,
    deleted: removed,
    stackCount: store.size,
    overflowPending: nextOverflowPending,
  };
}

/**
 * Recall a stacked tab: create URL + restore group from StackRecord / topic cache.
 * Prefers the caller's window (single-window Organize end state).
 * @param {string} stackId
 * @param {object} opts
 * @param {StackRecordStore} opts.stackStore
 * @param {TopicCacheLru} [opts.topicCache]
 * @param {number} [opts.windowId]
 * @param {typeof chrome.tabs} [opts.tabsApi]
 * @param {object | null} [opts.overflowPending]
 * @param {(pending: object | null) => Promise<void> | void} [opts.setOverflowPending]
 */
export async function recallStack(stackId, opts = {}) {
  const store = opts.stackStore;
  if (!store) {
    return { ok: false, error: 'stack store unavailable' };
  }
  const id = String(stackId || '');
  const record = store.getById(id);
  if (!record) {
    return { ok: false, error: `unknown stackId: ${id}` };
  }
  if (!record.url) {
    return { ok: false, error: 'stack record missing url' };
  }

  const tabsApi = opts.tabsApi ?? globalThis.chrome?.tabs;
  if (!tabsApi?.create) {
    return { ok: false, error: 'tabs.create unavailable' };
  }

  /** @type {chrome.tabs.CreateProperties} */
  const createProps = { url: record.url, active: true };
  // Prefer live target window (single-window merge) over stale windowIdHint.
  if (typeof opts.windowId === 'number') {
    createProps.windowId = opts.windowId;
  } else if (typeof record.windowIdHint === 'number') {
    createProps.windowId = record.windowIdHint;
  }

  let tab;
  try {
    tab = await tabsApi.create(createProps);
  } catch (err) {
    // windowIdHint may be stale — retry without it.
    if (createProps.windowId != null) {
      try {
        delete createProps.windowId;
        tab = await tabsApi.create(createProps);
      } catch (err2) {
        return { ok: false, error: String(err2?.message || err2) };
      }
    } else {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  const windowId =
    typeof tab.windowId === 'number'
      ? tab.windowId
      : typeof opts.windowId === 'number'
        ? opts.windowId
        : undefined;

  // Topic cache wins for group merge when StackRecord metadata is thin (ADR §5.6).
  let cacheMeta = {};
  if (opts.topicCache) {
    try {
      cacheMeta = await resolveStackMetadata(
        { url: record.url, title: record.title || record.url, groupId: -1 },
        opts.topicCache,
      );
    } catch {
      cacheMeta = {};
    }
  }

  const topicKey = record.topicKey || cacheMeta.topicKey;
  const topicLabel = record.topicLabel || cacheMeta.topicLabel || topicKey;
  const groupTitle = record.groupTitle || topicLabel || cacheMeta.groupTitle;
  const groupColor =
    record.groupColor || cacheMeta.groupColor || (topicKey ? colorForTopicKey(topicKey) : undefined);

  let groupRestore = { restored: false };
  if (typeof tab.id === 'number' && typeof windowId === 'number') {
    groupRestore = await restoreGroupMetadata(tab.id, windowId, {
      groupTitle,
      groupColor,
      topicKey,
      topicLabel,
    });
  }

  store.remove(id);
  await persistStackRecords(store);
  await reconcileOverflowAfterRemoval(
    store,
    opts.overflowPending,
    opts.setOverflowPending,
  );

  return {
    ok: true,
    stub: false,
    tabId: tab.id,
    windowId,
    stackId: id,
    groupRestore,
  };
}

/**
 * Handle overflow CTA: export (JSON + discard oldest) or discard oldest.
 * @param {object} opts
 * @param {'export' | 'discard'} opts.action
 * @param {StackRecordStore} opts.stackStore
 * @param {object | null} [opts.overflowPending]
 * @param {(pending: object | null) => Promise<void> | void} [opts.setOverflowPending]
 * @param {number} [opts.count]
 */
export async function exportOrDiscardStacks(opts) {
  const action = opts.action === 'export' ? 'export' : 'discard';
  const store = opts.stackStore;
  if (!store) return { ok: false, error: 'stack store unavailable' };

  const pending = opts.overflowPending;
  const liveExcess = Math.max(0, store.size - store.maxSize);
  // Refuse stale CTA clicks once the overflow gate was cleared (e.g. topicCacheSize raised).
  if (!pending?.needsUserAction && liveExcess <= 0) {
    return { ok: false, error: 'no overflow pending', stackCount: store.size };
  }

  // Shrink excess and blocked reclaim are separate — do not double-count.
  const blockedIncoming =
    typeof opts.count === 'number'
      ? Math.max(0, opts.count)
      : Math.max(0, Number(pending?.blocked) || 0);

  const freeCount = slotsToFreeForOverflow({
    size: store.size,
    maxSize: store.maxSize,
    incomingSlots: blockedIncoming,
  });

  if (freeCount <= 0) {
    await opts.setOverflowPending?.(null);
    return {
      ok: true,
      stub: false,
      action,
      discarded: 0,
      stackCount: store.size,
      cleared: true,
    };
  }

  let exportJson = null;
  if (action === 'export') {
    exportJson = store.exportJson({ oldestOnly: freeCount });
  }

  const discarded = store.discardOldest(freeCount);
  await persistStackRecords(store);
  await opts.setOverflowPending?.(null);

  return {
    ok: true,
    stub: false,
    action,
    discarded: discarded.length,
    exportJson,
    stackCount: store.size,
  };
}
