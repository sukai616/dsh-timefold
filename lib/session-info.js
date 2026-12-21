// 读一个 live 会话的内存事件。
// DSH 0.3.0-rc.4 起 Session 接口彻底没有 events 字段，只保留 snapshotEvents()
// （同步）与 readEvents()（异步）；0.2.x 只有 events。两条都探，拿不到返回 null，
// 调用侧据此落磁盘降级链。
// 移植自 dsh-recall-plugin c896a76（2.6.9）/ ed63999（2.6.10）。
function liveEventsOf(live) {
  if (!live) return null;
  if (typeof live.snapshotEvents === "function") {
    try {
      const events = live.snapshotEvents();
      if (Array.isArray(events)) return events;
    } catch (error) {
    }
  }
  return Array.isArray(live.events) ? live.events : null;
}
// 同步拿不到时再试异步 readEvents()：0.3.0 起事件可能还在磁盘队列里，
// snapshotEvents() 只覆盖已提交部分。
async function readLiveEventsOf(live) {
  const sync = liveEventsOf(live);
  if (sync) return sync;
  if (live && typeof live.readEvents === "function") {
    try {
      const events = await live.readEvents();
      if (Array.isArray(events)) return events;
    } catch (error) {
    }
  }
  return null;
}
// 只跳过 subagent；side 与 rewind 出来的会话照常快照（它们同样可能被回退）。
function shouldSnapshotSessionOrigin(origin) {
  return origin !== "subagent";
}
function titleFromEvents(events) {
  if (!Array.isArray(events)) return null;
  const list = events;
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e && e.type === "session/title" && e.data && typeof e.data.title === "string" && e.data.title) return e.data.title;
  }
  return null;
}
function messageTextFromEvents(events, messageId) {
  if (!Array.isArray(events) || !messageId) return null;
  const list = events;
  for (const e of list) {
    if (e && e.type === "user/message" && e.data && String(e.data.id) === String(messageId)) {
      const blocks = Array.isArray(e.data.content) ? e.data.content : [];
      const text = blocks.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
      return text || null;
    }
  }
  return null;
}
function createSessionInfo(ctx) {
  const sessionTitles = /* @__PURE__ */ new Map();
  const messageTexts = /* @__PURE__ */ new Map();
  function liveMessageTextFast(sessionId, messageId) {
    if (!sessionId || !messageId) return null;
    const key = String(sessionId) + "\0" + String(messageId);
    if (messageTexts.has(key)) return messageTexts.get(key);
    let text = null;
    try {
      // 0.3.0-rc.4 无 events 字段：统一经 liveEventsOf，读不到再落磁盘降级
      const events = liveEventsOf(ctx.sessions.get(sessionId));
      if (events) text = messageTextFromEvents(events, messageId);
    } catch (error) {
      text = null;
    }
    if (text !== null) messageTexts.set(key, text);
    return text;
  }
  function liveTitleFast(sessionId) {
    if (!sessionId) return null;
    if (sessionTitles.has(sessionId)) return sessionTitles.get(sessionId);
    let t = null;
    try {
      const events = liveEventsOf(ctx.sessions.get(sessionId));
      if (events) t = titleFromEvents(events);
    } catch (error) {
      t = null;
    }
    if (t !== null) sessionTitles.set(sessionId, t);
    return t;
  }
  return { sessionTitles, messageTexts, liveTitleFast, liveMessageTextFast };
}
export {
  createSessionInfo,
  liveEventsOf,
  messageTextFromEvents,
  readLiveEventsOf,
  shouldSnapshotSessionOrigin,
  titleFromEvents
};
