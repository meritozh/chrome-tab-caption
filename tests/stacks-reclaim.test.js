import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { StackRecordStore } from '../shared/stack-records.js';
import { maybeReclaim, exportOrDiscardStacks, recallStack, deleteStack } from '../background/stacks.js';

function makeTabsApi(initialTabs) {
  /** @type {Map<number, object>} */
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  let nextId = Math.max(0, ...tabs.keys()) + 1;
  return {
    async query() {
      return [...tabs.values()];
    },
    async get(id) {
      const t = tabs.get(id);
      if (!t) throw new Error(`missing tab ${id}`);
      return t;
    },
    async remove(id) {
      if (!tabs.has(id)) throw new Error(`missing tab ${id}`);
      tabs.delete(id);
    },
    async create(props) {
      const id = nextId++;
      const tab = {
        id,
        url: props.url,
        windowId: props.windowId ?? 1,
        active: props.active !== false,
        title: props.url,
      };
      tabs.set(id, tab);
      return tab;
    },
    _tabs: tabs,
  };
}

describe('maybeReclaim integration (mocked tabs)', () => {
  it('reclaims excess tabs into StackRecords and marks suppressClosed', async () => {
    const tabsApi = makeTabsApi([
      { id: 1, url: 'https://a.test/1', lastAccessed: 100, window: false, windowId: 1 },
      { id: 2, url: 'https://a.test/2', lastAccessed: 50, pinned: false, windowId: 1 },
      { id: 3, url: 'https://a.test/3', lastAccessed: 10, pinned: false, windowId: 1, active: true },
      { id: 4, url: 'https://a.test/4', lastAccessed: 5, pinned: false, windowId: 1 },
    ]);
    const store = new StackRecordStore(500);
    /** @type {Set<number>} */
    const closingTabIds = new Set();
    const result = await maybeReclaim({
      config: { maxOpenTabs: 2, topicCacheSize: 500, autoStackEnabled: true },
      stackStore: store,
      closingTabIds,
      tabsApi,
      probeUnload: false,
      setOverflowPending: async () => {},
    });

    assert.equal(result.stub, false);
    assert.equal(result.reclaimed, 2);
    assert.equal(store.size, 2);
    // Least-recent: 4 then 2 (3 is active protected; 1 is newer)
    assert.deepEqual(
      store.list().map((r) => r.url).sort(),
      ['https://a.test/2', 'https://a.test/4'].sort(),
    );
    assert.equal(tabsApi._tabs.size, 2);
    // suppressClosed: ids were registered during close (cleared by SW onRemoved in prod)
    assert.ok(closingTabIds.has(4) || closingTabIds.has(2));
  });

  it('does not keep a StackRecord when remove races alreadyClosed', async () => {
    const tabsApi = makeTabsApi([
      { id: 1, url: 'https://a.test/1', lastAccessed: 100, windowId: 1 },
      { id: 2, url: 'https://a.test/2', lastAccessed: 10, windowId: 1 },
      { id: 3, url: 'https://a.test/3', lastAccessed: 5, windowId: 1, active: true },
    ]);
    // Simulate user/dedupe already closing the reclaim target.
    const doomed = 2;
    tabsApi.remove = async (id) => {
      if (id === doomed) {
        tabsApi._tabs.delete(id);
        throw new Error(`No tab with id: ${id}`);
      }
      if (!tabsApi._tabs.has(id)) throw new Error(`missing tab ${id}`);
      tabsApi._tabs.delete(id);
    };
    tabsApi.get = async (id) => {
      if (!tabsApi._tabs.has(id)) throw new Error(`missing tab ${id}`);
      return tabsApi._tabs.get(id);
    };
    const store = new StackRecordStore(500);
    const result = await maybeReclaim({
      config: { maxOpenTabs: 1, topicCacheSize: 500, autoStackEnabled: true },
      stackStore: store,
      closingTabIds: new Set(),
      tabsApi,
      probeUnload: false,
      setOverflowPending: async () => {},
    });
    // Target 2 was alreadyClosed — must not leave a stack record for it.
    assert.equal(
      store.list().some((r) => r.url === 'https://a.test/2'),
      false,
    );
    assert.ok((result.reclaimed ?? 0) >= 0);
  });

  it('pauses reclaim and reports overflow when stack is full', async () => {
    const tabsApi = makeTabsApi([
      { id: 1, url: 'https://a.test/1', lastAccessed: 1, windowId: 1 },
      { id: 2, url: 'https://a.test/2', lastAccessed: 2, windowId: 1 },
      { id: 3, url: 'https://a.test/3', lastAccessed: 3, windowId: 1 },
    ]);
    const store = new StackRecordStore(1);
    store.tryPush({
      id: 'existing',
      url: 'https://old.test',
      title: 'Old',
      reclaimedAt: 1,
      lastAccessedAt: 1,
    });
    /** @type {object | null} */
    let pending = null;
    const result = await maybeReclaim({
      config: { maxOpenTabs: 1, topicCacheSize: 1, autoStackEnabled: true },
      stackStore: store,
      closingTabIds: new Set(),
      tabsApi,
      probeUnload: false,
      overflowPending: null,
      setOverflowPending: async (p) => {
        pending = p;
      },
    });
    assert.equal(result.reclaimed, 0);
    assert.equal(result.overflow, true);
    assert.equal(pending?.needsUserAction, true);
    assert.equal(store.size, 1);
    assert.equal(tabsApi._tabs.size, 3);
  });

  it('export frees oldest records and clears overflow pending', async () => {
    const store = new StackRecordStore(2);
    store.tryPush({
      id: 'a',
      url: 'https://a.test',
      title: 'A',
      reclaimedAt: 1,
      lastAccessedAt: 1,
    });
    store.tryPush({
      id: 'b',
      url: 'https://b.test',
      title: 'B',
      reclaimedAt: 2,
      lastAccessedAt: 2,
    });
    let pending = {
      needsUserAction: true,
      excess: 0,
      blocked: 1,
      reason: 'at_capacity',
    };
    const result = await exportOrDiscardStacks({
      action: 'export',
      stackStore: store,
      overflowPending: pending,
      setOverflowPending: async (p) => {
        pending = p;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.discarded, 1);
    assert.ok(typeof result.exportJson === 'string');
    assert.match(result.exportJson, /https:\/\/a\.test/);
    assert.equal(pending, null);
    assert.equal(store.size, 1);
  });

  it('refuses export/discard when overflow gate is already cleared', async () => {
    const store = new StackRecordStore(2);
    store.tryPush({
      id: 'a',
      url: 'https://a.test',
      title: 'A',
      reclaimedAt: 1,
      lastAccessedAt: 1,
    });
    store.tryPush({
      id: 'b',
      url: 'https://b.test',
      title: 'B',
      reclaimedAt: 2,
      lastAccessedAt: 2,
    });
    const result = await exportOrDiscardStacks({
      action: 'discard',
      stackStore: store,
      overflowPending: null,
    });
    assert.equal(result.ok, false);
    assert.equal(store.size, 2);
  });

  it('shrink overflow discards only the excess (not 2x)', async () => {
    const store = new StackRecordStore(2);
    // Force over capacity the way SET_CONFIG shrink does (push then lower maxSize).
    store.push({
      id: 'a',
      url: 'https://a.test',
      title: 'A',
      reclaimedAt: 1,
      lastAccessedAt: 1,
    });
    store.push({
      id: 'b',
      url: 'https://b.test',
      title: 'B',
      reclaimedAt: 2,
      lastAccessedAt: 2,
    });
    store.push({
      id: 'c',
      url: 'https://c.test',
      title: 'C',
      reclaimedAt: 3,
      lastAccessedAt: 3,
    });
    store.maxSize = 2;
    assert.equal(store.size, 3);
    let pending = {
      needsUserAction: true,
      reason: 'over_capacity',
      excess: 1,
      blocked: 0,
    };
    const result = await exportOrDiscardStacks({
      action: 'discard',
      stackStore: store,
      overflowPending: pending,
      setOverflowPending: async (p) => {
        pending = p;
      },
    });
    assert.equal(result.discarded, 1);
    assert.equal(store.size, 2);
    assert.equal(pending, null);
  });

  it('recallStack creates a tab and removes the record', async () => {
    const store = new StackRecordStore(10);
    store.tryPush({
      id: 'stack_1',
      url: 'https://recall.test/page',
      title: 'Recall me',
      groupTitle: 'Research',
      groupColor: 'blue',
      topicKey: 'research',
      topicLabel: 'Research',
      reclaimedAt: 10,
      lastAccessedAt: 10,
      windowIdHint: 1,
    });
    const tabsApi = makeTabsApi([]);
    // tabGroups unavailable in node — restoreGroupMetadata fails soft
    const result = await recallStack('stack_1', { stackStore: store, tabsApi, windowId: 1 });
    assert.equal(result.ok, true);
    assert.equal(result.tabId != null, true);
    assert.equal(store.getById('stack_1'), null);
    assert.equal(tabsApi._tabs.get(result.tabId)?.url, 'https://recall.test/page');
  });

  it('deleteStack removes a single record and persists without opening a tab', async () => {
    const store = new StackRecordStore(10);
    store.tryPush({
      id: 'stack_del_1',
      url: 'https://delete.test/a',
      title: 'Delete me',
      reclaimedAt: 10,
      lastAccessedAt: 10,
    });
    store.tryPush({
      id: 'stack_keep_1',
      url: 'https://keep.test/b',
      title: 'Keep me',
      reclaimedAt: 20,
      lastAccessedAt: 20,
    });
    /** @type {Record<string, unknown>} */
    const persisted = {};
    const storage = {
      local: {
        async set(obj) {
          Object.assign(persisted, obj);
        },
      },
    };
    const result = await deleteStack('stack_del_1', { stackStore: store, storage });
    assert.equal(result.ok, true);
    assert.equal(result.stackId, 'stack_del_1');
    assert.equal(result.deleted?.title, 'Delete me');
    assert.equal(result.stackCount, 1);
    assert.equal(store.getById('stack_del_1'), null);
    assert.ok(store.getById('stack_keep_1'));
    assert.equal(persisted.stackRecords?.records?.length, 1);
  });

  it('deleteStack returns error for unknown stackId', async () => {
    const store = new StackRecordStore(10);
    const result = await deleteStack('missing_id', { stackStore: store });
    assert.equal(result.ok, false);
    assert.match(String(result.error), /unknown stackId/);
  });

  it('deleteStack clears overflowPending once capacity is freed', async () => {
    const store = new StackRecordStore(2);
    store.push({ id: 'a', url: 'https://a.test', title: 'A', reclaimedAt: 1, lastAccessedAt: 1 });
    store.push({ id: 'b', url: 'https://b.test', title: 'B', reclaimedAt: 2, lastAccessedAt: 2 });
    let pending = {
      needsUserAction: true,
      reason: 'at_capacity',
      excess: 0,
      blocked: 1,
      stackSize: 2,
      stackCount: 2,
    };
    const result = await deleteStack('a', {
      stackStore: store,
      overflowPending: pending,
      setOverflowPending: async (p) => {
        pending = p;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(store.size, 1);
    assert.equal(pending, null);
    assert.equal(result.overflowPending, null);
  });

  it('deleteStack updates overflowPending when still over capacity after shrink', async () => {
    const store = new StackRecordStore(1);
    store.push({ id: 'a', url: 'https://a.test', title: 'A', reclaimedAt: 1, lastAccessedAt: 1 });
    store.push({ id: 'b', url: 'https://b.test', title: 'B', reclaimedAt: 2, lastAccessedAt: 2 });
    store.push({ id: 'c', url: 'https://c.test', title: 'C', reclaimedAt: 3, lastAccessedAt: 3 });
    let pending = {
      needsUserAction: true,
      reason: 'over_capacity',
      excess: 2,
      blocked: 0,
      stackSize: 1,
      stackCount: 3,
    };
    const res1 = await deleteStack('a', {
      stackStore: store,
      overflowPending: pending,
      setOverflowPending: async (p) => {
        pending = p;
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(store.size, 2);
    assert.equal(pending?.needsUserAction, true);
    assert.equal(pending?.excess, 1);
    assert.equal(pending?.stackCount, 2);

    const res2 = await deleteStack('b', {
      stackStore: store,
      overflowPending: pending,
      setOverflowPending: async (p) => {
        pending = p;
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(store.size, 1);
    assert.equal(pending, null);
  });
});
