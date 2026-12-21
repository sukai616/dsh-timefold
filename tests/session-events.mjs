// 会话事件读取自检（复现 DSH 0.3.0-rc.4 把 Session.events 移除后
// timefold 标题 / 消息文本 / 回退切点取不到的问题）。
//
// 覆盖：
//   1. 0.3.0 形态：会话只有 snapshotEvents()，没有 events 字段
//   2. 只有 readEvents()（异步）时，readLiveEventsOf 兜底能取到
//   3. 旧版 0.2.x 形态：只有 events 字段
//   4. 三者都在时优先 snapshotEvents()
//   5. 全都没有时返回 null（调用侧据此落磁盘降级链）
//   6. shouldSnapshotSessionOrigin：仅 subagent 不快照
//   7. 属性测试：随机会话形态 × 随机事件序列，liveEventsOf 结果恒等于
//      「按 snapshotEvents → events 优先级选出的那个来源」
import assert from 'node:assert';
import {
  liveEventsOf,
  readLiveEventsOf,
  shouldSnapshotSessionOrigin,
  titleFromEvents,
  messageTextFromEvents,
  createSessionInfo,
} from '../lib/session-info.js';

const TITLE_EVENT = { type: 'session/title', data: { title: '示例标题' } };
const USER_EVENT = {
  type: 'user/message',
  data: { id: 'm1', content: [{ type: 'text', text: '你好' }, { type: 'text', text: '世界' }] },
};
const EVENTS = [TITLE_EVENT, USER_EVENT];

// 三种会话形态（0.2.x / 0.3.0 / 两者都在）
const sessionOnlySnapshot = () => ({ snapshotEvents: () => EVENTS });
const sessionOnlyEvents = () => ({ events: EVENTS });
const sessionBoth = () => ({ snapshotEvents: () => EVENTS, events: [{ type: 'stale' }] });
const sessionOnlyReadEvents = () => ({ readEvents: async () => EVENTS });
const sessionEmpty = () => ({});

const cases = {
  '0.3.0 形态（只有 snapshotEvents）能取到事件': () => {
    assert.deepStrictEqual(liveEventsOf(sessionOnlySnapshot()), EVENTS);
  },
  '只有 readEvents 时异步兜底能取到': async () => {
    assert.strictEqual(liveEventsOf(sessionOnlyReadEvents()), null);
    assert.deepStrictEqual(await readLiveEventsOf(sessionOnlyReadEvents()), EVENTS);
  },
  '旧版 0.2.x（只有 events）仍然可用': () => {
    assert.deepStrictEqual(liveEventsOf(sessionOnlyEvents()), EVENTS);
  },
  '两者都在时优先 snapshotEvents（不读到过期 events）': () => {
    assert.deepStrictEqual(liveEventsOf(sessionBoth()), EVENTS);
  },
  'snapshotEvents 抛错时不外溢，回落 events': () => {
    const broken = { snapshotEvents: () => { throw new Error('boom'); }, events: EVENTS };
    assert.deepStrictEqual(liveEventsOf(broken), EVENTS);
  },
  '全都没有时返回 null': async () => {
    assert.strictEqual(liveEventsOf(sessionEmpty()), null);
    assert.strictEqual(liveEventsOf(null), null);
    assert.strictEqual(await readLiveEventsOf(sessionEmpty()), null);
  },
  '标题与消息文本在 0.3.0 形态下可取（原 bug 复现点）': () => {
    const live = sessionOnlySnapshot();
    assert.strictEqual(titleFromEvents(liveEventsOf(live)), '示例标题');
    assert.strictEqual(messageTextFromEvents(liveEventsOf(live), 'm1'), '你好世界');
  },
  'createSessionInfo 的快路径在 0.3.0 形态下不再返回 null': () => {
    const ctx = { sessions: { get: () => sessionOnlySnapshot() } };
    const info = createSessionInfo(ctx);
    assert.strictEqual(info.liveTitleFast('s1'), '示例标题');
    assert.strictEqual(info.liveMessageTextFast('s1', 'm1'), '你好世界');
  },
  'shouldSnapshotSessionOrigin 只排除 subagent': () => {
    assert.strictEqual(shouldSnapshotSessionOrigin('subagent'), false);
    assert.strictEqual(shouldSnapshotSessionOrigin('user'), true);
    assert.strictEqual(shouldSnapshotSessionOrigin('side'), true);
    assert.strictEqual(shouldSnapshotSessionOrigin('rewind'), true);
    assert.strictEqual(shouldSnapshotSessionOrigin(undefined), true);
  },
};

// 属性测试：用固定种子的线性同余发生器，保证可复现
function makeRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function propertyLiveness() {
  const rand = makeRandom(20261221);
  for (let i = 0; i < 500; i++) {
    const hasSnapshot = rand() < 0.5;
    const hasEvents = rand() < 0.5;
    const n = Math.floor(rand() * 4);
    const snapEvents = Array.from({ length: n }, (_, k) => ({ type: 'e', seq: k }));
    const legacyEvents = Array.from({ length: n }, (_, k) => ({ type: 'legacy', seq: k }));
    const live = {};
    if (hasSnapshot) live.snapshotEvents = () => snapEvents;
    if (hasEvents) live.events = legacyEvents;

    const got = liveEventsOf(live);
    // 期望：snapshot 优先，其次 events，都没有则 null
    const expected = hasSnapshot ? snapEvents : hasEvents ? legacyEvents : null;
    assert.deepStrictEqual(got, expected, `case ${i} hasSnapshot=${hasSnapshot} hasEvents=${hasEvents}`);
  }
}

let fail = 0;
for (const [name, fn] of Object.entries(cases)) {
  try {
    await fn();
    console.log('PASS', name);
  } catch (e) {
    fail++;
    console.log('FAIL', name, '\n ', e && e.message);
  }
}
try {
  propertyLiveness();
  console.log('PASS 属性测试：500 例随机形态优先级恒定');
} catch (e) {
  fail++;
  console.log('FAIL 属性测试', '\n ', e && e.message);
}
console.log(fail ? `${fail} failed` : 'ALL PASS');
process.exit(fail ? 1 : 0);
