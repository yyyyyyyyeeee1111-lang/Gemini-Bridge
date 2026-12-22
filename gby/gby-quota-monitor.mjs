// GBY 额度监控：定时读取 tiny / tina 的 Gemini 用量页（CDP 后台标签页，不抢焦点），
// tiny 额度用完时自动拉起 Tina 的浏览器窗口（install\launch-gby-tina.cmd）。
// 用法: node gby-quota-monitor.mjs [--once]
// 日志: state\quota-monitor.log  状态: state\quota-monitor.json  单实例: state\quota-monitor.pid
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const STATE_DIR = "D:\\Projects\\GBY\\state";
const LOG_FILE = path.join(STATE_DIR, "quota-monitor.log");
const STATE_FILE = path.join(STATE_DIR, "quota-monitor.json");
const PID_FILE = path.join(STATE_DIR, "quota-monitor.pid");
const TINA_LAUNCHER = "D:\\Projects\\GBY\\install\\launch-gby-tina.cmd";
const TINY_PORT = 9222;
const TINA_PORT = 9225;
const INTERVAL_MS = 5 * 60 * 1000;
const USED_EXHAUSTED = 95;      // 当前用量达到该百分比视为用完
const WEEKLY_EXHAUSTED = 100;   // 每周限额达到该百分比视为用完
const RESET_GRACE_MIN = 15;     // 距重置 ≤ 15 分钟时先不切换，等它自己恢复
const SWITCH_COOLDOWN_MS = 30 * 60 * 1000;
const DASHBOARD_FILE = path.join(STATE_DIR, "gby-dashboard.html");
const HISTORY_FILE = path.join(STATE_DIR, "quota-history.jsonl");
const CONTROL_DB = path.join(STATE_DIR, "control.sqlite3");
const HEALTH_LOCAL = "http://127.0.0.1:47645/healthz";
const HEALTH_TUNNEL = "https://bridge.cchahayy.top/healthz";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleString("zh-CN", { hour12: false });

function log(msg) {
  const line = `[${stamp()}] ${msg}`;
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch {}
  try { console.log(line); } catch {}
}

async function httpJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(5000) });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return t; }
}

async function portUp(port) {
  try { await httpJson(`http://127.0.0.1:${port}/json/version`); return true; } catch { return false; }
}

function wsCall(wsUrl, method, params = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { reject(e); return; }
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("ws timeout")); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
    ws.onmessage = (m) => {
      let d;
      try { d = JSON.parse(m.data); } catch { return; }
      if (d.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (d.error) reject(new Error(d.error.message || "cdp error"));
      else resolve(d.result);
    };
  });
}

// 在指定 Chrome（CDP 端口）里开一个后台标签页读 Gemini 用量页文本，读完关闭；不碰用户已有标签页
async function readUsage(port) {
  const ver = await httpJson(`http://127.0.0.1:${port}/json/version`);
  const bws = ver.webSocketDebuggerUrl;
  const created = await wsCall(bws, "Target.createTarget", { url: "https://gemini.google.com/usage", background: true });
  const targetId = created.targetId;
  try {
    let t = null;
    for (let i = 0; i < 12 && !t; i++) {
      await sleep(500);
      const list = await httpJson(`http://127.0.0.1:${port}/json/list`);
      t = (list || []).find((x) => x.id === targetId);
    }
    if (!t) throw new Error("usage tab not found");
    let text = "";
    for (let i = 0; i < 16; i++) {
      await sleep(1000);
      const r = await wsCall(t.webSocketDebuggerUrl, "Runtime.evaluate", {
        expression: "document.body ? document.body.innerText : ''",
        returnByValue: true,
      });
      text = r?.result?.value || "";
      if (/已使用\s*\d+\s*%|已达到.*上限|已达.*上限|limit reached/i.test(text)) break;
    }
    if (!/已使用\s*\d+\s*%|已达到.*上限|已达.*上限|用量已达上限|已达到用量限额|达到用量上限|limit reached|reached your limit/i.test(text)) {
      throw new Error("用量页未解析到用量（可能未登录或页面未加载）");
    }
    return text;
  } finally {
    try { await wsCall(bws, "Target.closeTarget", { targetId }); } catch {}
  }
}

