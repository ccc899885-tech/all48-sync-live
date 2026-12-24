/**
 * 小房间全量扫描（独立任务，不依赖播报名单）
 * ---------------------------------------------------------------
 * 站长 2026-12-05：「之前定的，不需要在名单里面的，小房间发的话也要查到」。
 *
 * 做法：逐人问 `/im/api/seine/server/detail` 拿频道列表，第 2 个频道 = 小房间，
 *       翻页拉最近 KEEP_DAYS 天的消息（只留名册成员的发言），POST /api/push {u,who,sm}
 *       → worker 落 KV `smj:<uid>`，群里 `xfj?名字` 直接查。
 *
 * 🔴 无状态设计（Actions runner 每次都是新机器）：
 *   · 批次按**当前时间**取模，不需要存轮转游标：BATCH = floor(now/10min) % 批数
 *   · 消息按「最近 N 天」拉，worker 侧按 (t + 前 12 字) 去重 ⇒ 重复跑无害
 *
 * 环境变量：POCKET48_TOKEN / INGEST_TOKEN / WORKER_URL（可选）/ ROTATE（默认 40）
 */
import { postJson, fetchMessagePage } from './lib/api.mjs';

const TOKEN = process.env.POCKET48_TOKEN || '';
const SITE = (process.env.WORKER_URL || 'https://all48-archive.yqz-tansy.workers.dev').replace(/\/+$/, '');
const INGEST = process.env.INGEST_TOKEN || '';
const ROTATE = Math.max(1, Number(process.env.ROTATE || 40));
const KEEP_DAYS = Math.max(1, Number(process.env.KEEP_DAYS || 7));
const PRIO = String(process.env.PRIORITY || '').split(',').map((x) => x.trim()).filter(Boolean);

const bj = (t) => new Date(t + 8 * 3600e3).toISOString().slice(5, 19).replace('T', ' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const txt = await (await fetch(SITE + '/data/members.js')).text();
const arr = JSON.parse(txt.match(/\[[\s\S]*\]/)[0]).filter((x) => x && x.id && x.srv);
const uidSet = new Set(arr.map((x) => String(x.id)));

/* 无状态轮转：每 10 分钟换一批，14 批扫完 540 人 */
const batches = Math.ceil(arr.length / ROTATE);
const bi = Math.floor(Date.now() / (10 * 60e3)) % batches;
const slice = arr.slice(bi * ROTATE, bi * ROTATE + ROTATE);
for (const u of PRIO) {
  const m = arr.find((x) => String(x.id) === u);
  if (m && !slice.includes(m)) slice.unshift(m);
}

const since = Date.now() - KEEP_DAYS * 86400e3;
let rooms = 0, msgs = 0, pushed = 0, denied = 0;

for (const m of slice) {
  let chs = [];
  try {
    const j = await postJson('/im/api/seine/server/detail', { serverId: Number(m.srv) }, { token: TOKEN, retries: 1 });
    chs = (((j && j.content) || {}).channelInfoList || [])
      .map((x, i) => ({ ch: String(x.channelId || ''), name: String(x.channelName || ''), i }))
      .filter((x) => x.ch && x.i > 0 && x.ch !== String(m.ch));
  } catch (e) { continue; }
  if (!chs.length) continue;
  rooms++;
  for (const c of chs) {
    const out = [];
    let nextTime = 0;
    for (let p = 0; p < 6; p++) {
      let r;
      try {
        r = await fetchMessagePage({ serverId: Number(m.srv), channelId: Number(c.ch), nextTime, limit: 50, token: TOKEN, scope: 'all' });
      } catch (e) {
        if (/403|权限/.test(String((e && e.message) || e))) denied++;
        break;
      }
      const got = (r && r.messages) || [];
      if (!got.length) break;
      let oldest = Infinity;
      for (const x of got) {
        const t = Number(x.msgTime) || 0;
        if (t && t < oldest) oldest = t;
        if (!t || t <= since) continue;
        const b = x.body || {};
        const su = String((b.user && (b.user.uid || b.user.userId)) || b.uid || '');
        if (su && !uidSet.has(su)) continue;            // 只留成员发言（含她本人）
        const t2 = String(b.text || b.content || '').trim();
        if (!t2 && !b.img) continue;
        out.push({ t, x: (t2 || '[图片]').slice(0, 300), c: c.ch, cn: c.name.slice(0, 20), ...(b.img ? { img: String(b.img) } : {}) });
      }
      if (!(oldest > since)) break;
      if (!r.nextTime || r.nextTime === nextTime) break;
      nextTime = r.nextTime;
      await sleep(150);
    }
    if (!out.length) continue;
    msgs += out.length;
    try {
      const resp = await fetch(SITE + '/api/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ingest-token': INGEST },
        body: JSON.stringify({ u: String(m.id), who: m.n, items: [], sm: out }),
      });
      if (resp.ok) pushed++;
    } catch (e) {}
    console.log(`${m.n} 小房间 ${c.name || c.ch}：${out.length} 条，最新 ${bj(Math.max(...out.map((x) => x.t)))}`);
  }
  await sleep(80);
}
console.log(`批次 ${bi + 1}/${batches}（${slice.length} 人）｜有小房间 ${rooms}｜新消息 ${msgs}｜推送 ${pushed}｜无权限 ${denied}`);
