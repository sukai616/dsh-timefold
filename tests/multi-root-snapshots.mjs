// I54 多目录工作区覆盖：snapshots 层测试（多根捕获/索引往返/合并 diff/合并回退/救援目标）。
// 移植并适配自 dsh-recall-plugin 944918c（2.7.0）的 tests/unit/multi-root.test.js。
import assert from 'node:assert';
import { createSnapshots, rescueRollback, rootsOfSnapshot, combineTreeIds } from '../lib/snapshots.js';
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

function makeSnapRt(opts = {}) {
  const state = {
    snapshots: new Map(),
    snapFeedback: new Map(),
    indexLoaded: new Set(),
    indexHealthy: new Set(),
    indexTruncated: new Set(),
    stores: new Map(),
    cutSeqCache: new Map(),
    gcLastAt: new Map(),
    gcCount: new Map(),
    gitExe: opts.gitExe === undefined ? 'git-exe' : opts.gitExe
  };
  const writes = new Map();
  const calls = { snapshot: [], diff: [], rollback: [], ensureGit: [], loadIndex: 0 };
  const stores = new Map(opts.stores || [[R1, STORE1], [R2, STORE2]]);
  for (const [root, st] of stores) state.stores.set(root, st);
  const S = {
    stripBom: (t) => String(t == null ? '' : t).replace(/^\uFEFF/, ''),
    indexReadCmd: (dir) => 'READ ' + dir,
    fileReadCmd: (f) => 'FMT ' + f,
    snapshotScript: (root, store, gitExe, id) => 'SNAP ' + root + ' ' + id,
    diffScript: (root, store, gitExe, tag) => 'DIFF ' + root,
    rollbackScript: (root, store, gitExe, tag) => 'ROLLBACK ' + root,
    pruneScript: (store) => 'PRUNE ' + store.dir
  };
  const rt = {
    state,
    isWin: false,
    scripts: S,
    writes,
    calls,
    resolveRoot: async () => opts.primary || R1,
    resolveRoots: opts.resolveRoots === undefined ? async () => [R1, R2] : opts.resolveRoots,
    resolveStore: async (root) => stores.get(root) || null,
    tryUpgradeToHome: async (root) => stores.get(root) || null,
    ensureGit: async (root, store) => {
      calls.ensureGit.push(root);
      return { ok: true, store };
    },
    recordError: (m) => {
      calls.lastError = String(m);
      calls.errors = (calls.errors || []).concat([String(m)]);
    },
    writeTextViaShell: async (file, text) => {
      writes.set(String(file), String(text));
    },
    runShell: async (cmd) => {
      const c = String(cmd);
      if (c.indexOf('SNAP ') === 0) {
        const [, root, id] = c.split(' ');
        calls.snapshot.push({ root, id });
        if (opts.snapshotImpl) return await opts.snapshotImpl(root, id);
        return 'TREE tree-' + root + '\nSNAP_OK';
      }
      if (c.indexOf('DIFF ') === 0) {
        const root = c.slice(5);
        calls.diff.push({ root });
        if (opts.diffImpl) return await opts.diffImpl(root);
        return (root === R1 ? 'modified\ta.txt\nadded\tb.txt' : 'restored\tc.txt') + '\nTREE tree-' + root;
      }
      if (c.indexOf('ROLLBACK ') === 0) {
        const root = c.slice(9);
        calls.rollback.push({ root });
        if (opts.rollbackImpl) return await opts.rollbackImpl(root);
        return root === R1 ? 'ROLLBACK_OK 2 1\n' : 'ROLLBACK_OK 1 0\n';
      }
      if (c.indexOf('FMT ') === 0) return '';
      return '';
    },
    runShellMeta: async (cmd) => {
      const c = String(cmd);
      if (c.indexOf('READ ') === 0) {
        calls.loadIndex++;
        return { text: writes.get(c.slice(5) + '/index.json') || '', truncated: false };
      }
      return { text: '', truncated: false };
    }
  };
  return { state, rt, writes, calls };
}

function mkSnaps(rt) {
  return createSnapshots({ sessions: { get: () => null } }, rt, { baseExcludes: [], snapshotBudgetMs: 0, maxWorkspaceBytes: 10, scanBudgetMs: 1000 });
}

