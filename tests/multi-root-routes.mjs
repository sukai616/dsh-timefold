// I54 多目录工作区覆盖：routes-core 多根 execute、agentBusy 跨会话、intent-journal 记录与恢复、
// maintenance 多 store 清理。移植并适配自 dsh-recall-plugin 944918c 的 tests/unit/multi-root.test.js。
import assert from 'node:assert';
import { createRoutesCore } from '../lib/routes-core.js';
import { combineTreeIds } from '../lib/snapshots.js';
import { createAgentBusy, normalizeWorkdir } from '../lib/agent-busy.js';
import { createIntentJournal } from '../lib/intent-journal.js';
import { createMaintenance } from '../lib/maintenance.js';
import * as E from '../lib/errors.js';

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); fail++; }
}
const SID = 's1';
const R1 = '/ws1';
const R2 = '/ws2';
const STORE1 = { dir: '/s1', git: '/s1/git/.git' };
const STORE2 = { dir: '/s2', git: '/s2/git/.git' };

// ---- routes-core ----
function makeDeps(opts = {}) {
  const state = {
    snapshots: new Map([['m1', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] }]]),
    stores: new Map([[R1, STORE1], [R2, STORE2]]),
    gitExe: 'git-exe',
    errors: []
  };
  const calls = { snapshot: [], begin: [], advance: [], clear: [], rollback: 0, rescue: null, enqueueMany: null, enqueueFor: 0, guard: [], busyRoots: null };
  const deps = {
    rt: {
      state,
      recordError: (m) => state.errors.push(String(m)),
      resolveStore: async (root) => state.stores.get(root) || null,
      runShell: async (cmd) => {
        const c = String(cmd);
        if (c.indexOf('SNAP ') === 0) {
          const [, root] = c.split(' ');
          calls.snapshot.push(root);
          return 'TREE t-' + root + '\nSNAP_OK';
        }
        return '';
      },
      scripts: { snapshotScript: (root) => 'SNAP ' + root }
    },
    snaps: {
      diffFor: async () => ({ changes: [], total: 7, truncated: false, treeId: null }),
      rollbackFor: async () => {
        calls.rollback++;
        return opts.rollback || { ok: true, count: 9 };
      },
      resolveCutSeq: async () => 5,
      resolveStaleQueueItemIds: async () => [],
      guardStoreFormat: async (store) => {
        calls.guard.push(store.dir);
        return true;
      }
    },
    intentJournal: {
      begin: async (store, root, fields) => calls.begin.push({ store, root, fields }),
      advance: async (store, phase) => calls.advance.push({ store, phase }),
      clear: async (store) => calls.clear.push(store),
      read: async () => null,
      file: () => '/s1/recall-intent.json',
      recover: async () => false
    },
    state,
    cfg: { baseExcludes: [] },
    supported: true,
    enqueueFor: (_root, task) => {
      calls.enqueueFor++;
      return task();
    },
    enqueueMany: (roots, task) => {
      calls.enqueueMany = roots.slice();
      return task();
    },
    agentBusy: (_sid, _root, roots) => {
      calls.busyRoots = roots;
      return Boolean(opts.busy);
    },
    rescueRollback: async (_d, o) => {
      calls.rescue = o;
      return { ok: false, code: E.RECALL_ROLLBACK_FAILED, message: 'rescue' };
    },
    E
  };
  return { deps, state, calls };
}

await check('execute both：锁全部目录、逐目录安全快照、意图带 roots、STALE 指纹为合并值', async () => {
  const { deps, calls } = makeDeps();
  const routes = createRoutesCore(deps);
  const previewTree = combineTreeIds(['t-' + R1, 't-' + R2]);
  const res = await routes.execute({ messageId: 'm1', previewTreeId: previewTree, sessionId: SID });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.count, 9);
  assert.deepStrictEqual(calls.enqueueMany, [R1, R2]);
  assert.strictEqual(calls.enqueueFor, 0);
  assert.deepStrictEqual(calls.snapshot, [R1, R2]);
  assert.strictEqual(calls.begin[0].root, R1);
  assert.deepStrictEqual(calls.begin[0].fields.roots, [R1, R2]);
  assert.strictEqual(calls.rollback, 1);
  assert.strictEqual(calls.clear.length, 1);
});

