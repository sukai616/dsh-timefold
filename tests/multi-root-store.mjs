// I54 多目录工作区覆盖：store 层纯逻辑与运行时目录解析测试。
// 用真实临时目录 + 假 workspaceRegistry，验证：
// 1. 目录过滤纯函数（withinDir / selectUsableEnvironmentDirs / environmentIdFromEvents）；
// 2. resolveRoots：取环境其余目录、过滤重叠/不存在、缺失环境时回落默认环境、无 registry 仅主目录；
// 3. rootsOfSession：同步取主目录 + 其余目录，从环境非主目录启动的会话反向覆盖。
// 移植并适配自 dsh-recall-plugin 944918c（2.7.0）的 tests/unit/multi-root.test.js。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime, withinDir, selectUsableEnvironmentDirs, environmentIdFromEvents } from '../lib/store.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + '\n  ' + (e && e.message)); fail++; }
}
async function checkAsync(name, fn) {
  try { await fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + '\n  ' + (e && e.message)); fail++; }
}

// ---- 1. 纯逻辑 ----
check('withinDir：包含关系与相似前缀区分', () => {
  assert.strictEqual(withinDir('/ws', '/ws'), true);
  assert.strictEqual(withinDir('/ws', '/ws/a/b'), true);
  assert.strictEqual(withinDir('/ws', '/ws2/a'), false);
  assert.strictEqual(withinDir('/ws', '/other'), false);
  assert.strictEqual(withinDir('/ws', '/'), false);
});

check('environmentIdFromEvents：取日志最后一条 environment/change', () => {
  assert.strictEqual(environmentIdFromEvents(null), null);
  assert.strictEqual(environmentIdFromEvents(undefined), null);
  assert.deepStrictEqual(
    environmentIdFromEvents([
      { type: 'user/message', seq: 0, time: 1 },
      { type: 'environment/change', seq: 1, time: 2, data: { id: 'e1' } },
      { type: 'environment/change', seq: 2, time: 3, data: { id: 'e2' } },
    ]),
    'e2',
  );
  // 缺 data / 空 id 的畸形事件被跳过，不中断向前找
  assert.strictEqual(environmentIdFromEvents([
    { type: 'environment/change', data: { id: 'e1' } },
    { type: 'environment/change', data: {} },
    { type: 'environment/change' },
  ]), 'e1');
});

check('selectUsableEnvironmentDirs：去重/绝对路径/物理目录/主目录排除/嵌套取外层/祖先排除', () => {
  const physical = {
    '/a': '/a', '/main/sub': '/main/sub', '/mainparent': '/mainparent',
    '/nested/deep': '/nested/deep', '/nested': '/nested', '/sym': '/real', '/real': '/real',
  };
  const inspect = (p) => physical[p] ?? null;
  const picked = selectUsableEnvironmentDirs([
    '/a', '/a', 'relative/path', '/main/sub', '/mainparent',
    '/nested/deep', '/nested', '/missing', '/sym',
  ], ['/main'], inspect);
  assert.deepStrictEqual(picked, ['/a', '/mainparent', '/nested']);
  // 主目录本身作为候选被排除
  assert.deepStrictEqual(selectUsableEnvironmentDirs(['/main'], ['/main'], inspect), []);
});