function parseUsage(text) {
  const pct = [...String(text || "").matchAll(/已使用\s*(\d+)\s*%/g)].map((m) => Number(m[1]));
  const current = pct.length > 0 ? pct[0] : null;
  const weekly = pct.length > 1 ? pct[1] : null;
  let resetMin = null;
  let resetAt = null;
  // Gemini 用量页的「重置时间：15:42」是钟点（HH:MM），换算成下一次该时刻的绝对时间戳
  const rm = String(text || "").match(/重置时间[：:]\s*(\d{1,2})\s*:\s*(\d{2})/);
  if (rm) {
    const now = new Date();
    const d = new Date(now.getTime());
    d.setHours(Number(rm[1]), Number(rm[2]), 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    resetAt = d.getTime();
    resetMin = Math.round((resetAt - now.getTime()) / 60000);
  }
  // 周限额重置时间形如「12月23日11:42」
  let weeklyResetAt = null;
  const wm = String(text || "").match(/重置时间[：:]\s*(\d{1,2})月(\d{1,2})日\s*(\d{1,2})\s*:\s*(\d{2})/);
  if (wm) {
    const now = new Date();
    const d = new Date(now.getFullYear(), Number(wm[1]) - 1, Number(wm[2]), Number(wm[3]), Number(wm[4]), 0, 0);
    if (d.getTime() <= now.getTime()) d.setFullYear(d.getFullYear() + 1);
    weeklyResetAt = d.getTime();
  }
  const weeklyResetMin = weeklyResetAt != null ? Math.round((weeklyResetAt - Date.now()) / 60000) : null;
  const limitHit = /已达到.*上限|已达.*上限|用量已达上限|已达到用量限额|达到用量上限|limit reached|reached your limit/i.test(String(text || ""));
  const exhausted = limitHit || (current != null && current >= USED_EXHAUSTED) || (weekly != null && weekly >= WEEKLY_EXHAUSTED);
  return { current, weekly, resetMin, resetAt, weeklyResetAt, weeklyResetMin, limitHit, exhausted };
}

async function checkOnce(state) {
  const now = Date.now();
  const out = { at: new Date(now).toISOString(), tiny: null, tina: null, action: "none" };
  if (await portUp(TINY_PORT)) {
    try { out.tiny = parseUsage(await readUsage(TINY_PORT)); } catch (e) { out.tinyError = String(e.message || e); }
  } else out.tinyError = "9222 未运行";
  if (await portUp(TINA_PORT)) {
    try { out.tina = parseUsage(await readUsage(TINA_PORT)); } catch (e) { out.tinaError = String(e.message || e); }
  }
  if (out.tiny && out.tiny.exhausted) {
    const tinaUp = await portUp(TINA_PORT);
    if (out.tina && out.tina.exhausted) {
      out.action = "both-exhausted";
      log("tiny 与 tina 都到上限，暂无可切换账号");
    } else {
      // 周限额触顶时看周重置倒计时，否则看 5h 重置倒计时
      const weeklyHit = out.tiny.weekly != null && out.tiny.weekly >= WEEKLY_EXHAUSTED;
      const waitMin = weeklyHit ? out.tiny.weeklyResetMin : out.tiny.resetMin;
      if (waitMin != null && waitMin <= RESET_GRACE_MIN) {
        out.action = "wait-reset";
        log(`tiny 到上限，但约 ${waitMin} 分钟后重置，先不切换`);
      } else if (tinaUp) {
        out.action = "tina-already-open";
        log("tiny 到上限，tina 已在运行");
      } else if (state.switchedAt && now - state.switchedAt < SWITCH_COOLDOWN_MS) {
        out.action = "cooldown";
        log("tiny 到上限，刚切换过，跳过重复拉起");
      } else {
        out.action = "launched-tina";
        log("tiny 额度用完 → 拉起 Tina 浏览器窗口");
        try {
          const child = spawn("cmd.exe", ["/c", "start", "", TINA_LAUNCHER], { detached: true, stdio: "ignore", windowsHide: true });
          child.on("error", (e) => {
            log("拉起 Tina 子进程错误: " + (e.message || e));
            try {
              const s = loadStateFromDisk();
              if (s.switchedAt === now) { s.switchedAt = 0; saveStateAtomic(s); }
            } catch {}
          });
          child.unref();
          state.switchedAt = now;
        } catch (e) {
          log("拉起 Tina 失败: " + (e.message || e));
          out.action = "launch-failed";
        }
      }
    }
  } else if (out.tina && out.tina.exhausted) {
    if (out.tiny && !out.tiny.exhausted) {
      out.action = "tina-exhausted-tiny-ok";
      log("tina 到上限，tiny 还有额度，可切回 GBY Bridge（tiny）窗口");
    } else {
      out.action = "tina-exhausted";
      log("tina 到上限（无备用账号）");
    }
  }
  if (out.tiny) log(`tiny 用量: 当前 ${out.tiny.current ?? "?"}% / 周 ${out.tiny.weekly ?? "?"}%${out.tiny.resetMin != null ? `，重置约 ${out.tiny.resetMin} 分钟后` : ""}${out.tiny.exhausted ? " [到上限]" : ""}`);
  if (out.tina) log(`tina 用量: 当前 ${out.tina.current ?? "?"}% / 周 ${out.tina.weekly ?? "?"}%${out.tina.exhausted ? " [到上限]" : ""}`);
  if (out.tinyError) log("tiny 读取失败: " + out.tinyError);
  if (out.tinaError) log("tina 读取失败: " + out.tinaError);
  state.last = out;
  try {
    const rec = {
      t: now,
      tiny: out.tiny ? [out.tiny.current, out.tiny.weekly] : null,
      tina: out.tina ? [out.tina.current, out.tina.weekly] : null,
    };
    fs.appendFileSync(HISTORY_FILE, JSON.stringify(rec) + "\n");
    try {
      if (fs.statSync(HISTORY_FILE).size > 10 * 1024 * 1024) {
        const keep = fs.readFileSync(HISTORY_FILE, "utf8").trim().split("\n").slice(-50000);
        const htmp = HISTORY_FILE + "." + process.pid + ".tmp";
        fs.writeFileSync(htmp, keep.join("\n") + "\n");
        fs.renameSync(htmp, HISTORY_FILE);
      }
    } catch {}
    const hist = Array.isArray(state.history) ? state.history : [];
    hist.push(rec);
    const cutoff = now - 24 * 3600 * 1000;
    state.history = hist.filter((h) => h.t >= cutoff).slice(-300);
  } catch {}
  saveStateAtomic(state);
  try { await renderDashboard(state); } catch (e) { log("看板生成失败: " + (e.message || e)); }
  return out;
}

// ---------- 状态看板（单文件 HTML，每 5 分钟随监控刷新；页面每 30 秒自动重载） ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pctColor = (p) => (p == null ? "#9a9387" : p >= 95 ? "#c0392b" : p >= 75 ? "#c98a1b" : "#3d8b5f");
const fmtAgo = (sec) => {
  if (!sec) return "—";
  const d = Math.max(0, Math.floor(Date.now() / 1000 - Number(sec)));
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return `${Math.floor(d / 86400)} 天前`;
};

async function checkHealth(url) {
  let lastErr = "";
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (r.ok) return { ok: true, status: r.status };
      lastErr = `HTTP ${r.status}`;
    } catch (e) {
      lastErr = String(e.message || e);
    }
    if (i === 0) await sleep(1500);
  }
  return { ok: false, status: 0, error: lastErr };
}