await check('execute both：预览后任一目录变化（合并指纹不符）→ STALE，不进入回退', async () => {
  const { deps, calls } = makeDeps();
  const routes = createRoutesCore(deps);
  const res = await routes.execute({ messageId: 'm1', previewTreeId: combineTreeIds(['t-' + R1, 't-other']), sessionId: SID });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, E.RECALL_STALE);
  assert.strictEqual(calls.rollback, 0);
});

await check('execute both：其余目录 store 格式拒写 → FORMAT_BLOCKED，零安全快照', async () => {
  const { deps, calls } = makeDeps();
  deps.snaps.guardStoreFormat = async (store) => store.dir !== STORE2.dir;
  const routes = createRoutesCore(deps);
  const res = await routes.execute({ messageId: 'm1' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, E.RECALL_FORMAT_BLOCKED);
  assert.deepStrictEqual(calls.snapshot, []);
});

await check('execute both：回退失败时 rescue 收到全部目标目录', async () => {
  const { deps, calls } = makeDeps({ rollback: { ok: false, partial: true, error: 'bad' } });
  const routes = createRoutesCore(deps);
  const res = await routes.execute({ messageId: 'm1' });
  assert.strictEqual(res.ok, false);
  assert.deepStrictEqual(calls.rescue.targets, [{ root: R1, store: STORE1 }, { root: R2, store: STORE2 }]);
});

await check('preview：agentBusy 收到多目录清单；队列锁全部目录', async () => {
  const { deps, calls } = makeDeps();
  const routes = createRoutesCore(deps);
  const res = await routes.preview({ messageId: 'm1', sessionId: SID });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(calls.busyRoots, [R1, R2]);
  assert.deepStrictEqual(calls.enqueueMany, [R1, R2]);
});

await check('execute both：单根快照仍走 enqueueFor，意图不带 roots', async () => {
  const { deps, calls, state } = makeDeps();
  state.snapshots.set('m1', { root: R1, time: 1, sessionId: SID });
  const routes = createRoutesCore(deps);
  const res = await routes.execute({ messageId: 'm1' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(calls.enqueueFor, 1);
  assert.strictEqual(calls.enqueueMany, null);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(calls.begin[0].fields, 'roots'), false);
});

// ---- agentBusy ----
await check('agentBusy：运行中 agent 的其余目录命中目标目录 → busy', async () => {
  const ctx = { agents: { list: () => [{ id: 'a1', status: 'running', session: { id: 's2', header: { cwd: '/wsA' } } }] } };
  const rt = { rootsOfSession: () => ['/wsA', R2], currentDirOf: (s) => s && s.header && s.header.cwd };
  const busy = createAgentBusy(ctx, rt);
  assert.strictEqual(busy(null, R1, [R2]), true);
  assert.strictEqual(busy(null, R1, ['/wsB']), false);
  assert.strictEqual(busy(null, '/wsA'), true);
  assert.strictEqual(busy('a1', null), true);
});

await check('agentBusy：非 running 忽略；rootsOfSession 缺席回落 currentDirOf/header.cwd', async () => {
  const rt = { currentDirOf: (s) => s && s.header && s.header.cwd };
  const ctx = { agents: { list: () => [
    { id: 'a-idle', status: 'idle', session: { header: { cwd: R1 } } },
    { id: 'a-run', status: 'running', session: { header: { cwd: R1 } } }
  ] } };
  const busy = createAgentBusy(ctx, rt);
  assert.strictEqual(busy(null, R1), true);
  assert.strictEqual(busy(null, R2), false);
});

await check('agentBusy：服务缺席 fail-open，normalizeWorkdir 去尾分隔符', async () => {
  const busy = createAgentBusy({ get agents() { throw new Error('absent'); } }, {});
  assert.strictEqual(busy(null, R1, [R2]), false);
  assert.strictEqual(normalizeWorkdir('/wsA/'), '/wsA');
  assert.strictEqual(normalizeWorkdir('/wsA///'), '/wsA');
  assert.strictEqual(normalizeWorkdir(''), '');
  assert.strictEqual(normalizeWorkdir('C:\\Foo\\', true), 'c:\\foo');
});

// ---- intent-journal ----
await check('intent-journal：begin 写入 roots；read/advance 保留；recover 把全部目录交给 bus 与 reset', async () => {
  const files = new Map();
  const calls = { busyRoots: null, resetArgs: null, errors: [] };
  const journal = createIntentJournal({
    runShell: async (cmd) => (String(cmd).startsWith('CAT ') ? files.get(String(cmd).slice(4)) ?? '' : ''),
    writeTextViaShell: async (file, text) => { files.set(String(file), String(text)); },
    scripts: { stripBom: (t) => String(t ?? ''), fileReadCmd: (f) => 'CAT ' + f },
    isWin: false,
    recordError: (m) => calls.errors.push(String(m)),
    workspaceMatchesTag: async () => false,
    resetToSafety: async (store, safetyId, root, roots) => { calls.resetArgs = { safetyId, root, roots }; return true; },
    agentBusy: (root, roots) => { calls.busyRoots = { root, roots }; return false; }
  });
  await journal.begin(STORE1, R1, { messageId: 'm1', safetyId: 'pre-rollback-1', safetyOk: true, roots: [R1, R2] });
  const onDisk = JSON.parse(files.get('/s1/recall-intent.json'));
  assert.deepStrictEqual(onDisk.roots, [R1, R2]);
  assert.deepStrictEqual((await journal.read(STORE1)).roots, [R1, R2]);
  await journal.advance(STORE1, 'rescue');
  assert.deepStrictEqual(JSON.parse(files.get('/s1/recall-intent.json')).roots, [R1, R2]);
  assert.strictEqual(await journal.recover(STORE1), true);
  assert.deepStrictEqual(calls.busyRoots, { root: R1, roots: [R1, R2] });
  assert.deepStrictEqual(calls.resetArgs, { safetyId: 'pre-rollback-1', root: R1, roots: [R1, R2] });
});

await check('intent-journal：begin 单根不写 roots 字段（旧形状逐字不变）', async () => {
  const files = new Map();
  const journal = createIntentJournal({
    runShell: async (cmd) => (String(cmd).startsWith('CAT ') ? files.get(String(cmd).slice(4)) ?? '' : ''),
    writeTextViaShell: async (file, text) => { files.set(String(file), String(text)); },
    scripts: { stripBom: (t) => String(t ?? ''), fileReadCmd: (f) => 'CAT ' + f },
    isWin: false,
    recordError: () => {},
    workspaceMatchesTag: async () => false,
    resetToSafety: async () => true,
    agentBusy: () => false
  });
  await journal.begin(STORE1, R1, { messageId: 'm1', safetyId: 'pre-rollback-1', safetyOk: true });
  const parsed = JSON.parse(files.get('/s1/recall-intent.json'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed, 'roots'), false);
  // 旧单根记录 recover 时只传 root（不带 roots 参数）
  let resetArgs = null;
  const j2 = createIntentJournal({
    runShell: async (cmd) => (String(cmd).startsWith('CAT ') ? files.get(String(cmd).slice(4)) ?? '' : ''),
    writeTextViaShell: async (file, text) => { files.set(String(file), String(text)); },
    scripts: { stripBom: (t) => String(t ?? ''), fileReadCmd: (f) => 'CAT ' + f },
    isWin: false, recordError: () => {}, workspaceMatchesTag: async () => false,
    resetToSafety: async (store, safetyId, root, roots) => { resetArgs = { root, roots }; return true; },
    agentBusy: (root, roots) => { resetArgs = { busyRoot: root, busyRoots: roots }; return false; }
  });
  assert.strictEqual(await j2.recover(STORE1), true);
  assert.strictEqual(resetArgs.root, R1);
  assert.strictEqual(resetArgs.roots, undefined);
});

// ---- maintenance ----
function setupMaint() {
  const state = {
    snapshots: new Map(),
    stores: new Map([[R1, STORE1], [R2, STORE2]]),
    gitExe: 'git-exe',
    gcLastAt: new Map(),
    gcCount: new Map()
  };
  const purges = [];
  const saved = [];
  const rt = {
    state,
    resolveStore: async (root) => state.stores.get(root) || null,
    runShell: async (cmd) => { purges.push(String(cmd)); return ''; },
    scripts: { purgeTagsScript: (store, git, tags) => 'PURGE ' + store.dir + ' ' + tags.join(','), gcScript: () => 'GC' },
    recordError: () => {}
  };
  const snaps = { saveIndex: async (root) => { saved.push(root); }, guardStoreFormat: async () => true };
  const ctx = { sessions: { get: () => null }, get: () => null };
  const maint = createMaintenance(ctx, rt, snaps, { maxSnapshotsPerWorkspace: 1, retentionDays: 1 });
  return { state, maint, purges, saved };
}

await check('enforceLimits：多目录快照在主/其余 store 都删 tag 并重写索引', async () => {
  const { state, maint, purges, saved } = setupMaint();
  state.snapshots.set('old', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  state.snapshots.set('new', { root: R1, time: 2, sessionId: SID, roots: [R1, R2] });
  const dropped = await maint.enforceLimits();
  assert.strictEqual(dropped, 1);
  assert.strictEqual(purges.length, 2);
  assert.ok(purges.some((p) => p.indexOf('/s1') >= 0 && p.indexOf('snap-old') >= 0));
  assert.ok(purges.some((p) => p.indexOf('/s2') >= 0 && p.indexOf('snap-old') >= 0));
  assert.strictEqual(state.snapshots.has('old'), false);
  assert.strictEqual(state.snapshots.has('new'), true);
  assert.deepStrictEqual(saved, [R1, R2]);
});

await check('enforceRetention：多目录过期快照同样清全部 store', async () => {
  const { state, maint, purges, saved } = setupMaint();
  state.snapshots.set('exp', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  const dropped = await maint.enforceRetention();
  assert.strictEqual(dropped, 1);
  assert.strictEqual(purges.length, 2);
  assert.deepStrictEqual(saved, [R1, R2]);
});

await check('enforceLimits：其余目录 store 格式拒写则整组跳过，主 store 也不删', async () => {
  const { state, maint, purges, saved } = setupMaint();
  state.snapshots.set('old', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  state.snapshots.set('new', { root: R1, time: 2, sessionId: SID });
  // 换成整组守卫返回 false 的情形
  const m = createMaintenance({ sessions: { get: () => null }, get: () => null }, {
    state,
    resolveStore: async (root) => state.stores.get(root) || null,
    runShell: async (cmd) => { purges.push(String(cmd)); return ''; },
    scripts: { purgeTagsScript: (s, g, tags) => 'PURGE ' + s.dir + ' ' + tags.join(','), gcScript: () => 'GC' },
    recordError: () => {}
  }, { saveIndex: async (r) => { saved.push(r); }, guardStoreFormat: async (st) => st.dir !== STORE2.dir }, { maxSnapshotsPerWorkspace: 1, retentionDays: 1 });
  const dropped = await m.enforceLimits();
  assert.strictEqual(purges.length, 0);
  assert.strictEqual(dropped, 0);
  assert.strictEqual(state.snapshots.has('old'), true);
});

console.log(fail ? `${fail} failed` : `ALL PASS (${pass})`);
process.exit(fail ? 1 : 0);