await check('captureSnapshot：两个目录各拍一份，索引在主/其余 store 都写 roots，重启按索引还原多根', async () => {
  const { state, rt, writes, calls } = makeSnapRt();
  const snaps = mkSnaps(rt);
  await snaps.captureSnapshot(SID, 'm1', 1234);
  assert.deepStrictEqual(calls.snapshot, [{ root: R1, id: 'm1' }, { root: R2, id: 'm1' }]);
  assert.deepStrictEqual(state.snapshots.get('m1'), { root: R1, time: 1234, sessionId: SID, roots: [R1, R2] });
  const idx1 = JSON.parse(writes.get(STORE1.dir + '/index.json'));
  const idx2 = JSON.parse(writes.get(STORE2.dir + '/index.json'));
  const e1 = idx1.find((e) => e.id === 'm1');
  const e2 = idx2.find((e) => e.id === 'm1');
  assert.deepStrictEqual(e1.root, R1); assert.deepStrictEqual(e1.roots, [R1, R2]);
  assert.deepStrictEqual(e2.root, R1); assert.deepStrictEqual(e2.roots, [R1, R2]);
  assert.deepStrictEqual(calls.ensureGit, [R1, R2]);
  // 单根条目不写 roots 字段
  const mono = JSON.parse(JSON.stringify(idx1))[0];
  assert.ok(Array.isArray(mono.roots));

  // 重启：只从主 store 载入就能还原多根；再从其余目录 store 载入同一条不降级
  const fresh = makeSnapRt();
  fresh.state.stores = new Map([[R1, STORE1]]);
  fresh.rt.runShellMeta = async (cmd) => ({ text: String(cmd).indexOf('READ ') === 0 ? writes.get(STORE1.dir + '/index.json') || '' : '', truncated: false });
  const snaps2 = mkSnaps(fresh.rt);
  await snaps2.loadIndex(R1, SID);
  assert.strictEqual(fresh.state.snapshots.get('m1').root, R1);
  assert.deepStrictEqual(fresh.state.snapshots.get('m1').roots, [R1, R2]);
  fresh.state.stores.set(R2, STORE2);
  fresh.rt.runShellMeta = async (cmd) => ({ text: String(cmd).indexOf('READ ') === 0 ? writes.get(STORE2.dir + '/index.json') || '' : '', truncated: false });
  await snaps2.loadIndex(R2, SID);
  assert.deepStrictEqual(fresh.state.snapshots.get('m1').roots, [R1, R2]);
  assert.strictEqual(fresh.state.snapshots.get('m1').root, R1);
});

await check('captureSnapshot：其余目录快照失败/超限只跳过该目录并记 skipped，不推翻主目录快照', async () => {
  const { state, rt } = makeSnapRt({ snapshotImpl: async (root) => (root === R2 ? 'SNAP_LIMIT bytes 999 10' : 'TREE t1\nSNAP_OK') });
  const snaps = mkSnaps(rt);
  await snaps.captureSnapshot(SID, 'm1', 111);
  assert.deepStrictEqual(state.snapshots.get('m1'), { root: R1, time: 111, sessionId: SID });
  assert.deepStrictEqual(state.snapFeedback.get('m1'), { skipped: [R2] });
});

await check('captureSnapshot：其余目录 resolveRoots 返回空/缺席时只拍主目录、不写 roots', async () => {
  const { state, rt } = makeSnapRt({ resolveRoots: undefined });
  delete rt.resolveRoots;
  const snaps = mkSnaps(rt);
  await snaps.captureSnapshot(SID, 'm9', 5);
  assert.deepStrictEqual(state.snapshots.get('m9'), { root: R1, time: 5, sessionId: SID });
});