function readDbStats() {
  const out = { connections: [], activity: {}, recent: [], error: null };
  try {
    const db = new DatabaseSync(CONTROL_DB, { readOnly: true });
    out.connections = db.prepare("select c.id, coalesce(n.name, c.label) as label from connections c left join connection_names n on n.cid=c.id").all();
    const since = Math.floor(Date.now() / 1000) - 86400;
    for (const r of db.prepare("select cid, count(*) n, max(created) mx from activity where created > ? group by cid").all(since)) out.activity[r.cid] = r;
    out.recent = db.prepare("select cid, action, summary, created from activity order by seq desc limit 40").all();
    db.close();
  } catch (e) {
    out.error = String(e.message || e);
  }
  return out;
}

function todayStats(state, key) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const ms = midnight.getTime();
  const hist = (state.history || []).filter((h) => h.t >= ms && Array.isArray(h[key]));
  if (!hist.length) return null;
  const curVals = hist.map((h) => h[key][0]).filter((v) => v != null);
  const peak = curVals.length ? Math.max(...curVals) : null;
  const wkVals = hist.map((h) => h[key][1]).filter((v) => v != null);
  const weeklyDelta = wkVals.length ? wkVals[wkVals.length - 1] - wkVals[0] : null;
  return { peak, weeklyDelta };
}