// ---- 2. 运行时（真实目录 + 假 registry）----
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'timefold-mr-')));
  const mk = (name) => { const p = path.join(base, name); fs.mkdirSync(p, { recursive: true }); return fs.realpathSync(p); };
  const main = mk('main');
  const other = mk('other');
  const outside = mk('outside');
  const nested = mk(path.join('other', 'nested'));
  const insideMain = mk(path.join('main', 'sub'));
  const missing = path.join(base, 'missing');
  const env = {
    id: 'env1',
    resources: [
      { kind: 'dir', path: main },
      { kind: 'dir', path: other },
      { kind: 'dir', path: nested },
      { kind: 'dir', path: insideMain },
      { kind: 'dir', path: outside },
      { kind: 'dir', path: missing },
      { kind: 'file', path: mk('not-a-dir') },
    ],
  };
  const envMap = new Map([['env1', env], ['env2', { id: 'env2', resources: [{ kind: 'dir', path: main }] }]]);
  const services = {};
  let liveSession = { id: 's1', header: { id: 's1', cwd: main }, snapshotEvents: () => [{ type: 'environment/change', seq: 0, time: 1, data: { id: 'env1' } }] };
  let defaultEnv = 'env1';
  const registry = {
    environments: { get: (id) => envMap.get(id) },
    resolveBySession: (id) => (id === 's1' ? { defaultEnvironmentId: defaultEnv } : undefined),
  };
  const ctx = {
    shell: {},
    sessions: { list: () => [liveSession], get: (id) => (id === 's1' ? liveSession : null) },
    get: (name) => {
      if (name === 'workspaceRegistry') return services.noRegistry ? null : registry;
      return null;
    },
  };
  const rt = createRuntime(ctx, { baseExcludes: [] });
  return {
    rt, ctx, main, other, outside, nested, insideMain, missing, envMap, base,
    setLive: (s) => { liveSession = s; },
    setNoRegistry: (v) => { services.noRegistry = v; },
    setDefaultEnv: (id) => { defaultEnv = id; },
  };
}

const cleanup = [];
await checkAsync('resolveRoots：环境其余目录按官方规则过滤（顺序保持、嵌套只留外层、排除主目录与不存在）', async () => {
  const t = setup(); cleanup.push(t.base);
  const roots = await t.rt.resolveRoots('s1');
  assert.strictEqual(roots[0], t.main);
  assert.deepStrictEqual(roots.slice(1), [t.other, t.outside]);
});

await checkAsync('resolveRoots：日志未记录环境时回落工作区默认环境', async () => {
  const t = setup(); cleanup.push(t.base);
  t.setLive({ id: 's1', header: { id: 's1', cwd: t.main }, snapshotEvents: () => [] });
  assert.deepStrictEqual(await t.rt.resolveRoots('s1'), [t.main, t.other, t.outside]);
  // 默认环境指向只含主目录的 env2 时仍只返回主目录
  t.setDefaultEnv('env2');
  assert.deepStrictEqual(await t.rt.resolveRoots('s1'), [t.main]);
});

await checkAsync('resolveRoots：无 workspaceRegistry 时仅主目录（旧版 dsh 行为不变）', async () => {
  const t = setup(); cleanup.push(t.base);
  t.setNoRegistry(true);
  assert.deepStrictEqual(await t.rt.resolveRoots('s1'), [t.main]);
});

await checkAsync('resolveRoots：环境切换事件优先于默认环境', async () => {
  const t = setup(); cleanup.push(t.base);
  t.setLive({
    id: 's1', header: { id: 's1', cwd: t.main },
    snapshotEvents: () => [
      { type: 'environment/change', seq: 0, data: { id: 'env2' } },
      { type: 'environment/change', seq: 1, data: { id: 'env1' } },
    ],
  });
  assert.deepStrictEqual(await t.rt.resolveRoots('s1'), [t.main, t.other, t.outside]);
});

await checkAsync('rootsOfSession：同步取主目录 + 其余目录；从环境非主目录启动的会话反向覆盖主目录', async () => {
  const t = setup(); cleanup.push(t.base);
  const s = { id: 's1', header: { id: 's1', cwd: t.main }, snapshotEvents: () => [] };
  assert.deepStrictEqual(t.rt.rootsOfSession(s), [t.main, t.other, t.outside]);
  const fromOther = { id: 's1', header: { id: 's1', cwd: t.other }, snapshotEvents: () => [] };
  const roots = t.rt.rootsOfSession(fromOther);
  assert.strictEqual(roots[0], t.other);
  assert.ok(roots.includes(t.main));
  assert.ok(roots.includes(t.outside));
  // 无会话对象或主目录无法解析时返回空数组，不抛错
  assert.deepStrictEqual(t.rt.rootsOfSession(null), []);
  assert.deepStrictEqual(t.rt.rootsOfSession({ id: 's1', header: {} }), []);
});

for (const p of cleanup) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} }

console.log(fail ? `${fail} failed` : `ALL PASS (${pass})`);
process.exit(fail ? 1 : 0);