await check('diffFor：合并各目录清单/总数/计数/树指纹，其余目录路径带绝对前缀', async () => {
  const { state, rt } = makeSnapRt();
  state.snapshots.set('m1', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  const snaps = mkSnaps(rt);
  const d = await snaps.diffFor('m1');
  assert.strictEqual(d.total, 3);
  assert.deepStrictEqual(d.changes, [
    { kind: 'modified', rel: 'a.txt' },
    { kind: 'added', rel: 'b.txt' },
    { kind: 'restored', rel: R2 + '/c.txt' }
  ]);
  assert.deepStrictEqual(d.counts, { modified: 1, restored: 1, added: 1 });
  assert.strictEqual(d.treeId, combineTreeIds(['tree-' + R1, 'tree-' + R2]));
  assert.strictEqual(d.truncated, false);
});

await check('diffFor：其余目录 store 惰性解析；不可用时报错而非静默漏目录', async () => {
  const { state, rt } = makeSnapRt();
  state.snapshots.set('m1', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  state.stores.delete(R2);
  rt.resolveStore = async () => null;
  const snaps = mkSnaps(rt);
  await assert.rejects(() => snaps.diffFor('m1'), /快照存储不可用/);
});

await check('diffFor：单根条目行为不变（无 roots 字段时只跑主目录）', async () => {
  const { state, rt, calls } = makeSnapRt();
  state.snapshots.set('m2', { root: R1, time: 1, sessionId: SID });
  const snaps = mkSnaps(rt);
  const d = await snaps.diffFor('m2');
  assert.strictEqual(d.total, 2);
  assert.deepStrictEqual(calls.diff, [{ root: R1 }]);
});

await check('rollbackFor：逐目录回退并累加计数；其余目录失败返回 partial', async () => {
  const { state, rt, calls } = makeSnapRt();
  state.snapshots.set('m1', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  const snaps = mkSnaps(rt);
  assert.deepStrictEqual(await snaps.rollbackFor('m1'), { ok: true, count: 4 });
  assert.deepStrictEqual(calls.rollback, [{ root: R1 }, { root: R2 }]);

  const bad = makeSnapRt({ rollbackImpl: async (root) => (root === R2 ? 'garbage' : 'ROLLBACK_OK 1 0') });
  bad.state.snapshots.set('m1', { root: R1, time: 1, sessionId: SID, roots: [R1, R2] });
  const res = await mkSnaps(bad.rt).rollbackFor('m1');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.partial, true);
  assert.ok(res.error.indexOf(R2) >= 0, res.error);
});

await check('rootsOfSnapshot：旧条目无 roots 等价单根；combineTreeIds：任一根缺指纹返回 null', () => {
  assert.deepStrictEqual(rootsOfSnapshot({ root: R1 }), [R1]);
  assert.deepStrictEqual(rootsOfSnapshot({ root: R1, roots: [R1, R2, R1] }), [R1, R2]);
  assert.deepStrictEqual(rootsOfSnapshot(null), []);
  assert.strictEqual(combineTreeIds(['t1']), 't1');
  assert.strictEqual(combineTreeIds(['t1', null]), null);
  assert.strictEqual(combineTreeIds([]), null);
  assert.strictEqual(combineTreeIds(['t1', 't2']), combineTreeIds(['t1', 't2']));
  assert.notStrictEqual(combineTreeIds(['t1', 't2']), combineTreeIds(['t2', 't1']));
});

await check('rescueRollback：多目录救援逐目标 reset；失败时手动命令只列未恢复目录', async () => {
  const seen = [];
  let failR2 = true;
  const recordError = () => {};
  const res = await rescueRollback({
    runShell: async (cmd) => {
      seen.push(cmd);
      if (cmd.indexOf(R2) >= 0 && failR2) throw new Error('rescue boom');
      return 'RESCUE_OK';
    },
    scripts: { rescueScript: (root, store, gitExe, tag) => 'RESCUE ' + root + ' ' + tag },
    gitExe: 'git-exe',
    recordError
  }, {
    root: R1, store: STORE1, safetyId: 'pre-rollback-1', safetyOk: true, rollbackError: 'boom',
    targets: [{ root: R1, store: STORE1 }, { root: R2, store: STORE2 }]
  });
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(res.code, E.RECALL_ROLLBACK_FAILED);
  assert.ok(res.message.indexOf('--work-tree="' + R2 + '"') >= 0);
  assert.ok(res.message.indexOf('--work-tree="' + R1 + '"') < 0);
  failR2 = false;
  const ok = await rescueRollback({
    runShell: async () => 'RESCUE_OK',
    scripts: { rescueScript: () => 'RESCUE' },
    gitExe: 'git-exe',
    recordError
  }, {
    root: R1, store: STORE1, safetyId: 'pre-rollback-1', safetyOk: true, rollbackError: 'boom',
    targets: [{ root: R1, store: STORE1 }, { root: R2, store: STORE2 }]
  });
  assert.ok(ok.message.indexOf('已自动恢复') >= 0, ok.message);
});

await check('rescueRollback：单根（无 targets）与旧行为一致', async () => {
  const seen = [];
  const res = await rescueRollback({
    runShell: async (cmd) => {
      seen.push(cmd);
      return 'RESCUE_OK';
    },
    scripts: { rescueScript: (root) => 'RESCUE ' + root },
    gitExe: 'git-exe',
    recordError: () => {}
  }, { root: R1, store: STORE1, safetyId: 'pre-rollback-2', safetyOk: true, rollbackError: 'x' });
  assert.strictEqual(seen.length, 1);
  assert.ok(res.message.indexOf('已自动恢复') >= 0);
});

console.log(fail ? `${fail} failed` : `ALL PASS (${pass})`);
process.exit(fail ? 1 : 0);