function usageCard(name, label, u, err, st) {
  let badge, body;
  if (u) {
    const cur = u.current, wk = u.weekly;
    badge = u.exhausted ? `<span class="badge bad">已到上限</span>` : `<span class="badge ok">正常</span>`;
    body = `
      <div class="big" style="color:${pctColor(cur)}">${cur == null ? "?" : cur + "<small>%</small>"}</div>
      <div class="lbl">当前用量</div>
      <div class="bar"><i style="width:${Math.min(100, cur ?? 0)}%;background:${pctColor(cur)}"></i></div>
      <div class="row"><span>每周限额</span><span>${wk == null ? "?" : wk + "%"}${u.weeklyResetAt ? " · " + new Date(u.weeklyResetAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) + " 重置" : ""}</span></div>
      <div class="bar small"><i style="width:${Math.min(100, wk ?? 0)}%;background:${pctColor(wk)}"></i></div>
      <div class="row"><span>重置倒计时</span><span>${u.resetAt ? `<span class="cd" data-at="${u.resetAt}">—</span>` : (u.resetMin == null ? "—" : "约 " + u.resetMin + " 分钟后")}</span></div>
      <div class="row"><span>今日峰值 / 周增量</span><span>${st ? (st.peak == null ? "—" : st.peak + "%") + " / " + (st.weeklyDelta == null ? "—" : (st.weeklyDelta >= 0 ? "+" : "") + st.weeklyDelta + "%") : "—"}</span></div>`;
  } else {
    badge = `<span class="badge muted">未运行 / 读取失败</span>`;
    body = `<div class="muted-note">${esc(err || "浏览器未运行或 CDP 未开启")}</div>`;
  }
  return `<section class="card"><header><h2>${esc(name)}<span class="sub">${esc(label)}</span></h2>${badge}</header>${body}</section>`;
}

