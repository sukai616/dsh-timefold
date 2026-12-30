// 复现 DSH 0.4.0-alpha.2 起 timer 服务键迁到 std:timer 后，timefold 客户端入口
// 仍声明 inject: [..., "timer"] 导致整个 client fiber 永不激活（撤回按钮/编辑卡/
// 页码/设置卡片全部不渲染且无报错）的问题。
//
// 模拟宿主：按 0.4.0-rc.2 的实际行为，只提供 slots/sessions/workspaces/uiWorkspace，
// 不提供旧键 timer；只要插件 inject 里还留着 timer，apply 就不该被调用。
// 移植自 dsh-recall-plugin 944918c（2.7.0）的同类修复。
import assert from 'node:assert';
import fs from 'node:fs';

const src = fs.readFileSync('lib/client.js', 'utf8');

// 载入 client.js 到假的 window.__ModuleLoader__，拿到模块对象。
let factory = null;
const window = {
  __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } },
  addEventListener() {}, removeEventListener() {},
  location: { href: 'http://localhost/' },
  setTimeout, clearTimeout, setInterval, clearInterval,
};
globalThis.window = window;
globalThis.document = {
  addEventListener() {}, removeEventListener() {},
  querySelector: () => null, querySelectorAll: () => [],
  body: { append() {}, appendChild() {}, removeAttribute() {}, setAttribute() {},
          classList: { add() {}, remove() {} } },
  head: { appendChild() {} },
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {}, children: [] }),
  documentElement: { style: { setProperty() {}, removeProperty() {} } },
  fonts: { ready: Promise.resolve() },
};
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });

try {
  new Function('window', 'document', 'fetch', src)(window, document, globalThis.fetch);
} catch (e) {
  console.log('load-threw:', e.message);
}
assert.ok(factory, '模块工厂未注册 —— client.js 结构已变，自检需更新');

const React = {
  createElement: () => null,
  Fragment: 'Fragment',
  useState: () => [undefined, () => {}],
  useRef: () => ({ current: null }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useSyncExternalStore: () => null,
  createContext: () => ({ Provider: 'p', Consumer: 'c' }),
};
const mod = factory((name) => (name === 'react' ? React : new Proxy({}, { get: () => () => null })));

let fail = 0;
const check = (name, fn) => {
  try { fn(); console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, '\n ', e && e.message); }
};

check('入口 inject 不含旧 timer 服务键（0.4.0-alpha.2 起该键不存在，声明会让 fiber 永远 pending）', () => {
  assert.ok(Array.isArray(mod.inject), 'inject 应为数组');
  assert.ok(!mod.inject.includes('timer'), `inject 里仍有 "timer": ${JSON.stringify(mod.inject)}`);
});
check('入口 inject 也不含 std:timer（旧版 DSH 没有该键，声明会同样 pending）', () => {
  assert.ok(!mod.inject.includes('std:timer'), 'inject 里不应声明 std:timer');
});
check('inject 保留 slots/sessions/workspaces/uiWorkspace 四个必需服务', () => {
  for (const k of ['slots', 'sessions', 'workspaces', 'uiWorkspace']) {
    assert.ok(mod.inject.includes(k), `缺少 inject 键 ${k}`);
  }
});
check('客户端代码不再读取 ctx.timer', () => {
  assert.ok(!/ctx\.timer\b/.test(src), '仍有 ctx.timer 读取');
});
check('复制提示复位改用原生 setTimeout，不依赖 timer 服务', () => {
  const m = src.match(/setTimeout\(\(\) => setCopied\(false\), 1200\)/);
  assert.ok(m, '未找到复制提示的原生 setTimeout 复位');
});

// 模拟宿主 0.4.0-rc.2 的注入校验：inject 只认这些键。
// 声明里出现未知键 => 整个插件不激活（与 cordis 行为一致）。
const HOST_SERVICES = new Set(['slots', 'sessions', 'workspaces', 'uiWorkspace']);
check('按宿主 0.4.0-rc.2 服务表校验：inject 全部可满足，插件会被激活', () => {
  for (const k of mod.inject) {
    assert.ok(HOST_SERVICES.has(k), `inject 含宿主不提供的服务 ${k}，fiber 会永远 pending`);
  }
});

console.log(fail ? `${fail} failed` : 'ALL PASS');
process.exit(fail ? 1 : 0);
