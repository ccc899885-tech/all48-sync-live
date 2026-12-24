#!/usr/bin/env node
/**
 * 直播/房间弹幕增量落盘（2026-12-09）
 * 每 10 分钟跑一次：拉当前在播列表 → 每个直播间 13/9 拉最近 N 页 → 按小时写 room:msg:<YYYYMMDDHH>
 * 不需要常驻，Actions 直接跑。
 *
 * env: POCKET48_TOKEN / INGEST_TOKEN / SITE_URL / PAGES(默认4) / MAX_ROOMS(默认60)
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { postJson } from './lib/api.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createNimCommonlinkChatroomClient } = require(resolve(__dirname, 'nim-client/chatroom.cjs'));
const zlib = require('node:zlib');

const ROOT = __dirname + '/';
const envFile = fs.existsSync(ROOT + 'nim-sync.env') ? fs.readFileSync(ROOT + 'nim-sync.env', 'utf8') : '';
const pickEnv = (k) => { const m = envFile.match(new RegExp('^' + k + '=(.*)$', 'm')); return m ? m[1].trim() : ''; };

const TOKEN = process.env.POCKET48_TOKEN || pickEnv('POCKET48_TOKEN');
const INGEST = process.env.INGEST_TOKEN || pickEnv('INGEST_TOKEN');
const SITE = (process.env.SITE_URL || pickEnv('SITE_URL') || 'https://all48-archive.yqz-tansy.workers.dev').replace(/\/+$/, '');
const APPKEY = '632feff1f4c838541ab75195d1ceb3fa';
const PAGES = Number(process.env.PAGES) || 4;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 60;

const u8 = (n) => Buffer.from([Number(n) & 0xff]);
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(Number(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(Math.trunc(Number(n)))); return b; };
const rd = (b, o) => { let v = 0, s = 0, x; do { x = b[o++]; v += (x & 0x7f) * Math.pow(2, s); s += 7; } while (x & 0x80); return { v, o }; };

function parseArr(buf) {
  if (!buf || !buf.length) return [];
  let p = rd(buf, 0); const n = p.v; let o = p.o;
  const out = [];
  for (let i = 0; i < n && o < buf.length; i++) {
    p = rd(buf, o); const pairs = p.v; o = p.o;
    const rec = {};
    for (let k = 0; k < pairs; k++) {
      p = rd(buf, o); const key = p.v; o = p.o;
      p = rd(buf, o); const len = p.v; o = p.o;
      rec[key] = buf.subarray(o, o + len).toString('utf8'); o += len;
    }
    out.push(rec);
  }
  return out;
}

async function nimCred() {
  try {
    const j = await (await fetch(SITE + '/api/live/nimcred', {
      headers: { 'x-ingest-token': INGEST, 'user-agent': 'roommsg-sync/1.0' },
      signal: AbortSignal.timeout(15000),
    })).json();
    if (j && j.ok && j.accid && j.pwd) return { accid: String(j.accid), pwd: String(j.pwd) };
  } catch { }
  const j = await postJson('/im/api/v1/im/userinfo', {}, { token: TOKEN, retries: 2 });
  const c = (j && j.content) || {};
  return { accid: String(c.accid || ''), pwd: String(c.pwd || '') };
}

const cred = await nimCred();
if (!cred.accid) { console.error('拿不到云信凭证'); process.exit(1); }

/* 在播列表 */
const live = await postJson('/live/api/v1/live/getLiveList', { debug: true, next: '0', record: false }, { token: TOKEN, retries: 1 });
const list = ((live.content || {}).liveList || []).slice(0, MAX_ROOMS);
console.log('在播 ' + list.length + ' 场');

/* 全局小时桶：hour -> uid -> rows */
const buckets = new Map();
let total = 0, okRooms = 0;

for (const it of list) {
  let roomId = '';
  try {
    const one = (await postJson('/live/api/v1/live/getLiveOne', { liveId: String(it.liveId) }, { token: TOKEN, retries: 1 })).content || {};
    roomId = String(one.roomId || '');
  } catch { }
  if (!roomId) { try { roomId = String(it.roomId || ''); } catch { } }
  if (!roomId) continue;

  let cli;
  try {
    cli = createNimCommonlinkChatroomClient({ appKey: APPKEY, account: cred.accid, token: cred.pwd, roomId });
    await Promise.race([
      cli.connect(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout 10s')), 10000)),
    ]);
  } catch (e) {
    console.log('  跳过 ' + (it.nickname || it.liveId) + '：' + String(e.message).slice(0, 40));
    continue;
  }

  /* 🔴 tag=0 实测是从「最早」开始（拉回来的是 2 小时前的），
     所以起点必须给「当前时间」，reverse=0 才是从最新往前翻。 */
  let tag = Date.now(), got = 0;
  for (let page = 0; page < PAGES; page++) {
    let arr;
    try {
      arr = parseArr((await cli.requestRaw(13, 9, Buffer.concat([i64(tag), i32(100), u8(0), u8(0)]))).body);
    } catch (e) { break; }
    if (!arr.length) break;
    let pageMin = Infinity;
    for (const m of arr) {
      const ts = Number(m[20] || 0);
      if (!ts) continue;
      if (ts < pageMin) pageMin = ts;
      let pl = {}; try { pl = JSON.parse(m[4] || '{}'); } catch { }
      const u = pl.user || {};
      const uid = Number(u.userId || 0) || String(m[21] || '');
      const txt = String(pl.body || '');
      const hour = new Date(ts + 8 * 3600e3).toISOString().slice(0, 13).replace(/[-T:]/g, '');
      if (!buckets.has(hour)) buckets.set(hour, new Map());
      const bm = buckets.get(hour);
      if (!bm.has(uid)) bm.set(uid, []);
      bm.get(uid).push([ts, uid, 'TEXT', txt, []]);
      got++; total++;
    }
    if (!Number.isFinite(pageMin) || pageMin === tag) break;
    tag = pageMin;
  }
  try { cli.close?.(); } catch { }
  okRooms++;
  console.log('  ' + (it.nickname || it.liveId) + ' +' + got);
  await new Promise((r) => setTimeout(r, 150));
}

console.log(`\n共 ${okRooms} 间 / ${total} 条 / ${buckets.size} 个小时桶`);
for (const [hour, bm] of buckets) {
  const obj = {};
  for (const [u, rows] of bm) obj[u] = rows;
  const body = zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
  const r = await fetch(SITE + '/api/roommsg?d=' + hour, {
    method: 'POST',
    headers: { 'x-ingest-token': INGEST, 'content-type': 'application/octet-stream' },
    body,
    signal: AbortSignal.timeout(30000),
  });
  console.log(`  ${hour} ${Object.keys(obj).length}人 ${(body.length / 1024).toFixed(0)}KB → ${r.status}`);
  await new Promise((x) => setTimeout(x, 120));
}