function svgChart(data, color) {
  if (data.length < 2) return `<div class="muted-note">数据不足</div>`;
  let s = data;
  if (data.length > 240) {
    const step = Math.ceil(data.length / 240);
    s = data.filter((_, i) => i % step === 0 || i === data.length - 1);
  }
  const W = 460, H = 110, pad = 6;
  const t0 = s[0].t, t1 = s[s.length - 1].t || t0 + 1;
  const X = (t) => pad + ((W - 2 * pad) * (t1 === t0 ? 0 : (t - t0) / (t1 - t0)));
  const Y = (v) => pad + ((H - 2 * pad) * (1 - Math.min(100, Math.max(0, v)) / 100));
  const poly = s.map((p) => `${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`).join(" ");
  const fmt = (t) => new Date(t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="最新 ${s[s.length - 1].v}%">
    <line x1="${pad}" y1="${Y(50).toFixed(1)}" x2="${W - pad}" y2="${Y(50).toFixed(1)}" class="gridline"/>
    <line x1="${pad}" y1="${Y(100).toFixed(1)}" x2="${W - pad}" y2="${Y(100).toFixed(1)}" class="gridline"/>
    <polyline points="${poly}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <text x="${pad + 2}" y="${H - 3}" class="ax">${esc(fmt(t0))}</text>
    <text x="${W - pad - 2}" y="${H - 3}" class="ax" text-anchor="end">${esc(fmt(s[s.length - 1].t))}</text>
  </svg>`;
}

function historySection(histAll) {
  const series = (key, idx) => histAll.filter((h) => Array.isArray(h[key]) && h[key][idx] != null).map((h) => ({ t: h.t, v: h[key][idx] }));
  const fmtFull = (t) => new Date(t).toLocaleString("zh-CN", { hour12: false });
  const span = histAll.length ? `${fmtFull(histAll[0].t)} ~ ${fmtFull(histAll[histAll.length - 1].t)}` : "—";
  const cell = (x, i) => (Array.isArray(x) && x[i] != null ? x[i] + "%" : "—");
  const rows = histAll.slice(-12).reverse().map((h) => {
    const dt = new Date(h.t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    return `<tr><td>${esc(dt)}</td><td>${cell(h.tiny, 0)}</td><td>${cell(h.tiny, 1)}</td><td>${cell(h.tina, 0)}</td><td>${cell(h.tina, 1)}</td></tr>`;
  }).join("");
  return `<section class="card wide"><h2>历史额度记录<span class="sub">共 ${histAll.length} 条 · ${esc(span)}</span></h2>
<div class="grid2">
<div><div class="lbl">tiny 当前用量（5h）</div>${svgChart(series("tiny", 0), "#3d8b5f")}</div>
<div><div class="lbl">tina 当前用量（5h）</div>${svgChart(series("tina", 0), "#2a6f97")}</div>
<div><div class="lbl">tiny 每周限额</div>${svgChart(series("tiny", 1), "#c98a1b")}</div>
<div><div class="lbl">tina 每周限额</div>${svgChart(series("tina", 1), "#8e7d5b")}</div>
</div>
<table style="margin-top:10px"><thead><tr><th>时间</th><th>tiny 5h</th><th>tiny 周</th><th>tina 5h</th><th>tina 周</th></tr></thead><tbody>${rows}</tbody></table>
<div class="btns"><button onclick="gbyExport('csv')">导出全部历史 CSV</button><button onclick="gbyExport('json')">导出 JSON</button><a class="lk" href="quota-monitor.log" target="_blank">打开完整监控日志</a></div>
</section>`;
}

async function renderDashboard(state) {
  const last = state.last || {};
  const health = {
    local: await checkHealth(HEALTH_LOCAL),
    tunnel: await checkHealth(HEALTH_TUNNEL),
    tiny: await portUp(TINY_PORT),
    tina: await portUp(TINA_PORT),
  };
  state.health = health;
  saveStateAtomic(state);
  const db = readDbStats();
  let logTail = [];
  try { logTail = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").slice(-10); } catch {}
  let histAll = [];
  try {
    histAll = fs.readFileSync(HISTORY_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {}
  if (!histAll.length) histAll = state.history || [];
  const lastByCid = {};
  for (const r of db.recent || []) if (!lastByCid[r.cid]) lastByCid[r.cid] = r;
  const dot = (ok) => `<span class="dot ${ok ? "on" : "off"}"></span>`;
  const connRows = (db.connections || []).map((c) => {
    const a = db.activity[c.id] || {};
    const r = lastByCid[c.id];
    return `<tr><td>${esc(c.label)}</td><td class="mono">${esc(c.id.replace(/^link-/, "").slice(0, 8))}</td><td>${a.n ?? 0}</td><td>${fmtAgo(a.mx)}</td><td>${r ? esc(r.action) + " · " + esc(String(r.summary || "").slice(0, 46)) : "—"}</td></tr>`;
  }).join("") || `<tr><td colspan="5">读取失败：${esc(db.error || "无数据")}</td></tr>`;
  const now = new Date().toLocaleString("zh-CN", { hour12: false });
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="30">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GBY 状态看板</title>
<style>
body{margin:0;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;background:#f7f2e9;color:#2d2a26}
main{max-width:960px;margin:0 auto;padding:28px 20px 48px}
h1{font-size:22px;font-weight:600;margin:0 0 18px}
.time{font-size:12px;color:#8a8378;font-weight:400;margin-left:10px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px}
.card{background:#fffdf8;border:1px solid #e8e0d2;border-radius:14px;padding:16px 18px;box-shadow:0 6px 18px rgba(90,70,40,.06)}
.card.wide{margin-top:14px}
.card header{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
h2{font-size:15px;margin:0;font-weight:600}
.sub{color:#9a9182;font-weight:400;font-size:12px;margin-left:6px}
.badge{font-size:11px;padding:2px 8px;border-radius:999px}
.badge.ok{background:#e3f1e8;color:#2f6b4a}.badge.bad{background:#fbe4e1;color:#a83226}.badge.muted{background:#efe9dd;color:#7d7568}
.big{font-size:40px;font-weight:700;line-height:1.1}.big small{font-size:16px;font-weight:500;margin-left:2px}
.lbl{font-size:12px;color:#8a8378;margin:2px 0 8px}
.bar{height:8px;background:#efe9dd;border-radius:999px;overflow:hidden}.bar.small{height:6px}.bar i{display:block;height:100%;border-radius:999px}
.row{display:flex;justify-content:space-between;font-size:12.5px;color:#5d574d;margin-top:10px}
.muted-note{color:#8a8378;font-size:13px;padding:14px 0}
.health{display:flex;gap:18px;flex-wrap:wrap;font-size:13px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}.dot.on{background:#3d8b5f}.dot.off{background:#c0392b}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:7px 6px;border-bottom:1px solid #efe9dd}
th{color:#8a8378;font-weight:500;font-size:12px}
.mono{font-family:Consolas,monospace}
pre{margin:0;font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-all;color:#5d574d;max-height:220px;overflow:auto}
.foot{margin-top:16px;font-size:11.5px;color:#9a9182;line-height:1.6}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;margin-top:10px}
.chart{width:100%;height:auto;display:block;background:#fbf8f1;border-radius:8px}
.gridline{stroke:#e8e0d2;stroke-width:1;stroke-dasharray:3 3}
.ax{font-size:10px;fill:#9a9182}
.btns{display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap}
.btns button{font:inherit;font-size:12.5px;padding:6px 12px;border-radius:8px;border:1px solid #d9cfbb;background:#fff;color:#2d2a26;cursor:pointer}
.btns button:hover{background:#f5eede}
.lk{font-size:12.5px;color:#3d6b7d;text-decoration:none}
@media (prefers-color-scheme: dark){
body{background:#000;color:#e8e4dc}
.card{background:#0c0c0c;border-color:#1f1f1f;box-shadow:none}
.bar{background:#1c1c1c}.muted-note,.lbl,.sub,th,.time,.foot{color:#8f897e}
.row,pre,td{color:#cfc9bd}th,td{border-color:#1f1f1f}
.badge.ok{background:#14301f;color:#7fd0a0}.badge.bad{background:#3a1512;color:#ff9a8f}.badge.muted{background:#1c1c1c;color:#9a9387}
.chart{background:#111}.gridline{stroke:#242424}.ax{fill:#8f897e}
.btns button{background:#141414;border-color:#2a2a2a;color:#e8e4dc}.btns button:hover{background:#1c1c1c}.lk{color:#8fb8c9}
}
</style></head><body><main>
<h1>GBY 状态看板<span class="time">更新于 ${esc(now)} · 每 30 秒自动刷新</span></h1>
<div class="grid">
${usageCard("tiny", "GBY · 9222", last.tiny, last.tinyError, todayStats(state, "tiny"))}
${usageCard("tina", "Tina · 9225", last.tina, last.tinaError, todayStats(state, "tina"))}
</div>
${historySection(histAll)}
<section class="card wide"><h2>服务健康</h2>
<div class="health" style="margin-top:10px">
<span>${dot(health.local.ok)}桥接服务 127.0.0.1:47645</span>
<span>${dot(health.tunnel.ok)}公网隧道 bridge.cchahayy.top</span>
<span>${dot(health.tiny)}tiny 浏览器 9222</span>
<span>${dot(health.tina)}tina 浏览器 9225</span>
</div></section>
<section class="card wide"><h2>连接与近 24 小时工具调用</h2>
<table style="margin-top:8px"><thead><tr><th>连接</th><th>短码</th><th>近 24h 调用</th><th>最近活动</th><th>最近动作</th></tr></thead><tbody>${connRows}</tbody></table></section>
<section class="card wide"><h2>监控日志（最近 10 条）</h2><pre style="margin-top:8px">${esc(logTail.join("\n"))}</pre></section>
<div class="foot">数据来源：state/quota-monitor.json（用量，经 CDP 读 Gemini 用量页）+ state/control.sqlite3（连接与活动）+ healthz 探测。由 tools/gby-quota-monitor.mjs 每 5 分钟刷新一次本页。</div>
</main>
<script id="histData" type="application/json">${JSON.stringify(histAll).replace(/</g, "\\u003c")}</script>
<script>
function gbyFmt(ms){ if(ms<=0) return "已重置"; var s=Math.floor(ms/1000); var h=Math.floor(s/3600); var m=Math.floor((s%3600)/60); var sec=s%60; if(h>0) return h+":"+String(m).padStart(2,"0")+":"+String(sec).padStart(2,"0"); return m+":"+String(sec).padStart(2,"0"); }
function gbyTick(){ document.querySelectorAll(".cd").forEach(function(e){ var at=Number(e.dataset.at); if(at) e.textContent=gbyFmt(at-Date.now()); }); }
gbyTick(); setInterval(gbyTick, 1000);
function gbyExport(kind){
  var raw = (document.getElementById("histData") || {}).textContent || "[]";
  var hist = []; try { hist = JSON.parse(raw); } catch (e) {}
  var out, name, type;
  if (kind === "json") { out = JSON.stringify(hist, null, 2); name = "gby-quota-history.json"; type = "application/json"; }
  else {
    var rows = ["time,tiny_current,tiny_weekly,tina_current,tina_weekly"];
    hist.forEach(function (h) {
      var t = new Date(h.t).toLocaleString("zh-CN", { hour12: false });
      var g = function (x, i) { return Array.isArray(x) && x[i] != null ? x[i] : ""; };
      rows.push([t, g(h.tiny, 0), g(h.tiny, 1), g(h.tina, 0), g(h.tina, 1)].join(","));
    });
    out = rows.join("\\n"); name = "gby-quota-history.csv"; type = "text/csv";
  }
  var blob = new Blob(["\\ufeff" + out], { type: type + ";charset=utf-8" });
  var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
</script>
</body></html>`;
  fs.writeFileSync(DASHBOARD_FILE, html, "utf8");
  return DASHBOARD_FILE;
}

function alreadyRunning() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (pid && pid !== process.pid) { process.kill(pid, 0); return true; }
  } catch {}
  return false;
}

const once = process.argv.includes("--once");
if (!once && alreadyRunning()) process.exit(0);
if (!once) { try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch {} }

function loadStateFromDisk() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}
function saveStateAtomic(st) {
  try {
    const tmp = STATE_FILE + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch {}
}

if (once) {
  const out = await checkOnce(loadStateFromDisk());
  console.log(JSON.stringify(out, null, 2));
} else {
  log(`额度监控启动（pid ${process.pid}，每 ${INTERVAL_MS / 60000} 分钟检查一次）`);
  for (;;) {
    // 每轮从磁盘重读状态：避免覆盖 --once（托盘「立即检查」）写入的 history / switchedAt
    const state = loadStateFromDisk();
    try { await checkOnce(state); } catch (e) { log("检查异常: " + (e.message || e)); }
    await sleep(INTERVAL_MS);
  }
}
