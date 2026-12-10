// ensureGit 并发去重自检（移植自 dsh-recall-plugin d00321e / issue #37 的 5 例单测）
// 差异：timefold 命中 gitReady 前会校验 $g/HEAD 落盘，所以 store 用临时目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createRuntime, SHELL_PROBE_SENTINEL } from '../lib/store.js';

console.error = () => {};
const OK = (text = '') => ({ exitCode: 0, stdout: { text, truncated: false }, stderr: { text: '' } });
const FAIL = (text) => ({ exitCode: 1, stdout: { text: '' }, stderr: { text } });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const probe = (spec) => (spec.command.includes(SHELL_PROBE_SENTINEL) ? OK(SHELL_PROBE_SENTINEL + '\n') : null);

function mkStore(home = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-inflight-'));
  const git = path.join(dir, 'git', '.git');
  return { dir, repo: path.join(dir, 'git'), git, home, excludeFile: path.join(dir, 'exclude.txt'), maxFileBytes: 8388608, maxWorkspaceBytes: 268435456, scanBudgetMs: 10000 };
}
function makeRuntime({ gate, onInit } = {}) {
  const calls = { ensureGit: 0 };
  const shell = { resolve: (s) => s, execute: async (spec) => ({ result: async () => {
    const p = probe(spec); if (p) return p;
    if (spec.command.includes('GIT_OK')) {
      calls.ensureGit += 1;
      if (gate) await gate.promise;
      if (onInit) return onInit(calls.ensureGit);
      return OK('GIT_OK');
    }
    return OK('/usr/bin/git');
  } }) };
  const rt = createRuntime({ shell, sessions: { list: () => [], get: () => null }, get: () => null }, { baseExcludes: [] });
  return { rt, calls };
}

const cases = {
  '同一 store 并发两次只跑一次 init，结果相同': async () => {
    const gate = deferred(); const { rt, calls } = makeRuntime({ gate }); const S = mkStore();
    const a = rt.ensureGit('/w', S), b = rt.ensureGit('/w', S);
    await settle(); assert.equal(calls.ensureGit, 1);
    gate.resolve(); const [ra, rb] = await Promise.all([a, b]);
    assert.ok(ra.ok && rb.ok); assert.strictEqual(ra.store, rb.store); assert.equal(calls.ensureGit, 1);
  },
  '三次并发也只跑一次': async () => {
    const gate = deferred(); const { rt, calls } = makeRuntime({ gate }); const S = mkStore();
    const all = [1, 2, 3].map(() => rt.ensureGit('/w', S));
    await settle(); assert.equal(calls.ensureGit, 1);
    gate.resolve(); assert.ok((await Promise.all(all)).every((r) => r.ok)); assert.equal(calls.ensureGit, 1);
  },
  '成功后 gitReady 命中（HEAD 在盘）零 shell': async () => {
    const S = mkStore();
    const { rt, calls } = makeRuntime({ onInit: () => { fs.mkdirSync(S.git, { recursive: true }); fs.writeFileSync(path.join(S.git, 'HEAD'), 'ref: refs/heads/main\n'); return OK('GIT_OK'); } });
    assert.ok((await rt.ensureGit('/w', S)).ok); assert.ok((await rt.ensureGit('/w', S)).ok);
    assert.equal(calls.ensureGit, 1);
  },
  '失败不缓存，下一次真的重试': async () => {
    const S = mkStore(false);
    const { rt, calls } = makeRuntime({ onInit: (n) => (n === 1 ? FAIL("fatal: cannot copy 'x' to 'y': File exists") : OK('GIT_OK')) });
    const f = await rt.ensureGit('/w', S); assert.equal(f.ok, false); assert.match(String(f.error), /cannot copy/);
    assert.ok((await rt.ensureGit('/w', S)).ok); assert.equal(calls.ensureGit, 2);
  },
  '不同 store 不互相去重': async () => {
    const gate = deferred(); const { rt, calls } = makeRuntime({ gate });
    const a = rt.ensureGit('/a', mkStore()), b = rt.ensureGit('/b', mkStore());
    await settle(); assert.equal(calls.ensureGit, 2);
    gate.resolve(); const [ra, rb] = await Promise.all([a, b]); assert.ok(ra.ok && rb.ok);
  },
};
let fail = 0;
for (const [name, fn] of Object.entries(cases)) {
  try { await fn(); console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '\n ', e && e.message); }
}
console.log(fail ? `${fail} failed` : 'ALL PASS'); process.exit(fail ? 1 : 0);
