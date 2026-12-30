// dsh-timefold — 跨会话忙态检查（多目录工作区覆盖）
//
// 预览/回退与意图恢复前确认目标目录没有运行中的 agent。旧实现只比对方
// 会话的主目录；0.4.0 多目录工作区下 agent 还能写工作区环境的其余目录，
// 因此对每个运行中 agent 取全部覆盖目录（主目录 + 环境其余目录）与目标
// 目录集合求交。ctx.agents 守卫式访问，服务缺席按不忙（fail-open）。
//
// 移植自 dsh-recall-plugin 944918c（2.7.0）src/host/agent-busy.ts。

// 路径比较归一化：Windows 大小写不敏感 + 去尾分隔符
function normalizeWorkdir(path, win = process.platform === "win32") {
  if (!path) return "";
  const p = String(path);
  return (win ? p.toLowerCase() : p).replace(/[\\/]+$/, "");
}

function createAgentBusy(ctx, rt) {
  return function agentBusy(sessionId, root, roots) {
    let reg = null;
    try {
      reg = ctx.agents;
    } catch (error) {
      return false;
    }
    // 服务缺席按不忙（fail-open）
    if (!reg) return false;
    const targets = /* @__PURE__ */ new Set();
    if (root) targets.add(normalizeWorkdir(root));
    if (Array.isArray(roots)) {
      for (const r of roots) if (r) targets.add(normalizeWorkdir(r));
    }
    try {
      if (typeof reg.list === "function") {
        for (const agent of reg.list()) {
          if (!agent || agent.status !== "running") continue;
          // 发起会话自身的 agent（覆盖最常见场景：本会话 agent 在跑）
          if (sessionId && String(agent.id) === String(sessionId)) return true;
          if (!targets.size) continue;
          // 跨会话同工作区：取对方会话的全部覆盖目录（主目录 + 多目录环境
          // 其余目录），与目标目录集合求交；workingDirectory 现值优先，
          // 服务缺席回落 header.cwd
          const sess = agent.session;
          if (!sess) continue;
          let dirs = [];
          if (typeof rt.rootsOfSession === "function") {
            try {
              dirs = rt.rootsOfSession(sess);
            } catch (error) {
              dirs = [];
            }
          }
          if (!Array.isArray(dirs) || !dirs.length) {
            let cwd = null;
            try {
              cwd = rt.currentDirOf ? rt.currentDirOf(sess) : null;
            } catch (error) {
              cwd = null;
            }
            if (!cwd) cwd = sess.header && sess.header.cwd || null;
            if (cwd) dirs = [cwd];
          }
          for (const dir of dirs) {
            if (dir && targets.has(normalizeWorkdir(dir))) return true;
          }
        }
        return false;
      }
      if (sessionId && typeof reg.get === "function") {
        const agent = reg.get(sessionId);
        return Boolean(agent && agent.status === "running");
      }
    } catch (error) {
      // fail-open
    }
    return false;
  };
}

export {
  normalizeWorkdir,
  createAgentBusy
};
