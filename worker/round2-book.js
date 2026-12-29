/* Round2 booking Worker (Cloudflare). Test build – see docs/own-booking-plan.md.
   Secrets: HITPAY_KEY, HITPAY_SALT, HITPAY_API (sandbox), HITPAY_LIVE_KEY, HITPAY_LIVE_SALT, TEST_CODE, SWITCH_PASS, SWITCH_PIN, SB_COMPANY, SB_USER, SB_PASS.  Vars: SB_PUBLIC_KEY, DRY_RUN ("1" = don't create SimplyBook bookings).
   Durable Object HOLDBOOK (class HoldBook): one place that holds unpaid slots, so two guests can't hold the same time,
   and whose alarm releases a hold after 10 min AND cancels its HitPay link (no paying for a released slot).
   Routes: GET /ph, POST /quote, POST /checkout, POST /release, POST /hitpay (webhook), GET /done?ref=, GET /test, GET /selftest
   TIMES: a SimplyBook booking's end = the guest's session end + 15 min cleaning (docs/booking-times.md). Guests, prices, TV
   messages and "time's up" use the SESSION end; only SimplyBook (and its availability) uses the end with cleaning. */
import { DurableObject } from 'cloudflare:workers';

const SB = 'https://user-api.simplybook.asia';
const ICS = 'https://calendar.google.com/calendar/ical/en.singapore%23holiday%40group.v.calendar.google.com/public/basic.ics';
const EXTRA_PH = ['2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31'];   // in-lieu days Google hasn't listed yet, e.g. '2027-02-08' (16 Dec: Google already lists 8 Feb 2027 – not needed) · festive peak 24 Dec – 1 Jan 2026: Christmas Eve + Mon–Thu 28–31 Dec at peak (Karen 30 Nov; 25–27 Dec are Fri–Sun, 1 Jan is a PH)
const ROOMS = { 5: ['Vale', 'netflix'], 7: ['Kaeden', 'netflix'], 8: ['Scarlett', 'netflix'], 9: ['Kai', 'deluxe'], 10: ['Bella', 'deluxe'], 12: ['Atlas', 'deluxe'], 11: ['Max', 'vip'] };
const SVC = { netflix: { off: 28, peak: 29, eb: 32 }, deluxe: { off: 35, peak: 37, eb: 33 }, vip: { off: 36, peak: 38, eb: 34 } };
const MIRROR = { 5: 12, 12: 5 };
const MAX_PAX = { 5: 3, 7: 3, 8: 3, 9: 4, 10: 4, 12: 5, 11: 6 };   // most guests per room          // Vale sits under Atlas
/* ===== PRICES – edit here. base = 3 hours; ext = extra price for +1h / +2h / +3h. =====
   Early Bird = 11:00 start only. Its extensions default to the day's rate ÷ 3 per hour (no discount). */
const PRICES = {
  netflix: { off: { base: 49, ext: [16.30, 28.58, 39.20] }, peak: { base: 69, ext: [23, 40.25, 55.20] }, eb: { base: 35, ext: { off: [16.33, 32.67, 49], peak: [23, 46, 69] } } },
  deluxe:  { off: { base: 79, ext: [26.30, 39.50, 47.40] }, peak: { base: 99, ext: [33, 49.50, 59.40] }, eb: { base: 35, ext: { off: [26.33, 52.67, 79], peak: [33, 66, 99] } } },
  vip:     { off: { base: 109, ext: [36.30, 54.50, 65.40] }, peak: { base: 129, ext: [43, 64.50, 77.40] }, eb: { base: 35, ext: { off: [36.33, 72.67, 109], peak: [43, 86, 129] } } },
};
const PAX_FIELD = 'fb11a6d3f6a3baaf248df77785de850e';
const BUF = 15, HOLD_SEC = 600, EB_START = 660, PAGE_GRACE = 0, HOLD_CAP_EXTRA = 5 * 60e3;   /* owner, 5 Nov: one number – the guest's 10-minute counter, the block and the payment page end together (real guests pay in ~50 s, slowest 2 min) */
/* cleaning time is only needed before the NEXT booking: a session may run right up to closing (11:15pm),
   so the last start is 8:15pm, not 8pm */
const CLOSE = 23 * 60 + 15;
const bufTo = (t) => (t >= CLOSE ? 0 : BUF);
/* guest messages (round2-tv-launcher docs/guest-messages.md): a celebration message written while booking */
/* the Make webhook: secret GM_HOOK_URL once the webhook is swapped for a new one (the old address below is public in git history) */
const GM_HOOK = 'https://hook.eu1.make.com/0vs25z4g3omjuvbdxwstdgofqhc3p2e4';
const FOLLOW_MS = 6 * 3600e3;   /* backstop only: SimplyBook tells the engine about changes straight away (/sb/notify) */
const GM_ROOM = { 5: 'vale', 7: 'kaeden', 8: 'scarlett', 9: 'kai', 10: 'bella', 12: 'atlas', 11: 'max' };
const GM_KINDS = ['birthday', 'anniversary', 'celebrate', 'note'];

const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' } });
const H = (html) => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });   /* guest pages are always fresh: never an old copy from the phone's cache */
const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const hhmm = (m) => String(Math.floor(m / 60) % 24).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const r2 = (x) => Math.round(x * 100) / 100;
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* SimplyBook requests are counted (owner, 2 Nov: "is that too intensive?"): SimplyBook's shared servers allow about 5,000 API
   requests a day. Each part adds to sbCalls; it's written to the engine's kv as sbn:<day> after each request / tick / alarm. */
let sbCalls = 0, sbBy = {}, sbWho = '?';
/* which kind of request, and roughly who asked (owner, 5 Nov: 7,901 requests on 4 Nov – over the limit; find out what) */
/* OUTSIDE REQUESTS (14 Nov): one run of the engine may make only 50 requests to the outside world on the free plan
   (SimplyBook, Firebase, HitPay, Apple … – not KV or the store). At 10am the 5-minute timer's run went over and two
   reminders couldn't be sent. Every outside request is counted here, and one refused for that reason is noted, so the
   timer can record how close each run gets (store kv `cronNet`, read with gm `cronnet`). The count is per copy of the
   engine: a page request served during the timer's run is counted with it, so read it as "at most". */
const NET = { n: 0, by: {}, fails: [] };
{ const f0 = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    let host = '?';
    try { host = new URL(typeof input === 'string' ? input : input.url).host; NET.n++; NET.by[host] = (NET.by[host] || 0) + 1; } catch (e) {}
    let p; try { p = f0.call(globalThis, input, init); } catch (e) { p = Promise.reject(e); }
    return p.catch((e) => { try { if (/Too many subrequests/i.test(String(e && e.message)) && NET.fails.length < 40) NET.fails.push({ t: Date.now(), host, who: sbWho }); } catch (x) {} throw e; });
  }; }
function sbHit(k) { sbCalls++; const kk = sbWho + ' › ' + k; sbBy[kk] = (sbBy[kk] || 0) + 1; }
async function sbFlush(env) { if (!sbCalls) return; const n = sbCalls, by = sbBy; sbCalls = 0; sbBy = {}; await book(env).sbAdd(n, by); }
async function rpc(path, method, params, headers = {}) {
  sbHit(method);
  const r = await fetch(SB + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) });
  const j = await r.json();
  if (j.error) throw new Error(method + ': ' + (j.error.message || JSON.stringify(j.error)));
  return j.result;
}
/* logins are kept 20 min (not one per read) and redone once if SimplyBook says the token is no good */
let pubTok = null, admTok = null;
const tokBad = (e) => /token|denied|auth|login|expired|signature/i.test(String(e && e.message || e));
async function pub(env) {
  /* 12 Nov: the booking board's public login is shared through the engine's storage too (it was ~1,200 logins a day) */
  const get = async () => { pubTok = { k: await rpc('/login', 'getToken', [env.SB_COMPANY, env.SB_PUBLIC_KEY]), t: Date.now() + 20 * 60e3 }; await tokPut(env, 'tokPub', pubTok); return pubTok.k; };
  if (!(pubTok && pubTok.t > Date.now())) pubTok = (await tokGet(env, 'tokPub')) || pubTok;
  let tok = pubTok && pubTok.t > Date.now() ? pubTok.k : await get();
  return async (m, p) => { try { return await rpc('', m, p, { 'X-Company-Login': env.SB_COMPANY, 'X-Token': tok }); } catch (e) { if (!tokBad(e)) throw e; tok = await get(); return rpc('', m, p, { 'X-Company-Login': env.SB_COMPANY, 'X-Token': tok }); } };
}
/* SimplyBook REST API v2 (calendar notes): token from /admin/auth, cached ~50 min */
const SB2 = 'https://user-api-v2.simplybook.asia';
let sb2tok = null;
/* SimplyBook logins shared through the engine's own storage (overnight review 5 Nov: every 5-minute background run logged
   in again – ~30% of all requests). If the store doesn't answer within 2 s, it just logs in as before. */
async function tokGet(env, k) { try { const v = await Promise.race([book(env).kvGet(k), new Promise((r) => setTimeout(() => r(null), 2000))]); return v && v.t > Date.now() + 30e3 ? v : null; } catch (e) { return null; } }
async function tokPut(env, k, v) { try { await book(env).kvSet(k, v); } catch (e) {} }
/* MIDNIGHT NOTES (owner, 17 Nov – asy's Scarlett note 8:45pm–12:00am showed in SimplyBook's calendar as a block over ALL of
   the next day, 11am onwards; daren's ending 12:15am showed fine). SimplyBook draws a note that ends at exactly 00:00:00 of the
   next day as covering that day. So a note is never SENT with an end of "next day 00:00:00": it goes as "same day 23:59:59",
   and every note READ back with "23:59:59" is turned into the next day's 00:00:00 again – so the engine still sees guest
   end + 15 min cleaning = midnight, and nothing else changes. */
const nextDayStr = (d) => addDays(d, 1);
function noteMidOut(b) {
  const st = String(b.start_date_time || ''), en = String(b.end_date_time || '');
  if (!/ 00:00:00$/.test(en) || en.slice(0, 10) === st.slice(0, 10)) return b;
  return Object.assign({}, b, { end_date_time: addDays(en.slice(0, 10), -1) + ' 23:59:59' });
}
function noteMidIn(n) { if (n && / 23:59:59$/.test(String(n.end_date_time || ''))) n.end_date_time = nextDayStr(String(n.end_date_time).slice(0, 10)) + ' 00:00:00'; return n; }
async function sb2(env) {
  if (!sb2tok || sb2tok.t < Date.now()) sb2tok = await tokGet(env, 'tokRest');
  if (!sb2tok || sb2tok.t < Date.now()) {
    sbHit('REST login'); const r = await fetch(SB2 + '/admin/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ company: env.SB_COMPANY, login: env.SB_USER, password: env.SB_PASS }) });
    const j = await r.json(); if (!j.token) throw new Error('SimplyBook REST login: ' + JSON.stringify(j).slice(0, 120));
    sb2tok = { k: j.token, t: Date.now() + 50 * 60e3 }; await tokPut(env, 'tokRest', sb2tok);
  }
  const go = async (method, path, body, again) => {
    if (body && /calendar-notes/.test(path)) body = noteMidOut(body);
    sbHit(method + ' ' + path.split('?')[0].replace(/\/\d+/g, '/#')); const r = await fetch(SB2 + path, { method, headers: { 'Content-Type': 'application/json', 'X-Company-Login': env.SB_COMPANY, 'X-Token': sb2tok.k }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401 && !again) { sb2tok = { k: '', t: 0 }; await tokPut(env, 'tokRest', null); await sb2(env); return go(method, path, body, true); }   /* a shared login gone stale: log in once more */
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
    if (!r.ok) throw new Error('SimplyBook ' + method + ' ' + path.split('?')[0] + ' ' + r.status + ': ' + t.slice(0, 200));
    if (j && /calendar-notes/.test(path)) { if (Array.isArray(j.data)) j.data.forEach(noteMidIn); else noteMidIn(j); }
    if (method !== 'GET' && /calendar-notes/.test(path)) { await book(env).kvSet('gcal', null).catch(() => null); await book(env).kvSet('gapc', {}).catch(() => null); }   /* BOTH inside the if: 12–14 Nov the board's memory was wiped on every notes READ too (7,110 requests on 13 Nov) */   /* a note changed (late session, block, extension): the booking board asks again */
    return j;
  };
  return (method, path, body) => go(method, path, body);
}
async function admin(env, fresh) {
  const get = async () => { admTok = { k: await rpc('/login/', 'getUserToken', [env.SB_COMPANY, env.SB_USER, env.SB_PASS]), t: Date.now() + 20 * 60e3 }; await tokPut(env, 'tokAdm', admTok); return admTok.k; };
  if (!fresh && !(admTok && admTok.t > Date.now())) admTok = (await tokGet(env, 'tokAdm')) || admTok;
  let tok = !fresh && admTok && admTok.t > Date.now() ? admTok.k : await get();
  const h = () => ({ 'X-Company-Login': env.SB_COMPANY, 'X-User-Token': tok });
  return async (m, p) => { try { return await rpc('/admin', m, p, h()); } catch (e) { if (!tokBad(e)) throw e; tok = await get(); return rpc('/admin', m, p, h()); } };
}

/* ---------- public holidays (Google calendar, cached a day) ---------- */
async function holidays() {
  const t = await (await fetch(ICS, { cf: { cacheTtl: 86400, cacheEverything: true } })).text();
  const out = new Set(EXTRA_PH);
  for (const ev of t.split('BEGIN:VEVENT').slice(1)) {
    const d = (ev.match(/DTSTART;VALUE=DATE:(\d{8})/) || [])[1];
    const desc = ((ev.match(/DESCRIPTION:(.*)/) || [])[1] || '');
    if (d && /^Public holiday/.test(desc)) out.add(d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6));
  }
  return out;
}

/* ---------- quote: which service, how much ---------- */
async function quote(env, b) {
  const unit = String(b.unit), room = ROOMS[unit];
  if (!room) throw new Error('Unknown room');
  if (!/^\d{4}-\d\d-\d\d$/.test(b.date || '')) throw new Error('Bad date');
  if (!/^\d\d:\d\d$/.test(b.time || '') || mins(b.time) % 15) throw new Error('Pick a time on the quarter hour');
  const hours = +b.hours; if (![3, 4, 5, 6].includes(hours)) throw new Error('Length must be 3 to 6 hours');
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  if (b.date < today) throw new Error('That date has passed');
  const ph = await holidays();
  const dow = new Date(b.date + 'T00:00:00Z').getUTCDay();          // 0 Sun … 6 Sat
  const peak = dow === 0 || dow === 5 || dow === 6 || ph.has(b.date);
  const ids = SVC[room[1]], P = PRICES[room[1]], dt = peak ? 'peak' : 'off';
  const start = mins(b.time), eb = start === EB_START;
  const extH = hours - 3;
  let base, ext, eventId;
  if (eb) { eventId = ids.eb; base = P.eb.base; ext = extH ? P.eb.ext[dt][extH - 1] : 0; }
  else { eventId = ids[dt]; base = P[dt].base; ext = extH ? P[dt].ext[extH - 1] : 0; }
  const end = start + hours * 60;
  return {
    unit: +unit, room: room[0], type: room[1], date: b.date, time: b.time, hours, peak, ph: ph.has(b.date), earlyBird: eb,
    eventId, checkEventId: peak ? ids.peak : ids.off,
    end: hhmm(end), endDate: end >= 1440 ? addDays(b.date, 1) : b.date,
    base, ext, total: r2(base + ext),
  };
}

/* free gaps for a room on a day = SimplyBook gaps of the day's service UNION the Early Bird service
   (the off-peak/peak services open at 11:15, Early Bird owns 11:00) */
async function gapsFor(p, date, unit, dt) {
  const ids = SVC[ROOMS[unit][1]];
  const rs = await Promise.all([ids[dt], ids.eb].map((sid) => p('getAvailableTimeIntervals', [date, date, sid, unit, 1])
    .then((r) => ((r && r[date] && r[date][unit]) || []).map((g) => { const f = mins(g.from); let t = mins(g.to); if (t <= f) t += 1440;
      /* online guests never get past closing, even if SimplyBook's hours run later (staff stretch late sessions by hand) */
      return [f, Math.min(t, CLOSE)]; }).filter(([f, t]) => t > f))));
  const all = rs.flat().sort((a, b) => a[0] - b[0]), out = [];
  for (const g of all) { const l = out[out.length - 1]; if (l && g[0] <= l[1]) l[1] = Math.max(l[1], g[1]); else out.push([g[0], g[1]]); }
  return out;
}

/* ---------- one day for the board: every room's free starts (15-min steps) with prices for 3–6 h ---------- */
async function dayBoard(env, date) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date || '')) throw new Error('Bad date');
  const ph = await holidays();
  const dow = new Date(date + 'T00:00:00Z').getUTCDay();
  const peak = dow === 0 || dow === 5 || dow === 6 || ph.has(date), dt = peak ? 'peak' : 'off';
  const now = new Date(Date.now() + 8 * 3600e3), today = now.toISOString().slice(0, 10), nowM = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (date < today) return { date, peak, ph: ph.has(date), rooms: {} };
  const units = Object.keys(ROOMS), hb = book(env);
  /* SimplyBook's free times are remembered for 60 s, shared by every visitor (5 Nov: the board was ~2/3 of all SimplyBook
     requests – 14 per day looked at – and SimplyBook allows ~5,000 a day). Our own holds are always fresh (below), checkout
     always asks SimplyBook again, and any SimplyBook change (/sb/notify) clears the memory at once. */
  const ck = date + ':' + dt, C = (await hb.kvGet('gapc').catch(() => null)) || {};
  /* 12 Nov: 60 s → 10 min for later days, 2 min for today (the board was ~75% of all SimplyBook requests). Safe because every
     SimplyBook change (/sb/notify), our own bookings and staff moves clear this memory at once, and checkout asks again. */
  const ttl = date === today ? 2 * 60e3 : 10 * 60e3;
  let gaps = C[ck] && Date.now() - C[ck].t < ttl ? C[ck].g : null;
  if (!gaps) {
    const p = await pub(env);
    gaps = await Promise.all(units.map((u) => gapsFor(p, date, u, dt).catch(() => null)));
    if (!gaps.some((g) => g === null)) { const n = {}; for (const k in C) if (Date.now() - C[k].t < 10 * 60e3) n[k] = C[k]; n[ck] = { t: Date.now(), g: gaps }; await hb.kvSet('gapc', n).catch(() => null); }
  }
  const holds = await hb.list(date);
  const rooms = {};
  units.forEach((u, i) => {
    const P = PRICES[ROOMS[u][1]], starts = [];
    const mine = holds.filter((h) => h.unit === +u || h.unit === MIRROR[u]);
    (gaps[i] || []).forEach(([f, t]) => {
      for (let m = Math.ceil(f / 15) * 15; m + 180 + bufTo(t) <= t; m += 15) {
        if (date === today && m < nowM + 15) continue;
        let room = t - bufTo(t) - m;                               // minutes until the room is needed again
        mine.forEach((h) => { if (h.s < m + room + BUF && h.e + BUF > m) room = h.s >= m ? Math.min(room, h.s - BUF - m) : -1; });
        if (room < 180) continue;
        const eb = m === EB_START, maxH = Math.min(6, Math.floor(room / 60));
        const prices = {};
        for (let hrs = 3; hrs <= maxH; hrs++) prices[hrs] = eb ? r2(P.eb.base + (hrs > 3 ? P.eb.ext[dt][hrs - 4] : 0)) : r2(P[dt].base + (hrs > 3 ? P[dt].ext[hrs - 4] : 0));
        starts.push({ m, eb, maxH, prices });
      }
    });
    rooms[u] = starts;
  });
  return { date, peak, ph: ph.has(date), failed: gaps.every((g) => g === null), rooms };
}

/* ---------- HitPay ---------- */
async function hitpay(env, method, path, form) {
  const r = await fetch(env.HITPAY_API + path, {
    method, headers: { 'X-BUSINESS-API-KEY': env.HITPAY_KEY, 'X-Requested-With': 'XMLHttpRequest', ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('HitPay ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
  return j;
}
const cancelLink = (env, pr) => pr ? hitpay(env, 'DELETE', '/payment-requests/' + pr).catch(() => null) : null;
async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/* ---------- HoldBook: every unpaid hold lives here (one instance, strongly consistent) ---------- */
export class HoldBook extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS holds (ref TEXT PRIMARY KEY, date TEXT, unit INTEGER, s INTEGER, e INTEGER, exp INTEGER,
      pr TEXT, phone TEXT, email TEXT, status TEXT, data TEXT, created INTEGER)`);
  }
  rows(q, ...a) { return [...this.sql.exec(q, ...a)]; }
  /* guest messages front door (/gm): a short cache of each link, edit counts, and a per-visitor rate limit */
  gmInit() {
    if (this.gmReady) return; this.gmReady = true;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS gm (code TEXT PRIMARY KEY, link TEXT, err TEXT, exp INTEGER, edits INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS gmrate (who TEXT, t INTEGER)`);
  }
  gmRate(who, max) {
    this.gmInit(); const now = Date.now();
    this.sql.exec(`DELETE FROM gmrate WHERE t < ? AND who NOT LIKE 'sw:%'`, now - 600e3);
    const n = this.rows(`SELECT COUNT(*) AS n FROM gmrate WHERE who = ?`, who)[0].n;
    if (n >= max) return false;
    this.sql.exec(`INSERT INTO gmrate VALUES (?, ?)`, who, now); return true;
  }
  /* ===== Guest + Round2 TV messages, kept HERE (owner, 1 Nov: off Make) =====
     Same actions, checks and answers as Make's old [BACKEND] GUEST MESSAGE LINKS (scenario 8249444, data store 237603),
     so every page works unchanged: create / get / submit (guest) / list / cancel / move / now / push / r2.
     Records keep Make's shape ({key, data:{room,start,end,status,kind,title,text,from,to,ack,at,until,id,onTv,…}}) and
     codes (guest 8 chars, R2xxxxxx) so cue.round2.sg links keep working. "push" writes the record to the room's TV in
     Firebase. Switch: mode.msgLocal (true = here, false = still Make) – msgRoute picks. */
  msgInit() { if (this.msgReady) return; this.msgReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS msgs (key TEXT PRIMARY KEY, data TEXT, start INTEGER, endt INTEGER)`); }
  msgCount() { this.msgInit(); return this.rows(`SELECT COUNT(*) AS n FROM msgs`)[0].n; }
  msgGet(key) { this.msgInit(); const r = this.rows(`SELECT data FROM msgs WHERE key = ?`, key)[0]; return r ? JSON.parse(r.data) : null; }
  msgPut(key, d) { this.msgInit(); this.sql.exec(`INSERT OR REPLACE INTO msgs VALUES (?, ?, ?, ?)`, key, JSON.stringify(d), +d.start || 0, +d.end || 0); }
  msgImport(list) {   /* copy from Make: keeps whichever copy changed last */
    this.msgInit(); let n = 0;
    for (const x of list || []) { if (!x || !x.key || !x.data) continue; const cur = this.msgGet(x.key); if (cur && +cur.t > +x.data.t) continue; this.msgPut(x.key, x.data); n++; }
    return n;
  }
  async msgRoute(f) {
    if (this.getMode().msgLocal) return JSON.stringify(await this.msgAct(f));
    const r = await fetch(this.env.GM_HOOK_URL || GM_HOOK, { method: 'POST', body: new URLSearchParams(f) }).catch(() => null);
    return r ? r.text() : '{"error":"Make didn’t answer"}';
  }
  async msgAct(f) {
    this.msgInit();
    const env = this.env, now = Date.now(), act = String(f.action || '').trim().toLowerCase(), staffOk = !!env.GM_STAFF && f.staff === env.GM_STAFF;
    const room = String(f.room || '').trim().toLowerCase().replace('maximillion', 'max'), roomOk = ['vale', 'kaeden', 'scarlett', 'bella', 'kai', 'atlas', 'max'].includes(room);
    const start = +f.start || 0, at = +f.at || 0, code = String(f.code || '').trim().toUpperCase();
    const one = (x) => String(x == null ? '' : x).replace(/[\r\n]+/g, ' ').trim();
    const stamp = () => { const d = new Date(now + 8 * 3600e3).toISOString(); return d.slice(5, 7) + d.slice(8, 10) + d.slice(11, 13) + d.slice(14, 16) + d.slice(17, 19); };
    const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const life = (kind) => kind === 'timeup' ? 900e3 : kind === 'wrapup' ? 240e3 : 10800e3;
    const tv = env.TV_KEY ? FB_BASE + env.TV_KEY + '/' : null;
    const offTv = async (d) => {   /* it was sent: take it off the TV if it's still the one showing */
      if (!tv || d.onTv !== 'yes') return;
      const c = await fetch(tv + d.room + '/msg.json').then((x) => x.json()).catch(() => null);
      if (c && c.id === d.id) await fetch(tv + d.room + '/msg.json', { method: 'DELETE' }).catch(() => null);
    };
    if (act === 'create') {
      const err = !staffOk ? 'Wrong staff code.' : !roomOk ? 'Pick a room.' : start <= 0 ? 'Set the booking start.' : start + 10800e3 < now ? 'That booking has already finished.' : 'ok';
      if (err !== 'ok') return { error: err };
      let k; do { k = hex(4); } while (this.msgGet(k));
      this.msgPut(k, { t: now, id: 'g' + k.toLowerCase(), ack: true, end: start + 10800e3, kind: 'birthday', onTv: 'no', room, label: one(f.label).slice(0, 60), start, until: start + 10800e3, status: 'open', created: now });
      return { ok: true, code: k };
    }
    if (act === 'get' || act === 'submit') {
      const d = this.msgGet(code || 'NONE') || {};
      const guestErr = !d.room ? 'This link isn’t valid. Check you copied all of it, or message us.' : d.status === 'cancelled' ? 'This link was cancelled. Please message us.' : +d.end < now ? 'This booking has finished, so the link has closed.' : 'ok';
      if (act === 'get') return guestErr === 'ok' ? { ok: true, now, link: d } : { error: guestErr };
      const locked = d.status === 'approved' && now >= (+d.at || 0);
      const kind = String(f.kind || ''), title = one(f.title), text = one(f.text), to = one(f.to), from = one(f.from);
      const err = guestErr !== 'ok' ? guestErr : locked ? 'Your message is already on the TV. Message us if you need a change.'
        : !GM_KINDS.includes(kind) ? 'Pick an occasion.' : !title ? 'Add a headline.' : title.length > 80 ? 'Keep the headline under 80 characters.' : text.length > 600 ? 'Keep the message under 600 characters.'
        : to.length > 40 || from.length > 40 ? 'Keep the names short.' : (d.retimed && at === +d.at ? false : at < +d.start || at > +d.start + 3600e3) ? 'Pick a time within the first hour of your booking.' : 'ok';
      if (err !== 'ok') return { error: err };
      this.msgPut(code, Object.assign(d, { t: now, at, id: 'g' + code.toLowerCase() + '-' + stamp(), to, from, kind, onTv: 'no', text, title, status: 'approved', approved: now, submitted: now }));
      this.qSet(code, d.room, at, +d.end || at + 10800e3);
      return { ok: true, at };
    }
    if (act === 'r2') {
      const kind = String(f.kind || ''), title = one(f.title), text = one(f.text);
      const err = !staffOk ? 'Wrong staff code.' : !roomOk ? 'Pick a room.' : !['birthday', 'anniversary', 'celebrate', 'note', 'volume', 'wrapup', 'timeup'].includes(kind) ? 'Pick an occasion.'
        : !title ? 'Add a headline.' : title.length > 80 ? 'Keep the headline under 80 characters.' : text.length > 600 ? 'Keep the message under 600 characters.' : at < now - 120e3 ? 'That time has already passed.' : 'ok';
      if (err !== 'ok') return { error: err };
      let k; do { k = 'R2' + hex(3); } while (this.msgGet(k));
      const end = at + life(kind);
      this.msgPut(k, { t: now, at, id: 'q' + k.toLowerCase() + '-' + stamp(), to: one(f.to), ack: f.ack !== 'no', end, from: one(f.from), kind, onTv: 'no', room, text, label: 'Round2', start: at, title, until: end, status: 'approved', created: now, approved: now, submitted: now });
      if (f.label === 'auto') { const d0 = this.msgGet(k); d0.label = 'Auto wrap-up'; this.msgPut(k, d0); }
      this.qSet(k, room, at, end);
      return { ok: true, code: k };
    }
    if (!staffOk) return { error: 'Wrong staff code.' };
    if (act === 'list') {
      this.msgInit();
      const links = this.rows(`SELECT key, data FROM msgs WHERE endt > ? ORDER BY start`, now - 172800e3).map((r) => ({ key: r.key, data: JSON.parse(r.data) }));
      return { ok: true, now, links };
    }
    if (!['cancel', 'move', 'now', 'push', 'retime'].includes(act)) return { error: 'Unknown action.' };
    const d = this.msgGet(code || 'NONE');
    const err = !d || !d.room ? 'No such link.' : act === 'cancel' ? (d.status === 'cancelled' ? 'Already cancelled.' : 'ok') : d.status === 'cancelled' ? 'That link was cancelled.'
      : act === 'move' ? (start <= 0 ? 'Pick the new start time.' : start + 10800e3 < now ? 'That time has already passed.' : !roomOk ? 'Pick a room.' : 'ok')
      : d.status !== 'approved' ? 'The guest hasn’t sent a message yet.' : +d.end < now ? 'That booking has finished.' : 'ok';
    if (err !== 'ok') return { error: err };
    if (act === 'cancel') {
      await offTv(d); this.msgPut(code, Object.assign(d, { t: now, status: 'cancelled' })); this.qDel(code);
      return { ok: true };
    }
    if (act === 'move') {
      const newAt = (+d.at || 0) > 0 ? +d.at + start - +d.start : 0, L = life(d.kind);
      await offTv(d);
      this.msgPut(code, Object.assign(d, { t: now, at: newAt, id: (/^R2/.test(code) ? 'q' : 'g') + code.toLowerCase() + '-' + stamp(), end: start + L, onTv: 'no', room, start, until: start + L }));
      if (d.status === 'approved' && newAt) this.qSet(code, room, newAt, start + L); else this.qDel(code);
      return { ok: true };
    }
    if (act === 'retime') {   /* staff (owner, 9 Nov): change only when the message pops up – the booking stays as it is */
      const e2 = at <= 0 ? 'Pick the new pop-up time.' : at < now - 120e3 ? 'That time has already passed.' : at >= +d.end ? 'That’s after the booking ends.' : 'ok';
      if (e2 !== 'ok') return { error: e2 };
      await offTv(d);
      this.msgPut(code, Object.assign(d, { t: now, at, id: (/^R2/.test(code) ? 'q' : 'g') + code.toLowerCase() + '-' + stamp(), onTv: 'no', retimed: now }));
      this.qSet(code, d.room, Math.max(at, now), +d.end);   /* the message timer sends it then (a time now = within the minute) */
      return { ok: true, at };
    }
    if (act === 'now') {
      this.msgPut(code, Object.assign(d, { t: now, at: now, id: (/^R2/.test(code) ? 'q' : 'g') + code.toLowerCase() + '-' + stamp(), onTv: 'no' }));
      return this.msgPush(code);
    }
    return this.msgPush(code);
  }
  /* send one message to its room's TV. A message already on the TV with an earlier time goes first (answer "after":
     the queue tries again then); one with a later time is put back in the queue (it goes again at its own time). */
  async msgPush(code) {
    const env = this.env, now = Date.now(), d = this.msgGet(code); if (!d || !env.TV_KEY) return { error: 'No such link.' };
    const url = FB_BASE + env.TV_KEY + '/' + d.room + '/msg.json';
    const c = await fetch(url).then((x) => x.json()).catch(() => null);
    const wait = c && +c.until > now && c.id !== d.id && +c.at <= +d.at ? Math.max(+c.at + 60e3, +d.at - 60e3) - now : 0;
    if (wait > 0) return { ok: true, after: +c.at, retry: now + wait };
    const ok = await fetch(url, { method: 'PUT', body: JSON.stringify(d) }).then((x) => x.ok).catch(() => false);
    if (!ok) return { error: 'The TV database didn’t take it.' };
    this.msgPut(code, Object.assign(d, { onTv: 'yes', pushed: now }));
    if (c && +c.at > now && c.id !== d.id && /^[gq]/.test(String(c.id || ''))) {   /* a later message was waiting on the TV: back in the queue */
      const bk = String(c.id).slice(1, 9).toUpperCase(), b = this.msgGet(bk);   /* ids: g<code>-… / q<r2code>-… */
      if (b) this.msgPut(bk, Object.assign(b, { onTv: 'no' }));
    }
    return { ok: true };
  }
  /* staff phones signed up for push alerts (/push/*) */
  pushInit() { if (this.pushReady) return; this.pushReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS push (id TEXT PRIMARY KEY, sub TEXT, kinds TEXT, label TEXT, t INTEGER, last TEXT)`); }
  pushSet(id, sub, kinds, label) { this.pushInit(); this.sql.exec(`INSERT OR REPLACE INTO push VALUES (?, ?, ?, ?, ?, NULL)`, id, sub, kinds, label, Date.now()); const D = this.kvGet('pushDropped'); if (D && D[id]) { delete D[id]; this.kvSet('pushDropped', D); } }
  /* 14 Nov (owner: yes): a sign-up that has shown nothing for a week is dropped – an old sign-up left behind when the app was
     re-added (Apple keeps accepting alerts for it, so it never goes "gone" by itself). A phone counts as alive from the day it
     signed up or last saved its choices, and every time it reports showing any alert, the test alert included (`pshown`, kept
     from `pseen`, which only holds the last 300 alerts). Nothing is dropped unless ANOTHER phone reported in the last 2 days –
     so a quiet week, or the reporting itself breaking, can't empty the list. The dropped sign-up's choices are kept 60 days
     (`pushDropped`): if that phone opens the control centre again it is signed up again by itself (/push/state → dropped). */
  /* 14 Nov 5:35pm: a phone on the declarative trial is shown its alerts by the iPhone itself – the background worker isn't
     started, so it never reports (owner: 4 of 4 on time, one copy, none reported). Such a phone is never dropped for silence. */
  async pushPrune() {
    const DC = await declInfo(this.env).catch(() => null), quiet = (id) => !!DC && (DC.all || DC.ids.includes(id));
    this.pushInit(); const now = Date.now(), WEEK = 7 * 86400e3, seen = this.kvGet('pseen') || {}, shown = this.kvGet('pshown') || {}; let ch = false;
    for (const a in seen) for (const k in seen[a]) if (+seen[a][k] > (shown[k] || 0)) { shown[k] = +seen[a][k]; ch = true; }
    const rows = this.rows(`SELECT id, kinds, label, t FROM push`), sid = (r) => String(r.id).slice(0, 6), out = [];
    for (const k in shown) if (!rows.some((r) => sid(r) === k) && shown[k] < now - 60 * 86400e3) { delete shown[k]; ch = true; }
    if (ch) this.kvSet('pshown', shown);
    const D = this.kvGet('pushDropped') || {}; let dch = false;
    for (const k in D) if (D[k].t < now - 60 * 86400e3) { delete D[k]; dch = true; }
    for (const r of rows) {
      if (quiet(sid(r)) || Math.max(+r.t || 0, shown[sid(r)] || 0) > now - WEEK) continue;
      if (!rows.some((o) => o.id !== r.id && (shown[sid(o)] || 0) > now - 2 * 86400e3)) continue;
      this.sql.exec(`DELETE FROM push WHERE id = ?`, r.id);
      D[r.id] = { t: now, kinds: r.kinds, label: r.label, since: r.t, shown: shown[sid(r)] || 0 }; dch = true; out.push(sid(r) + ' ' + (r.label || ''));
    }
    if (dch) this.kvSet('pushDropped', D);
    if (out.length) console.log('[push] dropped after a week with nothing shown: ' + out.join(', '));
    return { dropped: out };
  }
  pushDropped(id) { const D = this.kvGet('pushDropped') || {}; if (!id) return Object.keys(D).map((k) => ({ id: k.slice(0, 6), label: D[k].label, t: D[k].t, since: D[k].since, shown: D[k].shown })); const d = D[id]; return d ? { t: d.t, kinds: JSON.parse(d.kinds || '[]') } : null; }
  pushDel(id) { this.pushInit(); this.sql.exec(`DELETE FROM push WHERE id = ?`, id); }
  pushGet(id) { this.pushInit(); const r = this.rows(`SELECT * FROM push WHERE id = ?`, id)[0]; return r ? { id: r.id, sub: JSON.parse(r.sub), kinds: JSON.parse(r.kinds), label: r.label, last: r.last } : null; }
  pushList(kind) { this.pushInit(); return this.rows(`SELECT * FROM push`).map((r) => ({ id: r.id, sub: JSON.parse(r.sub), kinds: JSON.parse(r.kinds) })).filter((r) => !kind || r.kinds.includes(kind)); }
  pushResult(id, res) { this.pushInit(); if (res === 'gone') this.sql.exec(`DELETE FROM push WHERE id = ?`, id); else this.sql.exec(`UPDATE push SET last = ? WHERE id = ?`, JSON.stringify({ t: Date.now(), r: res }), id); }
  holdByBid(bid) { const r = this.rows(`SELECT ref, data FROM holds WHERE status = 'paid' AND CAST(json_extract(data, '$.done.bookingId') AS TEXT) = ? LIMIT 1`, String(bid))[0]; if (!r) return null; const d = JSON.parse(r.data); return { total: d.q && d.q.total, pay: d.pay, ref: r.ref || '', email: d.email || '', msg: d.msg ? { kind: d.msg.kind, title: d.msg.title } : null }; }
  soonMark(k) { this.pushInit(); this.sql.exec(`CREATE TABLE IF NOT EXISTS soon (k TEXT PRIMARY KEY, t INTEGER)`); this.sql.exec(`DELETE FROM soon WHERE t < ?`, Date.now() - 3 * 86400e3);
    if (this.rows(`SELECT 1 FROM soon WHERE k = ?`, k).length) return false; this.sql.exec(`INSERT INTO soon VALUES (?, ?)`, k, Date.now()); return true; }
  /* each booking's last alerted room + times, so "Booking changed" can say "was … now …" */
  bkInit() { if (this.bkReady) return; this.bkReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS bkseen (bid TEXT PRIMARY KEY, unit INTEGER, s INTEGER, e INTEGER, t INTEGER)`); }
  bkGet(bid) { this.bkInit(); const r = this.rows(`SELECT * FROM bkseen WHERE bid = ?`, bid)[0]; return r ? { unit: r.unit, s: r.s, e: r.e } : null; }
  bkPut(bid, x) { this.bkInit(); this.sql.exec(`DELETE FROM bkseen WHERE t < ?`, Date.now() - 200 * 86400e3); this.sql.exec(`INSERT OR REPLACE INTO bkseen VALUES (?, ?, ?, ?, ?)`, bid, x.unit, x.s, x.e, Date.now()); }
  bkDel(bid) { this.bkInit(); this.sql.exec(`DELETE FROM bkseen WHERE bid = ?`, bid); }
  /* every real booking's guest (last 8 digits of the phone, email) – first-timer or returning (owner, 6 Nov). Online bookings
     make a new SimplyBook contact each time, so the contact can't tell; phone or email can. */
  vInit() { if (this.vReady) return; this.vReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS visits (bid TEXT PRIMARY KEY, s INTEGER, p TEXT, e TEXT)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS visits_p ON visits(p)`); this.sql.exec(`CREATE INDEX IF NOT EXISTS visits_e ON visits(e)`); }
  vPut(rows) { this.vInit(); for (const r of rows) this.sql.exec(`INSERT OR REPLACE INTO visits VALUES (?, ?, ?, ?)`, String(r.bid), +r.s, r.p || '', r.e || ''); return rows.length; }
  vDel(bid) { this.vInit(); this.sql.exec(`DELETE FROM visits WHERE bid = ?`, String(bid)); }
  /* earlier visits = other bookings by the same phone or email on an earlier day (two rooms one night = one visit) */
  vBefore(bid, s, p, e) {
    this.vInit(); const day = Math.floor((s + 8 * 3600e3) / 86400e3);
    const r = this.rows(`SELECT COUNT(DISTINCT (s + 28800000) / 86400000) AS n, MAX(s) AS last FROM visits WHERE bid != ? AND (s + 28800000) / 86400000 < ? AND ((? != '' AND p = ?) OR (? != '' AND e = ?))`, String(bid), day, p, p, e, e)[0];
    return { n: r.n || 0, last: r.last || 0, all: this.rows(`SELECT COUNT(*) AS n FROM visits`)[0].n };
  }
  /* auto wrap-up (no Make): the engine's own schedule of "About 10 minutes to go" / "That's a wrap!" per session,
     written straight to the room's TV (Firebase) by the alarm, like the 5-minute reminder */
  autoInit() { if (this.autoReady) return; this.autoReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS autoq (key TEXT, kind TEXT, room TEXT, day TEXT, at INTEGER, gend INTEGER, sent INTEGER DEFAULT 0, PRIMARY KEY (key, kind))`);
    try { this.sql.exec(`ALTER TABLE autoq ADD COLUMN code TEXT`); } catch (e) {} }
  /* since 2 Nov (owner: "where can we see they acknowledge"): each auto message is a Round2 message (R2… code, label
     "Auto wrap-up") sent by the normal message timer, so Round2 messages shows it coming up / on screen / OK'd / history.
     sent = 3 marks those rows (the old direct-to-TV path below only sends sent = 0 rows). */
  autoPut(key, kind, room, day, at, gend, code) { this.autoInit(); this.sql.exec(`INSERT OR REPLACE INTO autoq (key, kind, room, day, at, gend, sent, code) VALUES (?, ?, ?, ?, ?, ?, 3, ?)`, key, kind, room, day, at, gend, code); this.arm(); }
  async autoUndo(where, ...args) {   /* cancel its Round2 messages still to come, then forget them */
    this.autoInit(); const now = Date.now();
    for (const r of this.rows(`SELECT * FROM autoq WHERE ` + where + ` AND code IS NOT NULL AND at > ?`, ...args, now)) await this.msgRoute({ staff: this.env.GM_STAFF, action: 'cancel', code: r.code }).catch(() => null);
    this.sql.exec(`DELETE FROM autoq WHERE ` + where + ` AND (sent = 0 OR (code IS NOT NULL AND at > ?))`, ...args, now);
    this.gmDrop('__LIST__'); this.arm();
  }
  autoAll() { this.autoInit(); this.sql.exec(`DELETE FROM autoq WHERE gend < ?`, Date.now() - 2 * 86400e3); return this.rows(`SELECT * FROM autoq`); }
  autoSet(key, kind, room, day, at, gend) { this.autoInit(); this.sql.exec(`INSERT INTO autoq VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT (key, kind) DO UPDATE SET room = excluded.room, day = excluded.day, at = excluded.at, gend = excluded.gend, sent = CASE WHEN autoq.at = excluded.at THEN autoq.sent ELSE 0 END`, key, kind, room, day, at, gend); this.arm(); }
  async autoDel(key) { await this.autoUndo('key = ?', key); }
  async autoClear() { await this.autoUndo('1 = 1'); }   /* switch off: everything it scheduled goes */
  async autoSend() {
    this.autoInit(); const env = this.env, now = Date.now(); if (!env.TV_KEY) return;
    for (const r of this.rows(`SELECT * FROM autoq WHERE sent = 0 AND at <= ?`, now + 5000)) {
      if (now - r.at > 10 * 60e3) { this.sql.exec(`UPDATE autoq SET sent = 2 WHERE key = ? AND kind = ?`, r.key, r.kind); continue; }   /* far too late (engine asleep): skip */
      const base = FB_BASE + env.TV_KEY + '/' + r.room;
      const [c, k] = await Promise.all([fetch(base + '/msg.json').then((x) => x.json()).catch(() => null), fetch(base + '/msgAck.json').then((x) => x.json()).catch(() => null)]);
      this.ackNote(r.room, k);
      /* never push a guest's message off the TV before they've pressed OK: wait, checked every minute */
      if (c && /^g/.test(String(c.id || '')) && c.ack !== false && +c.until > now && +c.at <= now + 60e3 && !(k && k.id === c.id)) { this.sql.exec(`UPDATE autoq SET at = ? WHERE key = ? AND kind = ?`, now + 60e3, r.key, r.kind); continue; }
      const T = R2_TXT[r.kind], m = { id: 'A' + r.kind[0] + now.toString(36), kind: r.kind, title: T.title, text: T.text, from: 'The Round2 team', to: '', ack: true, at: now,
        until: r.kind === 'wrapup' ? now + 4 * 60e3 : r.gend + 15 * 60e3, t: { '.sv': 'timestamp' } };
      const ok = await fetch(base + '/msg.json', { method: 'PUT', body: JSON.stringify(m) }).then((x) => x.ok).catch(() => false);
      this.sql.exec(`UPDATE autoq SET sent = ? WHERE key = ? AND kind = ?`, ok ? 1 : 0, r.key, r.kind);
      if (!ok) this.sql.exec(`UPDATE autoq SET at = ? WHERE key = ? AND kind = ?`, now + 60e3, r.key, r.kind);
      else if (r.kind === 'wrapup') this.nudgeAdd(r.room, now);   /* the 5-minute reminder if nobody presses OK */
      this.fLog({ a: ok ? 'auto ' + r.kind : 'auto ' + r.kind + ' failed', room: r.room });
    }
  }
  autoLock(on) { this.qInit(); const now = Date.now(), r = this.rows(`SELECT v FROM kv WHERE k = 'autoLock'`)[0]; if (on) { if (r && now - +JSON.parse(r.v) < 90e3) return false; this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('autoLock', ?)`, String(now)); return true; } this.sql.exec(`DELETE FROM kv WHERE k = 'autoLock'`); return true; }
  sbAdd(n, by) { this.qInit(); const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), k = 'sbn:' + day; this.kvSet(k, (this.kvGet(k) || 0) + n);   /* day-ok: SimplyBook's limit is per calendar day */
    if (by) { const kb = 'sbb:' + day, m = this.kvGet(kb) || {}; for (const x in by) if (m[x] || Object.keys(m).length < 120) m[x] = (m[x] || 0) + by[x]; this.kvSet(kb, m);
      const old = 'sbb:' + new Date(Date.now() + 8 * 3600e3 - 3 * 86400e3).toISOString().slice(0, 10); this.sql.exec(`DELETE FROM kv WHERE k = ?`, old); } }
  /* recent moves (owner, 13 Nov 2am: a paid guest move never ran and nobody knew) – for the sweep and staff */
  /* MOVE HOLDS (owner, 14 Nov): while a guest pays for a move, the new slot is held like a new booking's – 10 min, in kv
     `mvholds` [{ref, bid, date, unit, units, s, e, exp, notes}]. clash()/list() count them, so nobody can book or move into
     it; the guest's own booking never conflicts (it isn't a hold). One hold per booking: a new try drops the old one. */
  mvHoldsAll() { return this.kvGet('mvholds') || []; }
  mvHoldAdd(h) {
    const all = this.mvHoldsAll().filter((x) => x.exp > Date.now() - 6 * 3600e3), old = all.filter((x) => x.bid === h.bid);
    this.kvSet('mvholds', all.filter((x) => x.bid !== h.bid));
    if (this.clash(h.date, h.units, h.s, h.e)) return { ok: false, old };
    this.kvSet('mvholds', this.mvHoldsAll().concat([h])); this.arm(); return { ok: true, old };   /* the hold timer lifts it at exactly 10 min */
  }
  mvHoldNotes(ref, ids) { this.kvSet('mvholds', this.mvHoldsAll().map((x) => x.ref === ref ? Object.assign(x, { notes: ids }) : x)); }
  mvHoldDrop(ref) { this.kvSet('mvholds', this.mvHoldsAll().filter((x) => x.ref !== ref)); }
  mvRecent(since) { this.qInit(); return this.rows(`SELECT k, v FROM kv WHERE k LIKE 'mv:MV%'`).map((r) => JSON.parse(r.v)).filter((m) => m && m.t >= since).sort((a, b) => b.t - a.t).slice(0, 60); }
  kvGet(k) { this.qInit(); const r = this.rows(`SELECT v FROM kv WHERE k = ?`, k)[0]; return r ? JSON.parse(r.v) : null; }
  kvSet(k, v) { this.qInit(); this.sql.exec(`INSERT OR REPLACE INTO kv VALUES (?, ?)`, k, JSON.stringify(v)); }
  /* several reads (and writes first) in ONE call – each call from the worker counts against Cloudflare's free 100,000 a day (17 Nov) */
  kvMany(keys, sets) { this.qInit(); for (const [k, v] of sets || []) this.kvSet(k, v); const o = {}; for (const k of keys || []) o[k] = this.kvGet(k); return o; }
  /* one worker at a time on a key (no await between the look and the write, so two SimplyBook callbacks can't both win) */
  /* a short lock in kv (was also called claim() – the holds claim(ref) further down silently replaced it, so every lock said
     "busy": moves and Vale/Atlas blocks never ran. Found 13 Nov 2am.) */
  lock(k, ms) { this.qInit(); const r = this.rows(`SELECT v FROM kv WHERE k = ?`, k)[0], now = Date.now(); if (r && JSON.parse(r.v) > now) return false; this.sql.exec(`INSERT OR REPLACE INTO kv VALUES (?, ?)`, k, JSON.stringify(now + ms)); return true; }
  /* every phone alert, with what it was about (owner, 5 Nov: tapping an alert opens its own page in the control centre).
     The control centre lists the last 24 hours; kept 3 days so a notification tapped late still opens. Newest first, at most 400. */
  alogAdd(e) { const L = (this.kvGet('alog') || []).filter((x) => x.t > Date.now() - 3 * 86400e3); L.unshift(e); this.kvSet('alog', L.slice(0, 400)); }
  alogList() { return this.kvGet('alog') || []; }
  /* when to look again at alerts no phone has reported showing (pushRetry) – the earliest asked time wins */
  pushChk(t) { const c = +this.kvGet('pushchk') || 0; if (!c || t < c) this.kvSet('pushchk', +t); this.arm(); }
  /* alerts are sent from in here, so each has its own allowance of outside requests (see pushAll) */
  async pushRun(kind, msg) { return pushAllHere(this.env, kind, msg, this); }
  async pushRetryRun() { return pushRetry(this.env, this); }
  /* every OK a TV reports, kept per message (owner, 4 Nov): each TV only holds its LATEST OK (/msgAck), so a later OK
     made the control centre show an earlier message as "ended without OK" (Niv's birthday message, OK'd 7:28pm) */
  ackNote(room, k) {
    if (!k || !k.id || !k.t) return;
    const m = this.kvGet('acks') || {}; if (m[k.id] && m[k.id].t === k.t) return;
    m[k.id] = { t: k.t, room }; const ids = Object.keys(m); if (ids.length > 400) ids.sort((a, b) => m[a].t - m[b].t).slice(0, ids.length - 400).forEach((x) => delete m[x]);
    this.kvSet('acks', m);
  }
  pushCount() { this.pushInit(); return this.rows(`SELECT COUNT(*) AS n FROM push`)[0].n; }
  gmGet(code) { this.gmInit(); const r = this.rows(`SELECT * FROM gm WHERE code = ?`, code)[0]; return r ? { link: r.link ? JSON.parse(r.link) : null, err: r.err, exp: r.exp, edits: r.edits } : null; }
  gmPut(code, link, err, ttl) {
    this.gmInit(); const o = this.gmGet(code);
    this.sql.exec(`INSERT OR REPLACE INTO gm VALUES (?, ?, ?, ?, ?)`, code, link ? JSON.stringify(link) : null, err || null, Date.now() + ttl, o ? o.edits : 0);
  }
  gmEdit(code) { this.gmInit(); this.sql.exec(`UPDATE gm SET edits = edits + 1 WHERE code = ?`, code); }
  gmDrop(code) { this.gmInit(); this.sql.exec(`UPDATE gm SET exp = 0 WHERE code = ?`, code); }
  /* ---- message timer (replaces Make's [BACKEND] GUEST MESSAGE TIMER): each queued message (guest or Round2) with its
     show time; the alarm sends it to its TV ("push") a minute before. Rebuilt from Make's list whenever the engine reads
     it, and at least once a day. docs/guest-messages.md "Timer". */
  qInit() {
    if (this.qReady) return; this.qReady = true;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS gmq (code TEXT PRIMARY KEY, room TEXT, at INTEGER, endt INTEGER, pushed INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`);
  }
  qSet(code, room, at, endt) {
    this.qInit();
    this.sql.exec(`INSERT OR REPLACE INTO gmq VALUES (?, ?, ?, ?, 0)`, code, room || '', +at, +endt || +at + 3 * 3600e3);
    this.arm();
  }
  qDel(code) { this.qInit(); this.sql.exec(`DELETE FROM gmq WHERE code = ?`, code); }
  /* the whole queue from Make's list: approved, not on the TV yet, not finished */
  qSync(links) {
    this.qInit(); const now = Date.now();
    this.sql.exec(`DELETE FROM gmq`);
    for (const x of links || []) {
      const d = x.data || {};
      if (d.status === 'approved' && d.onTv !== 'yes' && +d.end > now && +d.at) this.sql.exec(`INSERT OR REPLACE INTO gmq VALUES (?, ?, ?, ?, 0)`, x.key, d.room || '', +d.at, +d.end);
    }
    this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('synced', ?)`, String(now));
    this.lSync(links);
    this.arm();
    return this.rows(`SELECT COUNT(*) AS n FROM gmq`)[0].n;
  }
  qList() { this.qInit(); return this.rows(`SELECT * FROM gmq ORDER BY at`); }
  /* "Show again at…" (staff page): at that time the engine asks Make to send the message to the TV again ("now") */
  laterInit() { this.qInit(); if (this.laterReady) return; this.laterReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS later (code TEXT PRIMARY KEY, at INTEGER)`); }
  laterSet(code, at) { this.laterInit(); this.sql.exec(`INSERT OR REPLACE INTO later VALUES (?, ?)`, code, +at); this.arm(); }
  laterDel(code) { this.laterInit(); this.sql.exec(`DELETE FROM later WHERE code = ?`, code); }
  laterList() { this.laterInit(); return this.rows(`SELECT * FROM later ORDER BY at`); }
  /* ---- messages follow their booking (docs/guest-messages.md "Follows the booking"): every open guest link with its room
     and start, and the SimplyBook booking it belongs to (bid = the booking in that room starting at exactly that time).
     Every 10 min, and just before a message goes to its TV, the engine looks at SimplyBook: booking moved (time or room)
     → the link moves with it; booking cancelled → the link is cancelled (or, if the same guest has exactly one other
     upcoming booking, i.e. cancel-and-rebook, it moves there). Staff moving a link by hand unbinds it, so the engine
     never fights a manual change; it binds again only if a booking starts exactly at the new room + time. */
  lInit() {
    this.qInit(); if (this.lReady) return; this.lReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS gml (code TEXT PRIMARY KEY, room TEXT, start INTEGER, endt INTEGER, bid TEXT, cid TEXT)`);
    try { this.sql.exec(`ALTER TABLE gml ADD COLUMN cr INTEGER`); } catch (e) {}   /* when the link was made */
    /* paired at creation (owner, 2 Nov): nid = the SimplyBook NOTE it belongs to (WhatsApp / late-session guests), pin = 1 →
       never guessed from old cancelled bookings, miss = when its note was first found gone (cancelled on the 2nd look) */
    for (const c of ['nid TEXT', 'pin INTEGER', 'miss INTEGER', 'warn INTEGER']) { try { this.sql.exec(`ALTER TABLE gml ADD COLUMN ` + c); } catch (e) {} }
    if (!this.rows(`SELECT 1 FROM kv WHERE k = 'fv2'`).length) { this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('fv2', '1')`); this.fSoon(); }
  }
  /* run the follow check about a minute from now (new link learned) */
  fSoon() { this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('followed', ?)`, String(Date.now() - FOLLOW_MS + 60e3)); }
  lSet(code, room, start, endt, bid) { this.lInit(); if (!this.rows(`SELECT 1 FROM gml WHERE code = ?`, code).length) this.sql.exec(`INSERT INTO gml (code, room, start, endt, bid, cid, cr, pin) VALUES (?, ?, ?, ?, ?, NULL, ?, 1)`, code, room || '', +start, +endt, bid ? String(bid) : null, Date.now()); this.arm(); }
  /* Make a guest link: tie it to the booking or note staff picked (or nothing yet: it waits for one at that room + time) */
  lPair(code, room, start, endt, p) {
    this.lInit(); this.sql.exec(`INSERT OR REPLACE INTO gml (code, room, start, endt, bid, cid, cr, nid, pin, miss) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)`,
      code, room || '', +start, +endt, p.bid || null, p.cid || null, Date.now(), p.nid || null); this.arm();
  }
  lGet(code) { this.lInit(); return this.rows(`SELECT * FROM gml WHERE code = ?`, code)[0] || null; }
  /* Late session made a note: a waiting link for exactly that room + arrival is tied to it on the spot (no 10-min wait) */
  lTieWaiting(room, start, nid) {
    this.lInit(); const w = `room = ? AND start = ? AND bid IS NULL AND nid IS NULL AND pin = 1`;
    const n = this.rows(`SELECT COUNT(*) AS n FROM gml WHERE ` + w, room, +start)[0].n;
    if (n) { this.sql.exec(`UPDATE gml SET nid = ?, miss = NULL WHERE ` + w, String(nid), room, +start); this.fLog({ a: 'tied to note', nid: String(nid), room, start: +start, by: 'Late session' }); }
    return n;
  }
  /* heads-up (owner, 2 Nov): still waiting 3 h before its start, made over 20 min ago, not warned yet → warn once */
  lWarnDue() {
    this.lInit(); const now = Date.now();
    const R = this.rows(`SELECT * FROM gml WHERE bid IS NULL AND nid IS NULL AND pin = 1 AND warn IS NULL AND start > ? AND start <= ? AND cr <= ?`, now, now + 3 * 3600e3, now - 20 * 60e3);
    for (const r of R) this.sql.exec(`UPDATE gml SET warn = ? WHERE code = ?`, now, r.code);
    return R;
  }
  /* our own systems swapped a note for a new one (Late session › Change): its links go with it */
  lRenote(oldId, newId) { this.lInit(); this.sql.exec(`UPDATE gml SET nid = ?, miss = NULL WHERE nid = ?`, String(newId), String(oldId)); }
  /* every 10 min (cron): notes don't tell the engine when they change, so links tied to a note (or waiting) get looked at */
  async fNotes() {
    this.lInit(); const now = Date.now();
    if (!this.rows(`SELECT 1 FROM gml WHERE endt > ? AND start > ? AND (nid IS NOT NULL OR (bid IS NULL AND pin = 1))`, now, now - 30 * 60e3).length) return { links: 0 };
    return this.follow(false).catch((e) => this.fLog({ a: 'error', why: String(e.message || e).slice(0, 80) }));
  }
  lSync(links) {
    this.lInit(); const now = Date.now(), keep = new Set();
    for (const x of links || []) {
      const d = x.data || {};
      if (!x.key || /^R2/.test(x.key) || d.status === 'cancelled' || !(+d.end > now) || !(+d.start)) continue;
      keep.add(x.key);
      const o = this.rows(`SELECT * FROM gml WHERE code = ?`, x.key)[0];
      if (!o) { this.sql.exec(`INSERT INTO gml (code, room, start, endt, bid, cid, cr) VALUES (?, ?, ?, ?, NULL, NULL, ?)`, x.key, d.room || '', +d.start, +d.end, +d.created || Date.now()); this.fSoon(); }
      else if (o.room !== (d.room || '') || +o.start !== +d.start) this.sql.exec(`UPDATE gml SET room = ?, start = ?, endt = ?, bid = NULL, cid = NULL, nid = NULL, miss = NULL WHERE code = ?`, d.room || '', +d.start, +d.end, x.key);
    }
    for (const r of this.rows(`SELECT code FROM gml`)) if (!keep.has(r.code)) this.sql.exec(`DELETE FROM gml WHERE code = ?`, r.code);
  }
  lList() { this.lInit(); return this.rows(`SELECT * FROM gml ORDER BY start`); }
  fLog(e) {
    this.lInit(); const r = this.rows(`SELECT v FROM kv WHERE k = 'follow'`)[0], l = r ? JSON.parse(r.v) : [];
    l.unshift(Object.assign({ t: Date.now() }, e)); this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('follow', ?)`, JSON.stringify(l.slice(0, 30)));
  }
  fStat() { this.lInit(); this.arm(); const now = Date.now(), L = this.rows(`SELECT bid FROM gml WHERE endt > ?`, now); return { links: L.length, bound: L.filter((x) => x.bid).length, last: +((this.rows(`SELECT v FROM kv WHERE k = 'followed'`)[0] || {}).v || 0), log: this.fLogGet().slice(0, 5).map((x) => ({ t: x.t, a: x.a, room: x.room, why: x.why })) }; }
  fLogGet() { this.lInit(); const r = this.rows(`SELECT v FROM kv WHERE k = 'follow'`)[0]; return r ? JSON.parse(r.v) : []; }
  async follow(dry) {
    this.lInit(); const env = this.env, now = Date.now();
    if (!dry) this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('followed', ?)`, String(now));
    this.sql.exec(`DELETE FROM gml WHERE endt < ?`, now);
    const L = this.rows(`SELECT * FROM gml WHERE start > ? ORDER BY start`, now - 30 * 60e3);
    if (!L.length || !env.SB_USER || !env.GM_STAFF) return { links: 0 };
    const a = await admin(env), UNIT = {}; for (const u in GM_ROOM) UNIT[GM_ROOM[u]] = +u;
    const sgMs = (t) => { const m = String(t || '').match(/(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - 8 * 3600e3 : 0; };
    const day = new Date(now + 8 * 3600e3).toISOString().slice(0, 10), rng = { date_from: addDays(day, -1), date_to: addDays(day, 120) };
    let raw0 = null;
    const get = async (type) => Object.values((await a('getBookings', [Object.assign({ booking_type: type }, rng)])) || {})
      .map((b) => { if (!raw0) raw0 = b; return b; }).map((b) => ({ id: String(b.id), unit: +b.unit_id, start: sgMs(b.start_date || b.start_date_time), cid: String(b.client_id || ''), made: sgMs(b.record_date) })).filter((b) => b.id && b.start);
    const live = await get('non_cancelled');
    const seen = { n: live.length, fields: raw0 ? Object.keys(raw0).slice(0, 40) : [], sample: raw0 ? { start_date: raw0.start_date, unit_id: raw0.unit_id } : null };
    if (!live.length) return { links: L.length, seen, error: 'SimplyBook gave no bookings – nothing changed' };
    /* SimplyBook notes (paired by their id, which stays the same when a note is edited, stretched or dragged) */
    let s2 = null; const nCache = new Map();
    const nMap = (n) => ({ id: String(n.id), unit: +n.provider_id, s: sgMs(n.start_date_time), e: sgMs(n.end_date_time), tb: !!n.time_blocked, txt: String(n.note || '') });
    const notesFor = async (d) => {
      if (!nCache.has(d)) { s2 = s2 || await sb2(env); const nt = await s2('GET', '/admin/calendar-notes?filter[date_from]=' + addDays(d, -1) + '&filter[date_to]=' + addDays(d, 1) + '&on_page=200'); nCache.set(d, ((nt && nt.data) || []).map(nMap)); }
      return nCache.get(d);
    };
    const noteById = async (id, d) => {   /* the note, null = gone, 'unknown' = couldn't tell (leave the link alone) */
      const n = (await notesFor(d)).find((x) => x.id === id); if (n) return n;
      try { const j = await s2('GET', '/admin/calendar-notes/' + id); const x = j && (j.data && j.data.id ? j.data : j); if (x && x.id) return nMap(x); }
      catch (e) { if (/ 404:/.test(String(e.message || e))) return null; }
      for (let p = 1; p <= 6; p++) {   /* moved to another date: look further ahead */
        const nt = await s2('GET', '/admin/calendar-notes?filter[date_from]=' + addDays(day, -1) + '&filter[date_to]=' + addDays(day, 120) + '&on_page=200&page=' + p);
        const P = (nt && nt.data) || [], f = P.find((x) => String(x.id) === id); if (f) return nMap(f);
        if (P.length < 200) return null;
      }
      return 'unknown';
    };
    const slotNotes = async (l) => (await notesFor(sgDay(+l.start))).filter((n) => n.tb && n.unit === UNIT[l.room] && n.s === +l.start && !SYS_RE.test(n.txt) && !EXT_RE.test(n.txt) && n.e - n.s <= 12 * 3600e3);
    let gone = null; const acts = [], bound = new Set(L.map((l) => l.bid).filter(Boolean));
    for (const l of L) {
      if (l.nid) {   /* tied to a note: follow it; deleted → cancelled, but only when it's still gone on a second look */
        let n; try { n = await noteById(l.nid, sgDay(+l.start)); } catch (e) { n = 'unknown'; }
        if (n === 'unknown') { acts.push({ code: l.code, a: 'lost', nid: l.nid }); continue; }
        if (!n) {
          if (!l.miss) acts.push({ code: l.code, a: 'miss', nid: l.nid });
          else if (now - l.miss >= 45e3) acts.push({ code: l.code, a: 'cancel', why: 'its note was deleted', nid: l.nid, room: l.room, from: +l.start });
          continue;
        }
        if (l.miss) acts.push({ code: l.code, a: 'found', nid: l.nid });
        if (!GM_ROOM[n.unit]) { acts.push({ code: l.code, a: 'skip', why: 'room ' + n.unit }); continue; }
        if (n.unit !== UNIT[l.room] || n.s !== +l.start) acts.push({ code: l.code, a: 'nmove', nid: n.id, room: GM_ROOM[n.unit], start: n.s, fromRoom: l.room, from: +l.start });
        continue;
      }
      if (!l.bid) {
        const m = live.filter((b) => b.unit === UNIT[l.room] && b.start === +l.start);
        /* waiting (made with nothing in that slot): ties to whatever lands exactly there – a booking, else a note; never cancelled */
        if (l.pin) {
          if (m.length === 1) { acts.push({ code: l.code, a: 'bind', bid: m[0].id }); if (!dry) this.sql.exec(`UPDATE gml SET bid = ?, cid = ? WHERE code = ?`, m[0].id, m[0].cid, l.code); bound.add(m[0].id); }
          else if (!m.length) { const ns = await slotNotes(l).catch(() => []); if (ns.length === 1) acts.push({ code: l.code, a: 'nbind', nid: ns[0].id }); }
          continue;
        }
        /* older links: a guest on a note in that slot wins over an old cancelled booking (the WhatsApp catch, 2 Nov) */
        if (!m.length) { const ns = await slotNotes(l).catch(() => null); if (ns && ns.length === 1) { acts.push({ code: l.code, a: 'nbind', nid: ns[0].id }); continue; } if (!ns) continue; }
        /* a different guest took the same room + time: the link was made for a booking that is now cancelled (made before the
           link), while the live one was made after the link → the message isn't theirs, cancel it instead of tying it */
        if (m.length === 1 && l.cr && m[0].made > +l.cr) {
          gone = gone || await get('cancelled').catch(() => []);
          if (gone.some((x) => x.unit === UNIT[l.room] && x.start === +l.start && x.made && x.made <= +l.cr)) { acts.push({ code: l.code, a: 'cancel', why: 'its booking was cancelled; another guest has the slot now', room: l.room, from: +l.start }); continue; }
        }
        if (m.length === 1) { acts.push({ code: l.code, a: 'bind', bid: m[0].id }); if (!dry) this.sql.exec(`UPDATE gml SET bid = ?, cid = ? WHERE code = ?`, m[0].id, m[0].cid, l.code); bound.add(m[0].id); }
        else if (!m.length) {   /* its booking was cancelled before the engine could tie them together */
          gone = gone || await get('cancelled').catch(() => []);
          if (gone.some((x) => x.unit === UNIT[l.room] && x.start === +l.start)) acts.push({ code: l.code, a: 'cancel', why: 'booking cancelled', room: l.room, from: +l.start });
        }
        continue;
      }
      let b = live.find((x) => x.id === l.bid), how = 'move';
      if (!b) {
        gone = gone || await get('cancelled').catch(() => []);
        if (!gone.some((x) => x.id === l.bid)) { acts.push({ code: l.code, a: 'lost', bid: l.bid }); continue; }   // not in SimplyBook's lists: leave it
        const again = l.cid ? live.filter((x) => x.cid === l.cid && x.start > now && !bound.has(x.id) && GM_ROOM[x.unit]) : [];
        if (again.length === 1) { b = again[0]; how = 'rebooked'; } else { acts.push({ code: l.code, a: 'cancel', bid: l.bid, room: l.room, from: +l.start }); continue; }
      }
      if (!GM_ROOM[b.unit]) { acts.push({ code: l.code, a: 'skip', why: 'room ' + b.unit }); continue; }
      if (b.unit !== UNIT[l.room] || b.start !== +l.start || b.id !== l.bid) acts.push({ code: l.code, a: how, bid: b.id, cid: b.cid, room: GM_ROOM[b.unit], start: b.start, fromRoom: l.room, from: +l.start });
    }
    /* safety: SimplyBook hiccups shouldn't wipe the day's messages */
    if (acts.filter((x) => x.a === 'cancel').length > 3) { const e = { a: 'held', why: 'more than 3 cancels at once – nothing cancelled, check by hand' }; if (!dry) this.fLog(e); return { links: L.length, acts, held: true }; }
    if (dry) return { links: L.length, acts, seen };
    const call = (body) => this.msgRoute(body).catch((e) => 'error ' + e);
    let changed = false;
    for (const x of acts) {
      if (x.a === 'nbind') { this.sql.exec(`UPDATE gml SET nid = ?, miss = NULL, pin = 1 WHERE code = ?`, x.nid, x.code); this.fLog({ code: x.code, a: 'tied to note', nid: x.nid }); continue; }
      if (x.a === 'miss') { this.sql.exec(`UPDATE gml SET miss = ? WHERE code = ?`, now, x.code); this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('followed', ?)`, String(now - FOLLOW_MS + 60e3)); this.fLog({ code: x.code, a: 'note not found (looks again in a minute)', nid: x.nid }); continue; }
      if (x.a === 'found') { this.sql.exec(`UPDATE gml SET miss = NULL WHERE code = ?`, x.code); continue; }
      if (x.a === 'nmove') {
        this.sql.exec(`UPDATE gml SET room = ?, start = ?, endt = ?, nid = ? WHERE code = ?`, x.room, x.start, x.start + 3 * 3600e3, x.nid, x.code);
        const r = await call({ action: 'move', staff: env.GM_STAFF, code: x.code, start: x.start, room: x.room });
        this.fLog({ code: x.code, a: 'move', with: 'note', room: x.room, start: x.start, fromRoom: x.fromRoom, from: x.from, r: String(r).slice(0, 60) }); changed = true; continue;
      }
      if (x.a === 'move' || x.a === 'rebooked') {
        this.sql.exec(`UPDATE gml SET room = ?, start = ?, endt = ?, bid = ?, cid = ? WHERE code = ?`, x.room, x.start, x.start + 3 * 3600e3, x.bid, x.cid, x.code);
        const r = await call({ action: 'move', staff: env.GM_STAFF, code: x.code, start: x.start, room: x.room });
        this.fLog({ code: x.code, a: x.a, room: x.room, start: x.start, fromRoom: x.fromRoom, from: x.from, r: String(r).slice(0, 60) }); changed = true;
      } else if (x.a === 'cancel') {
        this.sql.exec(`DELETE FROM gml WHERE code = ?`, x.code); this.sql.exec(`DELETE FROM gmq WHERE code = ?`, x.code);
        const r = await call({ action: 'cancel', staff: env.GM_STAFF, code: x.code });
        this.fLog({ code: x.code, a: 'cancel', why: x.why, room: x.room, from: x.from, r: String(r).slice(0, 60) }); changed = true;
      }
    }
    if (changed) {   /* the timer's queue and the staff list follow */
      this.gmDrop('__LIST__');
      try { const j = JSON.parse(await call({ action: 'list', staff: env.GM_STAFF })); if (j.links) this.qSync(j.links); } catch (e) {}
    }
    return { links: L.length, acts };
  }
  /* booking switch (control centre › Systems): 'new' = this booking page, 'simplybook' = safe mode, guests book on SimplyBook */
  getMode() { this.qInit(); const r = this.rows(`SELECT v FROM kv WHERE k = 'mode'`)[0]; return Object.assign({ booking: 'new' }, r ? JSON.parse(r.v) : {}); }
  setMode(m) { this.qInit(); this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('mode', ?)`, JSON.stringify(m)); return m; }
  /* wrong-password lock for the booking switch: 5 wrong tries in 30 min → locked for 30 min */
  lockOk(who) { this.gmInit(); this.sql.exec(`DELETE FROM gmrate WHERE t < ?`, Date.now() - 1800e3); return this.rows(`SELECT COUNT(*) AS n FROM gmrate WHERE who = ?`, who)[0].n < 5; }
  lockFail(who) { this.gmInit(); this.sql.exec(`INSERT INTO gmrate VALUES (?, ?)`, who, Date.now()); }
  /* food menu orders waiting for payment (status pending → sending → paid) */
  mInit() { if (this.mReady) return; this.mReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS menu (ref TEXT PRIMARY KEY, data TEXT, status TEXT, t INTEGER)`); }
  menuPut(ref, rec) { this.mInit(); this.sql.exec(`INSERT OR REPLACE INTO menu VALUES (?, ?, 'pending', ?)`, ref, JSON.stringify(rec), Date.now()); this.sql.exec(`DELETE FROM menu WHERE t < ?`, Date.now() - 30 * 86400e3); }
  menuGet(ref) { this.mInit(); const r = this.rows(`SELECT * FROM menu WHERE ref = ?`, ref)[0]; return r ? { ...JSON.parse(r.data), status: r.status } : null; }
  menuClaim(ref) { this.mInit(); const r = this.rows(`SELECT status FROM menu WHERE ref = ?`, ref)[0]; if (!r || r.status !== 'pending') return false; this.sql.exec(`UPDATE menu SET status = 'paid' WHERE ref = ?`, ref); return true; }
  menuSet(ref, st) { this.mInit(); this.sql.exec(`UPDATE menu SET status = ? WHERE ref = ?`, st, ref); }
  /* any pending hold overlapping s–e (plus cleaning buffer) on these rooms? */
  clash(date, units, s, e, ignore = '') {
    const now = Date.now();
    return this.rows(`SELECT ref, unit, s, e FROM holds WHERE date = ? AND ((status = 'pending' AND exp > ?) OR (status = 'booking' AND created > ?)) AND ref != ?`, date, now, now - 3 * 3600e3, ignore)   /* 'booking': being put into SimplyBook right now (review 5 Nov) */
      .some((h) => units.includes(h.unit) && s < h.e + BUF && h.s < e + BUF)
      || this.mvHoldsAll().some((h) => h.ref !== ignore && h.date === date && h.exp > now && h.units.some((u) => units.includes(u)) && s < h.e + BUF && h.s < e + BUF);   /* a guest paying for a move */
  }
  /* atomic: drop this guest's earlier unpaid holds, then hold the slot if nobody else has it */
  hold(h) {
    const released = [];
    if (this.clash(h.date, h.units, h.s, h.e)) return { ok: false, released };
    this.sql.exec(`INSERT INTO holds VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, h.ref, h.date, h.unit, h.s, h.e, Date.now() + HOLD_SEC * 1000,
      '', h.phone, h.email, 'pending', JSON.stringify(h.data), Date.now());
    this.arm();
    return { ok: true, released };
  }
  list(date) { return this.rows(`SELECT unit, s, e FROM holds WHERE date = ? AND ((status = 'pending' AND exp > ?) OR (status = 'booking' AND created > ?))`, date, Date.now(), Date.now() - 3 * 3600e3).concat(this.mvHoldsAll().filter((h) => h.date === date && h.exp > Date.now()).map((h) => ({ unit: h.unit, s: h.s, e: h.e }))); }
  setPr(ref, pr) { this.sql.exec(`UPDATE holds SET pr = ? WHERE ref = ?`, pr, ref); }
  /* this guest's unpaid holds (same phone or email) – let go before they pick again */
  pendingFor(phone, email) { return this.rows(`SELECT ref, pr, data FROM holds WHERE status = 'pending' AND (phone = ? OR email = ?)`, phone, email); }
  /* SimplyBook hold notes still up although their hold is over (paid, released, expired) – the 10-min sweep removes them */
  holdNotesDue() {
    return this.rows(`SELECT ref, status, exp, data FROM holds WHERE created > ? AND json_extract(data, '$.holdNotes') IS NOT NULL AND json_extract(data, '$.holdNotesDone') IS NULL`, Date.now() - 3 * 86400e3)
      .map((r) => ({ ...r, data: JSON.parse(r.data || '{}') })).filter((r) => r.status !== 'pending' && r.status !== 'booking').map((r) => ({ ref: r.ref, ids: r.data.holdNotes, status: r.status }));   /* pending: its own timer lifts them (review 5 Nov) */
  }
  /* add fields to a hold's data (the SimplyBook contact made before payment) */
  patch(ref, obj) { const h = this.get(ref); if (!h) return; Object.assign(h.data, obj); this.sql.exec(`UPDATE holds SET data = ? WHERE ref = ?`, JSON.stringify(h.data), ref); }
  /* online bookings that need a human (owner, 3 Nov – Denzel paid, no booking): paid but not booked, a fallback used,
     or stuck mid-booking for over 10 minutes */
  problems(since) {
    return this.rows(`SELECT ref, date, unit, s, status, data, created FROM holds WHERE created > ? AND (status = 'booking' OR (status = 'paid' AND (json_extract(data, '$.done.problem') IS NOT NULL OR json_extract(data, '$.done.fallback') IS NOT NULL)))`, since)
      .map((r) => ({ ...r, data: JSON.parse(r.data || '{}') })).filter((r) => r.status !== 'booking' || Date.now() - r.created > 10 * 60e3);
  }
  get(ref) { const r = this.rows(`SELECT * FROM holds WHERE ref = ?`, ref)[0]; return r ? { ...r, data: JSON.parse(r.data || '{}') } : null; }
  /* guest came back without paying → free the slot now */
  /* why (owner, 5 Nov: sort "left before paying" in Booking page stats): payback = went to HitPay, came back unpaid ·
     cancel = changed their mind before paying · timeout = 10 minutes ran out · again = picked another time ·
     gaveway = made way for their own paid booking · error = checkout failed */
  release(ref, why) {
    const r = this.rows(`SELECT pr FROM holds WHERE ref = ? AND status = 'pending'`, ref)[0];
    if (!r) return null;
    this.sql.exec(`UPDATE holds SET status = 'released', data = json_set(COALESCE(data, '{}'), '$.relWhy', ?) WHERE ref = ?`, String(why || 'left').slice(0, 12), ref);
    return { pr: r.pr };
  }
  /* payment confirmed → only the FIRST caller (webhook or redirect) gets true, so we never book twice */
  claim(ref) {
    const r = this.rows(`SELECT status FROM holds WHERE ref = ?`, ref)[0];
    if (!r || r.status === 'paid' || r.status === 'booking' || r.status === 'cancelled') return false;
    this.sql.exec(`UPDATE holds SET status = 'booking' WHERE ref = ?`, ref);
    return true;
  }
  /* "Find my booking": paid, not yet past, matching email + last 8 digits of the mobile */
  find(email, p8, today) { return this.rows(`SELECT ref, date, CAST(json_extract(data, '$.done.bookingId') AS TEXT) AS bid FROM holds WHERE status = 'paid' AND email = ? AND phone = ? AND date >= ? ORDER BY date, s LIMIT 6`, email, p8, today); }
  /* cancelled in SimplyBook → no longer shown in "View your booking", its /done and /b pages say so */
  /* the online booking behind a SimplyBook booking id: what the guest paid for */
  holdOfBid(bid) { const r = this.rows(`SELECT ref, data FROM holds WHERE status = 'paid' AND CAST(json_extract(data, '$.done.bookingId') AS TEXT) = ? LIMIT 1`, String(bid))[0]; return r ? { ref: r.ref, data: JSON.parse(r.data) } : null; }
  holdMove(bid, q, rec) {   /* staff moved this booking: its booking page shows the new room and time (what was paid stays) */
    const r = this.holdOfBid(bid); if (!r) return false; const d = r.data;
    d.qWas = d.qWas || d.q; d.paid = (d.paid != null ? +d.paid : +d.q.total) + (+rec.diff || 0); d.moves = (d.moves || []).concat([rec]); d.q = Object.assign({}, q, { total: d.q.total });
    this.sql.exec(`UPDATE holds SET data = ?, date = ?, unit = ? WHERE ref = ?`, JSON.stringify(d), q.date, q.unit, r.ref); return true;
  }
  cancelBid(bid) { this.sql.exec(`UPDATE holds SET status = 'cancelled' WHERE status = 'paid' AND CAST(json_extract(data, '$.done.bookingId') AS TEXT) = ?`, String(bid)); }
  /* SimplyBook told us a booking was made, changed or cancelled (/sb/notify): act now instead of waiting for a check */
  async onSb(bid, type) {
    if (type === 'cancel') this.cancelBid(bid);
    this.lInit();
    if (!this.rows(`SELECT 1 FROM gml WHERE endt > ?`, Date.now()).length) return { links: 0 };
    return this.follow(false).catch((e) => this.fLog({ a: 'error', why: String(e.message || e).slice(0, 80) }));
  }
  /* the guest ticked the terms + "non-cancellable, non-refundable" boxes on the hold step */
  agree(ref) { const h = this.get(ref); if (!h || h.status !== 'pending' || h.data.agreed) return false; h.data.agreed = Date.now(); this.sql.exec(`UPDATE holds SET data = ? WHERE ref = ?`, JSON.stringify(h.data), ref); return true; }
  /* the link in SimplyBook's confirmation email: …/b/<SimplyBook booking code> */
  /* bookings staff made with Add a session (owner, 12 Nov: a list to re-send a lost booking link) */
  staffBookings(from) { return this.rows(`SELECT ref, date, unit, data FROM holds WHERE status = 'paid' AND date >= ? AND json_extract(data, '$.pay') = 'staff' ORDER BY date, s LIMIT 60`, from).map((r) => ({ ref: r.ref, d: JSON.parse(r.data) })); }
  /* SimplyBook booking id → its booking-page code, for the bookings that have a booking page (online + Add a session) */
  codesFor(bids) { const L = (bids || []).map(String).slice(0, 80); if (!L.length) return {}; const out = {}; for (const r of this.rows(`SELECT CAST(json_extract(data, '$.done.bookingId') AS TEXT) AS bid, json_extract(data, '$.done.code') AS code FROM holds WHERE status = 'paid' AND CAST(json_extract(data, '$.done.bookingId') AS TEXT) IN (${L.map(() => '?').join(',')})`, ...L)) if (r.code) out[r.bid] = r.code; return out; }
  addPaid(h) { this.sql.exec(`INSERT INTO holds VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, h.ref, h.date, h.unit, h.s, h.e, 0, '', h.phone, h.email, 'paid', JSON.stringify(h.data), Date.now()); return true; }
  byCode(code) { return this.rows(`SELECT ref FROM holds WHERE status IN ('paid', 'cancelled') AND json_extract(data, '$.done.code') = ? ORDER BY status = 'paid' DESC LIMIT 1`, code)[0] || null; }   /* cancelled too, so its /done page says it was cancelled */
  setTv(ref, tv) { const h = this.get(ref); if (!h || !h.data.done) return; h.data.done.tv = tv; this.sql.exec(`UPDATE holds SET data = ? WHERE ref = ?`, JSON.stringify(h.data), ref); }
  done(ref, result) {
    const h = this.get(ref); if (!h) return;
    h.data.done = result;
    this.sql.exec(`UPDATE holds SET status = 'paid', data = ? WHERE ref = ?`, JSON.stringify(h.data), ref);
  }
  /* "About 5 minutes to go" (owner, 31 Oct): 5 min after "About 10 minutes to go" shows, if nobody pressed OK on it
     (watching a film, on the PlayStation) and it is still the TV's message, the TV gets a 5-minute reminder (needs OK,
     gone before "That's a wrap!"). OK'd the 10-minute one → no 5-minute one. Every Round2 push leaves a check here; the
     check only acts when the TV's message is that reminder. */
  nudgeInit() { this.qInit(); if (this.nudgeReady) return; this.nudgeReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS nudge (room TEXT, base INTEGER, at INTEGER, PRIMARY KEY (room, base))`); }
  nudgeAdd(room, base) { this.nudgeInit(); this.sql.exec(`INSERT OR REPLACE INTO nudge VALUES (?, ?, ?)`, room || '', +base, +base + 5 * 60e3); }
  async nudgeRun() {
    this.nudgeInit(); const env = this.env, now = Date.now();
    for (const r of this.rows(`SELECT * FROM nudge WHERE at <= ?`, now)) {
      this.sql.exec(`DELETE FROM nudge WHERE room = ? AND base = ?`, r.room, r.base);
      if (!env.TV_KEY || now - r.at > 3 * 60e3) continue;   /* too late (engine was asleep): skip */
      const base = FB_BASE + env.TV_KEY + '/' + r.room;
      const [c, k] = await Promise.all([fetch(base + '/msg.json').then((x) => x.json()).catch(() => null), fetch(base + '/msgAck.json').then((x) => x.json()).catch(() => null)]);
      if (!c || c.kind !== 'wrapup' || Math.abs(+c.at - r.base) > 90e3 || (k && k.id === c.id) || /^w5/.test(String(c.id))) continue;
      const m = { id: 'w5' + now.toString(36), kind: 'wrapup', title: 'About 5 minutes to go', from: c.from || 'The Round2 team', to: '',
        text: 'Just a heads-up: about 5 minutes left in this session. A good time to save your game and gather your things. Thanks for playing with us!',
        ack: true, at: now, until: r.base + 9.5 * 60e3, t: { '.sv': 'timestamp' } };
      const ok = await fetch(base + '/msg.json', { method: 'PUT', body: JSON.stringify(m) }).then((x) => x.ok).catch(() => false);
      this.fLog({ a: ok ? '5-minute reminder' : '5-minute reminder failed', why: '10-minute one not OK’d', room: r.room });
    }
  }
  /* credit banners waiting in line behind a message that hasn't been OK'd (sessBanner) */
  bqInit() { this.qInit(); if (this.bqReady) return; this.bqReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS bq (id TEXT PRIMARY KEY, room TEXT, t INTEGER, data TEXT)`); }
  bqAdd(id, room, d) { this.bqInit(); this.sql.exec(`DELETE FROM bq WHERE room = ?`, room); this.sql.exec(`INSERT INTO bq VALUES (?, ?, ?, ?)`, id, room, Date.now(), JSON.stringify(d)); this.arm(); }
  bqDel(id) { this.bqInit(); this.sql.exec(`DELETE FROM bq WHERE id = ?`, id); }
  async bqRun() {
    this.bqInit(); const env = this.env, now = Date.now();
    this.sql.exec(`DELETE FROM bq WHERE t < ?`, now - BANNER_WAIT_MS);
    for (const r of this.rows(`SELECT * FROM bq`)) {
      if (!env.TV_KEY) break;
      const base = FB_BASE + env.TV_KEY + '/' + r.room;
      const [c, k] = await Promise.all([fetch(base + '/msg.json').then((x) => x.json()).catch(() => null), fetch(base + '/msgAck.json').then((x) => x.json()).catch(() => null)]);
      if (tvBusy(c, k, Date.now())) continue;
      const d = JSON.parse(r.data), res = await sessBannerPut(env, r.room, d.b, d.test);
      if (res.shown) { this.sql.exec(`DELETE FROM bq WHERE id = ?`, r.id); this.fLog({ a: 'credit banner shown', why: 'after waiting in line', room: r.room }); }
    }
  }
  /* "In session" extensions (control centre): what each +N hours did, so it can be undone for a while */
  extInit() { this.qInit(); if (this.extReady) return; this.extReady = true; this.sql.exec(`CREATE TABLE IF NOT EXISTS ext (id TEXT PRIMARY KEY, t INTEGER, data TEXT)`); }
  extPut(id, d) { this.extInit(); this.sql.exec(`DELETE FROM ext WHERE t < ?`, Date.now() - 15 * 86400e3);   /* History keeps 14 nights (owner, 2 Nov) */ this.sql.exec(`INSERT OR REPLACE INTO ext VALUES (?, ?, ?)`, id, Date.now(), JSON.stringify(d)); }
  extGet(id) { this.extInit(); const r = this.rows(`SELECT * FROM ext WHERE id = ?`, id)[0]; return r ? Object.assign(JSON.parse(r.data), { t: r.t }) : null; }
  extList() { this.extInit(); return this.rows(`SELECT * FROM ext WHERE t > ? ORDER BY t DESC LIMIT 200`, Date.now() - 15 * 86400e3).map((r) => Object.assign(JSON.parse(r.data), { id: r.id, t: r.t })); }
  /* In session › Clear finished: off tonight's list (kept in History), only once the session's end has passed */
  extClear(ids) { this.extInit(); const now = Date.now(); let n = 0;
    for (const id of ids) { const d = this.extGet(id); if (!d || d.cleared || !(d.undone || +d.guestEnd < now)) continue; d.cleared = now; delete d.t; this.sql.exec(`UPDATE ext SET data = ? WHERE id = ?`, JSON.stringify(d), id); n++; }
    return n; }
  extDone(id, undone) { const d = this.extGet(id); if (!d) return; d.undone = undone; delete d.t; this.sql.exec(`UPDATE ext SET data = ? WHERE id = ?`, JSON.stringify(d), id); }
  arm() {
    this.qInit();
    const n = this.rows(`SELECT MIN(exp) AS t FROM holds WHERE status = 'pending'`)[0];
    const q = this.rows(`SELECT MIN(at) AS t FROM gmq WHERE pushed = 0`)[0];
    const syn = +((this.rows(`SELECT v FROM kv WHERE k = 'synced'`)[0] || {}).v || 0);
    this.lInit(); this.laterInit();
    const lt = this.rows(`SELECT MIN(at) AS t FROM later`)[0];
    const fl = this.rows(`SELECT COUNT(*) AS n FROM gml WHERE endt > ?`, Date.now())[0].n, fol = +((this.rows(`SELECT v FROM kv WHERE k = 'followed'`)[0] || {}).v || 0);
    const lsy = this.rows(`SELECT 1 FROM kv WHERE k = 'lsynced'`).length;
    this.bqInit(); const bqn = this.rows(`SELECT COUNT(*) AS n FROM bq`)[0].n;
    this.nudgeInit(); const nd = this.rows(`SELECT MIN(at) AS t FROM nudge`)[0];
    this.autoInit(); const au = this.rows(`SELECT MIN(at) AS t FROM autoq WHERE sent = 0`)[0];
    const mvh = this.mvHoldsAll().filter((x) => !x.lifted).map((x) => x.exp);
    const pchk = +this.kvGet('pushchk') || 0;
    const ts = [pchk, mvh.length ? Math.min(...mvh) + 1000 : 0, bqn ? Date.now() + 30e3 : 0, nd && nd.t ? nd.t : 0, n && n.t ? n.t + 1000 : 0, q && q.t ? q.t - 60e3 : 0, syn ? syn + 86400e3 : 0, fl ? fol + FOLLOW_MS : 0, lsy ? 0 : Date.now() + 2000, lt && lt.t ? lt.t : 0, au && au.t ? au.t : 0].filter((t) => t > 0);
    if (ts.length) this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(...ts)));
  }
  /* timer ran out → release the hold and kill its HitPay link */
  async alarm() { sbWho = 'hold timer'; try { await this.alarm0(); } finally { if (sbCalls) { this.sbAdd(sbCalls, sbBy); sbCalls = 0; sbBy = {}; } } }
  async alarm0() {
    /* alerts a phone hasn't shown: re-send (see pushRetry). The time is cleared FIRST, so a failure can never make this alarm loop. */
    try { const pc = +this.kvGet('pushchk') || 0;
      if (pc && pc <= Date.now()) { this.kvSet('pushchk', 0); const pr = await pushRetry(this.env, this); if (pr && pr.more) this.kvSet('pushchk', Date.now() + 60e3); } } catch (e) {}
    /* a move's hold ends at exactly its 10 minutes (owner, 14 Nov: no extra buffer): its SimplyBook notes come off now; the
       5-min sweep then only closes the move's record (or finishes it if the money did arrive) */
    try { const mh = this.mvHoldsAll(), over = mh.filter((x) => x.exp <= Date.now() && !x.lifted);
      for (const x of over) { try { await holdNotesDel(this.env, x.notes || []); } catch (e) {} }
      if (over.length) { this.kvSet('mvholds', mh.filter((x) => x.exp > Date.now())); this.kvSet('gapc', {}); this.kvSet('gcal', null); } } catch (e) {}
    const due = this.rows(`SELECT ref, pr, data, created FROM holds WHERE status = 'pending' AND exp <= ?`, Date.now());
    for (const d of due) {
      /* paid at HitPay but nobody has booked it yet (webhook late, guest closed the page): keep it – the sweep books it */
      try { const hd0 = JSON.parse(d.data || '{}'); const pp = await hpPaid(this.env, { pr: d.pr, data: hd0 }); /* the time limit comes first (owner, 5 Nov): whatever HitPay says, an unpaid hold never lives past 10 + 5 minutes. A payment
         still "going through" then, or HitPay not answering, lets the time go; if money does arrive later, the webhook or the
         5-minute sweep books it (time still free) or flags a refund (needs a human). Only a PAID hold is kept, for the sweep. */
      const capped = Date.now() - (+d.created || 0) >= HOLD_SEC * 1000 + HOLD_CAP_EXTRA;
      if (pp.paid || (!capped && (pp.inflight || pp.open || (pp.err && !pp.none)))) { this.sql.exec(`UPDATE holds SET exp = ? WHERE ref = ? AND status = 'pending'`, pp.paid ? Date.now() + 5 * 60e3 : Math.min(pp.open && !pp.inflight ? pp.open + 30e3 : Date.now() + 60e3, (+d.created || 0) + HOLD_SEC * 1000 + HOLD_CAP_EXTRA), d.ref); continue; }   /* page still payable: hold until it closes */ } catch (e) {}
      try { const hd = JSON.parse(d.data || '{}'); if (hd.holdNotes && !hd.holdNotesDone) { await holdNotesDel(this.env, hd.holdNotes); this.patch(d.ref, { holdNotesDone: Date.now() }); } } catch (e) {}
      this.sql.exec(`UPDATE holds SET status = 'released', data = json_set(COALESCE(data, '{}'), '$.relWhy', 'timeout') WHERE ref = ? AND status = 'pending'`, d.ref); }   /* only if still unpaid: the webhook may have claimed it while HitPay was asked (review 5 Nov) */   /* payment page kept (see safeRelease) */
    this.sql.exec(`DELETE FROM holds WHERE status = 'released' AND created < ?`, Date.now() - 7 * 86400e3);
    try { await this.qRun(); } catch (e) {}
    try { await this.bqRun(); } catch (e) {}
    try { await this.nudgeRun(); } catch (e) {}
    try { await this.autoSend(); } catch (e) {}
    this.arm();
  }
  async qRun() {
    this.qInit(); const now = Date.now(), env = this.env;
    if (!env.GM_STAFF) return;
    const call = (body) => this.msgRoute(body).catch(() => '');
    /* once a day: rebuild the queue from Make (anything queued another way still goes out) */
    const syn = +((this.rows(`SELECT v FROM kv WHERE k = 'synced'`)[0] || {}).v || 0);
    const lsy = this.rows(`SELECT 1 FROM kv WHERE k = 'lsynced'`).length;   /* first run of "follows the booking": learn every open link once */
    if (!lsy) this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('lsynced', '1')`);   // only ever once, even if Make doesn't answer
    if (now - syn > 86400e3 || !lsy) { try { const j = JSON.parse(await call({ action: 'list', staff: env.GM_STAFF })); if (j.links) this.qSync(j.links); } catch (e) { this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('synced', ?)`, String(now - 86400e3 + 3600e3)); } }
    this.sql.exec(`DELETE FROM gmq WHERE endt < ?`, now);
    this.laterInit();
    for (const r of this.rows(`SELECT * FROM later WHERE at <= ?`, now + 5000)) {
      this.sql.exec(`DELETE FROM later WHERE code = ?`, r.code);
      const t = await call({ action: 'now', staff: env.GM_STAFF, code: r.code });
      this.fLog({ a: 'shown again', why: String(t).slice(0, 60) });
      this.gmDrop('__LIST__');
    }
    /* messages follow their booking: every 10 min, and again right before one goes to its TV */
    this.lInit();
    const fol = +((this.rows(`SELECT v FROM kv WHERE k = 'followed'`)[0] || {}).v || 0);
    const soon = this.rows(`SELECT 1 FROM gmq WHERE pushed = 0 AND at - 120000 <= ?`, now).length;
    if (now - fol >= FOLLOW_MS - 5000 || (soon && now - fol > 60e3)) await this.follow(false).catch((e) => this.fLog({ a: 'error', why: String(e.message || e).slice(0, 80) }));
    for (const m of this.rows(`SELECT * FROM gmq WHERE pushed = 0 AND at - 60000 <= ? ORDER BY at`, now)) {
      /* a Round2 message (e.g. "That's a wrap") never pushes a guest's message off the TV before they've pressed OK:
         it waits (checked every 2 min) until the guest message is acknowledged, or until its own cut-off drops it */
      if (/^R2/.test(m.code) && env.TV_KEY) {
        const base = 'https://round2-tv-default-rtdb.asia-southeast1.firebasedatabase.app/r2/' + env.TV_KEY + '/' + m.room;
        const [c, k] = await Promise.all([fetch(base + '/msg.json').then((r) => r.json()).catch(() => null), fetch(base + '/msgAck.json').then((r) => r.json()).catch(() => null)]);
        if (c && /^g/.test(String(c.id || '')) && c.ack !== false && +c.until > now && +c.at <= now + 60e3 && !(k && k.id === c.id)) {
          this.sql.exec(`UPDATE gmq SET at = ? WHERE code = ?`, now + 120e3, m.code);
          this.held = this.held || new Set(); if (!this.held.has(m.code)) { this.held.add(m.code); this.fLog({ a: 'held', why: 'guest message not seen yet', room: m.room }); }
          continue;
        }
      }
      if (env.TV_KEY) this.ackNote(m.room, await fetch(FB_BASE + env.TV_KEY + '/' + m.room + '/msgAck.json').then((r) => r.json()).catch(() => null));   /* keep the last OK before a new message can replace it */
      const t = await call({ action: 'push', staff: env.GM_STAFF, code: m.code });
      let pj = null; try { pj = JSON.parse(t); } catch (e) {}
      if (pj && pj.retry) { this.sql.exec(`UPDATE gmq SET at = ? WHERE code = ?`, pj.retry + 60e3, m.code); continue; }   /* an earlier message is still on the TV: go right after it */
      if (/^R2/.test(m.code)) this.nudgeAdd(m.room, m.at);   /* a 10-minute reminder nobody OK'd gets a 5-minute one */
      this.sql.exec(`UPDATE gmq SET pushed = 1 WHERE code = ?`, m.code);
      /* the TV keeps one message: a later one for the same room may have been put back in the queue by this push,
         so let those go again at their own time (pushing one that's already on the TV changes nothing) */
      this.sql.exec(`UPDATE gmq SET pushed = 0 WHERE room = ? AND at > ? AND code != ?`, m.room, m.at, m.code);
      this.sql.exec(`INSERT OR REPLACE INTO kv VALUES ('last', ?)`, JSON.stringify({ code: m.code, t: now, r: String(t).slice(0, 80) }));
    }
    this.sql.exec(`DELETE FROM gmq WHERE pushed = 1 AND at < ?`, now - 3600e3);
  }
}
const book = (env) => env.HOLDBOOK.get(env.HOLDBOOK.idFromName('main'));

/* ---------- is the slot free? (SimplyBook gaps + unpaid holds) ---------- */
async function isFree(env, q, ignoreRef) {
  const p = await pub(env);
  const gaps = await gapsFor(p, q.date, q.unit, q.peak ? 'peak' : 'off');
  const s = mins(q.time), e = s + q.hours * 60;
  if (!gaps.some(([f, t]) => s >= f && e + bufTo(t) <= t)) return false;
  return !(await book(env).clash(q.date, [q.unit, MIRROR[q.unit]].filter(Boolean), s, e, ignoreRef || ''));
}

/* ---------- checkout: hold the slot (atomic), then make the HitPay payment ---------- */
const RET_OK = /^https:\/\/([a-z0-9-]+\.)*(round2\.sg|github\.io|githack\.com|workers\.dev)\//;
async function checkout(env0, b, origin) {
  const env = envFor(env0, isTestRun(env0, b.test) ? 'test' : 'live'), pay = payOf(env);   /* test tools → sandbox, guests → live */
  if ((await book(env).getMode()).booking === 'simplybook') throw new Error('Online booking is on our SimplyBook page right now: www.round2.sg/booknow');
  const q = await quote(env, b);
  const ret = RET_OK.test(String(b.ret || '')) ? String(b.ret).split(/[?#]/)[0] : '';
  let name = String(b.name || '').trim().slice(0, 80), email = String(b.email || '').trim().toLowerCase().slice(0, 120), phone = String(b.phone || '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '').slice(0, 16);
  const pax = Math.max(1, Math.min(MAX_PAX[q.unit] || 3, +b.pax || 1));
  if (!name) throw new Error('Please fill in your name');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Please check your email address – it looks incomplete (it should look like name@gmail.com)');
  /* mobile with country code (+65 by default on the page; overseas guests change it). Staff may WhatsApp this number. */
  if (/^\d{8}$/.test(phone)) phone = '+65' + phone;
  if (!/^\+\d{7,15}$/.test(phone) || (phone.startsWith('+65') && !/^\+65[3689]\d{7}$/.test(phone))) throw new Error('Please check your mobile number and country code');
  { const fx = mailFix(email); if (fx) throw new Error('Please check your email – did you mean ' + fx + '?'); }
  /* optional celebration message for the room TV, shown 0–60 min after the start */
  let msg = null;
  if (b.msg && GM_KINDS.includes(b.msg.kind)) {
    const t = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
    msg = { kind: b.msg.kind, to: t(b.msg.to, 40), from: t(b.msg.from, 40), title: t(b.msg.title, 60), text: String(b.msg.text || '').trim().slice(0, 600),
      after: Math.max(0, Math.min(60, Math.round((+b.msg.after || 0) / 15) * 15)) };
    if (!msg.title || !msg.text) throw new Error('Add a headline and a message for the TV, or untick the celebration');
  }
  const hb0 = book(env);
  for (const o of await hb0.pendingFor(phone.slice(-8), email)) {   /* the same guest picking again: their old hold (and its block) goes first – unless it's paid */
    const r = await safeRelease(env, o.ref, 'again');
    if (r.paid) throw new Error('Your earlier payment went through' + (r.booked ? ' and you’re booked – check your email for the confirmation.' : '. We’re confirming that booking now – please don’t pay again; we’ll WhatsApp you.'));
    if (r.unknown) throw new Error('We’re still checking your earlier payment. Please wait a minute before trying again – don’t pay twice.');
  }
  const p = await pub(env);
  const s = mins(q.time), e = s + q.hours * 60;
  const gaps = await gapsFor(p, q.date, q.unit, q.peak ? 'peak' : 'off');
  if (!gaps.some(([f, t]) => s >= f && e + bufTo(t) <= t)) throw new Error('Sorry, that time was just taken – please pick another');
  const ref = 'R2B' + crypto.randomUUID().replace(/-/g, '').slice(0, 9).toUpperCase();
  const hb = book(env);
  const h = await hb.hold({ ref, date: q.date, unit: q.unit, units: [q.unit, MIRROR[q.unit]].filter(Boolean), s, e, phone: phone.slice(-8), email, data: { q, name, email, phone, pax, ret, msg, pay } });
  for (const old of h.released || []) await cancelAny(env, old);            // their earlier unpaid link stops working
  if (!h.ok) throw new Error('Sorry, someone is paying for that time right now – please pick another');
  /* the SimplyBook contact is made BEFORE payment (owner, 3 Nov: "reject payment and booking is safer"): if SimplyBook won't
     take these details, the guest is told now and pays nothing */
  if (env.DRY_RUN !== '1') {
    let c = null; const errs = []; try { c = await sbContact(await admin(env), name, email, phone, errs); } catch (e) { errs.push(String(e.message || e).slice(0, 140)); }
    if (!c) { await hb.release(ref, 'error'); console.log('[checkout] contact refused: ' + errs.join(' | ')); throw new Error('We couldn’t save your details for the booking – please check your name, email and mobile number. Still stuck? WhatsApp us on +65 9162 5767.'); }
    await hb.patch(ref, { cid: c.cid, cidLate: c.late });
    /* block the time in SimplyBook while they pay (if SimplyBook won't take the note, the hold on our page still stands) */
    const hn = await holdNotesMake(env, ref, q, pax).catch((e) => { console.log('[checkout] hold note: ' + String(e.message || e).slice(0, 120)); return []; });
    if (hn.length) await hb.patch(ref, { holdNotes: hn });
  }
  const when = new Date(q.date + 'T00:00:00Z').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  let pr;
  try {
    pr = await hitpay(env, 'POST', '/payment-requests', {
      amount: q.total.toFixed(2), currency: 'SGD', name, email, phone,
      purpose: (pay === 'test' ? 'TEST · ' : '') + `Round2 ${q.room} · ${when} ${q.time}–${q.end} (${q.hours}h)`,
      reference_number: ref, redirect_url: `${PUBLIC_BOOK}/done?ref=${ref}`, webhook: `${origin}/booking/hitpay`,
      /* the payment page closes itself when the guest's 10 minutes run out (owner, 5 Nov: "keep it airtight") – nobody
         can pay an old tab later; the timer keeps the time held until the page has closed (HitPay: SGT, tested in sandbox) */
      expiry_date: new Date(Date.now() + HOLD_SEC * 1000 + PAGE_GRACE + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' '),
    });
  } catch (err) { await hb.release(ref, 'error'); await holdNotesClear(env, ref).catch(() => null); throw err; }
  await hb.setPr(ref, pr.id);
  return { ref, url: pr.url, total: q.total, room: q.room, date: q.date, time: q.time, end: q.end, holdUntil: Date.now() + HOLD_SEC * 1000, now: Date.now(), test: pay === 'test' || undefined };
}

/* the email typos guests make most (owner, 3 Nov: Denzel typed gmail.con, SimplyBook refused the contact, he paid and got
   no booking). Asked on the booking page before paying; also used to retry after payment. */
const MAIL_FIX = { 'gmail.con': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmail.om': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmail.coom': 'gmail.com',
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gnail.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmail.cpm': 'gmail.com',
  'hotmial.com': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'hotmail.co': 'hotmail.com', 'yaho.com': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'yahoo.co': 'yahoo.com',
  'outlook.con': 'outlook.com', 'outlok.com': 'outlook.com', 'icloud.con': 'icloud.com', 'iclould.com': 'icloud.com', 'iclod.com': 'icloud.com', 'live.con': 'live.com' };
function mailFix(em) {
  const i = String(em).lastIndexOf('@'); if (i < 1) return null;
  const u = em.slice(0, i), dm = em.slice(i + 1).toLowerCase(), f = MAIL_FIX[dm] || (/\.con$/.test(dm) ? dm.replace(/\.con$/, '.com') : null);
  return f ? u + '@' + f : null;
}
/* a SimplyBook contact for this guest: without the email first (so only the confirmation email reaches them), else with it */
/* ONE CONTACT PER MOBILE NUMBER (owner, 16 Nov – online bookings and Add a session): a number we've seen before reuses its
   contact, renamed to the name typed now (SimplyBook shows a contact's current name on all its bookings; the name each booking
   was made under stays in its comment). A real email replaces a placeholder or an older one. No email → a placeholder
   noemail.<last 8 digits>.<4 random>@example.com (example.com never delivers – nobody is emailed), so SimplyBook takes the
   contact. The shared "Round2 online guest" and the twin-block contacts are never reused. Before 16 Nov every booking made
   its own contact, so an old number can have several – the newest is used. */
const PH_EMAIL_RE = /@example\.com$/i;
const phEmail = (p8) => 'noemail.' + (p8 || 'guest') + '.' + crypto.randomUUID().slice(0, 4) + '@example.com';
async function sbContact(a, name, email, phone, errs) {
  const why = (e) => { if (errs) errs.push(String(e.message || e).slice(0, 140)); return null; };
  const p8 = String(phone || '').replace(/\D/g, '').slice(-8), real = email && !PH_EMAIL_RE.test(email) ? String(email).trim() : '';
  if (p8.length === 8) {
    const L = Object.values((await a('getClientList', [p8, 25]).catch(why)) || {})
      .filter((c) => c && String(c.phone || '').replace(/\D/g, '').slice(-8) === p8 && !SYS_CLIENTS.includes(String(c.id)) && c.name !== 'Round2 online guest')
      .sort((x, y) => +y.id - +x.id);
    const c = L[0];
    if (c) {
      const keep = String(c.email || '') || phEmail(p8);
      if (await a('editClient', [c.id, { name, phone, email: real || keep }]).then(() => true).catch(why)) return { cid: String(c.id), late: false, reused: true };
      /* the new email is already on another contact (SimplyBook keeps emails unique): reuse with the email it has */
      if (real && await a('editClient', [c.id, { name, phone, email: keep }]).then(() => true).catch(why)) return { cid: String(c.id), late: false, reused: true, emailKept: true };
    }
  }
  const cid = await a('addClient', [{ name, email: real || phEmail(p8), phone }]).catch(why);
  return cid ? { cid, late: false, standIn: !real } : null;
}
/* last-but-one resort: one shared "Round2 online guest" contact (the booking note carries the guest's real details) */
async function sbGeneric(env, a) {
  const hb = book(env), k = await hb.kvGet('sbGenericCid'); if (k) return k;
  const f = Object.values((await a('getClientList', ['Round2 online guest', 1]).catch(() => null)) || {})[0];
  const cid = f ? f.id : await a('addClient', [{ name: 'Round2 online guest', email: 'online-guest@round2.sg', phone: '+6591625767' }]).catch(() => null);
  if (cid) await hb.kvSet('sbGenericCid', cid);
  return cid || null;
}
/* the very last resort (owner, 3 Nov: "always make a note booking with phone number and details"): SimplyBook refused the
   booking itself, so the room is blocked with a calendar note carrying everything staff need to reach the guest. Our own
   screens treat it as a session (name first, like Late session notes); the twin room is blocked too. */
async function noteBooking(env, d, q, ref) {
  const s2 = await sb2(env), s = sgMs0(q.date + ' ' + q.time), end = s + (q.hours * 60 + BUF) * 60e3, tw = MIRROR[q.unit], ids = [];
  const nm = String(d.name || 'Guest').replace(/\s+/g, ' ').trim().slice(0, 30);
  const text = `${nm} ${d.pax} pax · ONLINE BOOKING, PAID $${q.total.toFixed(2)} · ref ${ref} · ${d.phone} · ${d.email} · ` +
    `SimplyBook refused a normal booking, so this note holds the room – please turn it into a booking · confirmation: ${PUBLIC_BOOK}/done?ref=${ref}`;
  const body = (u, txt) => ({ provider_id: u, service_id: null, start_date_time: sgStr(s), end_date_time: sgStr(end), note_type_id: 1, note: txt, mode: 'provider', time_blocked: true });
  const r = await s2('POST', '/admin/calendar-notes', body(q.unit, text)); ids.push(String(r.id));
  if (tw) { const r2 = await s2('POST', '/admin/calendar-notes', body(tw, 'SYSTEM BLOCK · ' + ROOMS[q.unit][0] + ' online booking ' + nm + ' till ' + clock12(end - BUF * 60e3))).catch(() => null); if (r2 && r2.id) ids.push(String(r2.id)); }
  return { note: true, noteIds: ids };
}
/* The 10-minute gap (owner, 3 Nov: "close the 10 min gap completely"): while a guest pays, the room (and its twin) is blocked
   in SimplyBook too, with a time-blocked note "SYSTEM BLOCK · ONLINE HOLD …". So staff keying in a WhatsApp booking, Late
   session and SimplyBook's own page all see the time as taken. The note goes the moment the guest pays (just before the real
   booking is made), lets go, or the hold runs out; a sweep every 10 minutes removes any left behind. Because it says SYSTEM
   BLOCK, every screen that skips mirror blocks (In session, Tonight, Auto wrap-up, the 1-hour alert, guest links, Late session
   list, after-midnight markers) skips it; clash checks show it as "an online guest is paying". */
const holdText = (ref, room) => `SYSTEM BLOCK · ONLINE HOLD · a guest is paying for ${room} right now · ref ${ref} · removed automatically`;
async function holdNotesMake(env, ref, q, pax) {
  const s2 = await sb2(env), s = sgMs0(q.date + ' ' + q.time), end = s + (q.hours * 60 + BUF) * 60e3, ids = [], room = q.unit === 11 ? 'Maximillion' : q.room;
  const body = (u) => ({ provider_id: u, service_id: null, start_date_time: sgStr(s), end_date_time: sgStr(end), note_type_id: 1, note: holdText(ref, room), mode: 'provider', time_blocked: true });
  /* a group of 4+ in Max/Atlas/Bella also holds the noise room while paying (noise rule, owner 8 Nov); a clash there never stops the payment */
  for (const u of [q.unit, MIRROR[q.unit]].filter(Boolean)) { const r = await s2('POST', '/admin/calendar-notes', body(u)); if (r && r.id) ids.push(String(r.id)); }
  if (+pax >= NOISE_PAX && NOISE[q.unit]) { const r = await s2('POST', '/admin/calendar-notes', body(NOISE[q.unit])).catch(() => null); if (r && r.id) ids.push(String(r.id)); }
  return ids;
}
async function holdNotesDel(env, ids) {
  if (!ids || !ids.length) return;
  const s2 = await sb2(env);
  for (const id of ids) await s2('DELETE', '/admin/calendar-notes/' + id).catch((e) => { if (!/ 404:/.test(String(e.message || e))) throw e; });
}
async function holdNotesClear(env, ref) {
  const hb = book(env), h = await hb.get(ref); if (!h || !h.data.holdNotes || h.data.holdNotesDone) return;
  await holdNotesDel(env, h.data.holdNotes); await hb.patch(ref, { holdNotesDone: Date.now() });
}
/* ---------- HitPay is the truth (5 Nov, Malia paid by PayNow at 2:24am; our page asked HitPay a moment too early, was told
   "not paid yet", released her hold and sent her back – the money arrived, the booking didn't). Rules since then:
   a hold is never released without asking HitPay first; a paid hold is always booked, whichever path finds it
   (redirect, webhook, back button, the same guest picking again, the 10-minute timer, or the 5-minute sweep). ---------- */
async function hpPaid(env, h) {
  if (!h || !h.pr) return { paid: false, none: true };
  let pr = null;
  try { pr = await hitpay(envFor(env, h.data && h.data.pay), 'GET', '/payment-requests/' + h.pr); }
  catch (e) { const m = String(e.message || e).slice(0, 160); return /HitPay 404/.test(m) ? { paid: false, gone: true, err: m, none: true } : { paid: false, err: m }; }   /* 404 = that payment page was deleted */
  const want = Math.round(+(((h.data || {}).q || {}).total || 0) * 100);
  const good = (x) => /^(succeeded|completed|paid)$/i.test(String(x.status || '')) && (!want || Math.round(+x.amount * 100) === want);
  const pays = pr.payments || [];
  /* a payment still going through (not failed or cancelled): not paid YET – never release it (we used to delete the payment
     page here, and once it's deleted HitPay can't even tell us about the money any more: Malia, 5 Nov) */
  const inflight = !pays.some(good) && pays.some((x) => !/fail|cancel|void|refund|expire|requires_payment_method/i.test(String(x.status || '')));   /* requires_payment_method = card form opened, nothing sent yet (sandbox test 5 Nov) */
  /* the page can still be paid until its expiry (SGT): "open" until then */
  const expMs = pr.expiry_date ? Date.parse(String(pr.expiry_date).replace(' ', 'T').slice(0, 19) + '+08:00') : 0;
  const open = pr.status === 'pending' && expMs > Date.now() ? expMs : 0;
  return { paid: pr.status === 'completed' || pays.some(good), inflight, open, status: pr.status, payments: pays.map((x) => ({ id: x.id, status: x.status, amount: x.amount })) };
}
/* release a pending hold only if HitPay says it isn't paid; a paid one is booked instead */
async function safeRelease(env, ref, why) {
  const hb = book(env), h = await hb.get(ref);
  if (!h || h.status !== 'pending') return { released: false, status: h && h.status };
  const p = await hpPaid(env, h);
  if (p.paid) { const f = await finalize(env, ref, 'paid-' + why); return { released: false, paid: true, booked: !!f.ok }; }
  if ((p.err && !p.none) || p.inflight) return { released: false, unknown: true };   /* HitPay didn't answer, or a payment is going through: keep the hold */
  const r = await hb.release(ref, why);
  /* the payment page is NOT deleted any more: once deleted, HitPay can't tell us about money that arrives late (Malia).
     A late payment on a released hold is booked by the webhook or the sweep if the time is still free, else flagged for a refund. */
  if (r) await holdNotesClear(env, ref).catch(() => null);
  return { released: !!r };
}
/* every 5 minutes: holds from the last 6 hours that were released or are still waiting – paid at HitPay? book them now */
async function paidSweep(env) {
  const hb = book(env), out = [];
  const rows = await hb.rows(`SELECT ref FROM holds WHERE created > ? AND (status = 'released' OR (status = 'pending' AND created < ?)) AND pr != '' AND json_extract(data, '$.hpFinal') IS NULL ORDER BY created DESC LIMIT 40`, Date.now() - 6 * 3600e3, Date.now() - 3 * 60e3);
  /* a booking cut off half-way (page closed mid-booking): never rebooked by itself – a human looks (review 5 Nov) */
  for (const r of await hb.rows(`SELECT ref FROM holds WHERE status = 'booking' AND created > ? AND created < ? AND json_extract(data, '$.stuckAlert') IS NULL`, Date.now() - 86400e3, Date.now() - 10 * 60e3)) {
    await hb.patch(r.ref, { stuckAlert: Date.now() });
    await humanAlert(env, r.ref, '⚠️ Online booking stuck half-way', 'Paid online, but putting it into SimplyBook stopped half-way over 10 minutes ago. Check SimplyBook for ref ' + r.ref + ' and book it by hand if it is not there.').catch(() => null);
  }
  for (const r of rows) {
    const h = await hb.get(r.ref); if (!h) continue;
    const p = await hpPaid(env, h);
    /* HitPay has closed the page for good and nothing was paid: stop asking about it (keeps the sweep short on busy nights) */
    if (!p.paid && !p.inflight && !p.err && /^(expired|canceled|cancelled)$/i.test(String(p.status || '')) && !(p.payments || []).length && Date.now() - h.created > 20 * 60e3) { await hb.patch(r.ref, { hpFinal: p.status }); continue; }
    if (p.paid) { const f = await finalize(env, r.ref, 'sweep').catch((e) => ({ ok: false, err: String(e.message || e) })); out.push({ ref: r.ref, booked: !!f.ok, err: f.err || null }); }
  }
  if (out.length) await hb.kvSet('paidSweepLast', { t: Date.now(), out });
  return out;
}
async function holdSweep(env) {
  const hb = book(env), due = await hb.holdNotesDue(), out = [];
  for (const r of due) { try { await holdNotesDel(env, r.ids); await hb.patch(r.ref, { holdNotesDone: Date.now() }); out.push(r.ref); } catch (e) {} }
  return { cleared: out };
}
/* "needs a human" (owner, 3 Nov): every phone with alerts on, a red line in the control centre, and Telegram if set up */
async function humanAlert(env, ref, title, body) {
  const hb = book(env), L = (await hb.kvGet('human')) || [];
  let hid = (L.find((x) => x.ref === ref && x.title === title) || {}).id;
  if (!hid) { hid = Date.now().toString(36); L.unshift({ id: hid, ref, title, body, t: Date.now(), sorted: 0 }); await hb.kvSet('human', L.slice(0, 40)); }
  const h = ref ? await hb.get(ref).catch(() => null) : null, q = (h && h.data && h.data.q) || {};
  const at = q.date && q.time ? Date.parse(q.date + 'T' + q.time + ':00+08:00') : 0;
  const m = await logAlert(env, 'human', { title, body }, { type: 'human', hid, ref, unit: q.unit, room: q.room, s: at, e: at ? at + (q.hours || 0) * 3600e3 : 0, name: h && h.data.name, phone: h && h.data.phone, email: h && h.data.email, total: q.total, hours: q.hours, pay: h && h.data.pay });
  if (env.VAPID_JWK) {
    const subs = await hb.pushList();
    await Promise.all(subs.map(async (x) => hb.pushResult(x.id, await pushOne(env, x.sub, { kind: 'booking', title, body, tag: 'human-' + ref, url: m.url }))));
  }
  await staffAlert(env, title + '\n' + body).catch(() => null);
}

/* ---------- after payment: put the booking into SimplyBook (exactly once) ---------- */
/* Telegram is ONLY for the food workflow between Madd Pizza and Round2 (kitchen slip, pickup button – KITCHEN_CHAT below).
   Owner, 14 Nov 2026: no Telegram messages about bookings – Madd Pizza doesn't need to know them. This used to post booking
   alerts to a staff group (secret STAFF_CHAT, never set, so nothing was ever sent); it now never sends, whatever is set.
   Booking alerts go to the staff phones (control centre push) only. */
async function staffAlert(env, text) { return; }
async function finalize(env, ref, source) {
  const hb = book(env);
  let h = await hb.get(ref); if (!h) return { ok: false, err: 'unknown ref' };
  if (!(await hb.claim(ref))) {   /* the other caller (webhook / redirect) has it: only "booked" if it really is (owner, 3 Nov) */
    h = await hb.get(ref); const dn = h.data.done;
    if (!dn) return { ok: false, pending: true, h: h.data };
    return dn.problem ? { ok: false, err: dn.problem, h: h.data } : { ok: true, already: true, h: h.data };
  }
  const d = h.data, q = d.q;
  let result;
  try {
    if (h.status === 'released' && !(await isFree(env, q, ref))) {
      /* the same guest picked again after paying (Malia, 5 Nov): their newer UNPAID hold gives way to the paid one */
      for (const o of await hb.pendingFor(String(h.phone || ''), String(h.email || ''))) {
        if (o.ref === ref) continue;
        const oh = await hb.get(o.ref); if (!oh || (await hpPaid(env, oh)).paid) continue;
        if (await hb.release(o.ref, 'gaveway')) await holdNotesClear(env, o.ref).catch(() => null);
      }
      if (!(await isFree(env, q, ref))) throw new Error('slot was released and re-taken – refund needed');
    }
    if (env.DRY_RUN === '1') {
      await holdNotesClear(env, ref).catch(() => null);
      result = { dryRun: true, would: ['book', q.eventId, q.unit, 'client(' + d.email + ')', q.date, q.time + ':00', '(end + 15 min cleaning)', 0, { [PAX_FIELD]: String(d.pax) }] };
    } else {
      if (d.holdNotes && !d.holdNotesDone) await holdNotesClear(env, ref).catch(() => null);   /* our own block off, then book */
      const a0 = await admin(env), F = d.pay === 'test' && Array.isArray(env.__fail) ? env.__fail : [];
      /* test bench only (gm testbook, sandbox holds): SimplyBook "refuses" on purpose, to walk every fallback */
      const a = !F.length ? a0 : (m, p) => (F.includes(m) && !(m === 'addClient' && p && p[0] && p[0].name === 'Round2 online guest') ? Promise.reject(new Error(m + ': TEST – refused on purpose')) : a0(m, p));
      /* the contact: one per mobile number, renamed to the name typed on the page (owner, 16 Nov – replaces "every booking its
         own contact"); staff greet guests by the name on the booking. See sbContact. */
      /* ONE email per guest: SimplyBook emails once when the booking is made and again when it's confirmed. So the contact is
         made without the email, booked (that email goes nowhere), given the email, then confirmed → only the confirmation
         email reaches the guest. If SimplyBook won't take a contact without email, fall back to the normal way (2 emails). */
      /* the contact: made before payment (since 3 Nov), else now; then the typo-fixed email, an existing contact, the shared
         "Round2 online guest" contact. Each fallback is noted and staff are told. */
      const how = [];
      let cid = d.cid || null, late = !!d.cidLate;
      const cErr = [];
      if (!cid) { const c = await sbContact(a, d.name, d.email, d.phone, cErr).catch(() => null); if (c) { cid = c.cid; late = c.late; } }
      if (cErr.length) how.push('SimplyBook said: ' + cErr.join(' | '));
      if (!cid) { const fx = mailFix(d.email); if (fx) { cid = await a('addClient', [{ name: d.name, email: fx, phone: d.phone }]).catch(() => null); if (cid) { late = false; how.push('email fixed to ' + fx); } } }
      if (!cid) {
        const p8 = String(d.phone || '').replace(/\D/g, '').slice(-8);
        const found = Object.values((await a('getClientList', [d.email, 1]).catch(() => null)) || {})[0] || Object.values((await a('getClientList', [p8, 1]).catch(() => null)) || {})[0];
        if (found) { cid = found.id; late = false; how.push('their existing SimplyBook contact'); }
      }
      if (!cid) { cid = await sbGeneric(env, a).catch(() => null); if (cid) { late = false; how.push('the shared "Round2 online guest" contact – the guest gets no email'); } }
      /* SimplyBook's own bookings end 15 min after the session (its "buffer after" = cleaning time, e.g. 11:00–14:15 for 3 h),
         so ours do too – the calendar then blocks the cleaning time and nobody can book into it */
      const eB = mins(q.time) + q.hours * 60 + BUF, endDate = eB >= 1440 ? addDays(q.date, 1) : q.date;
      let bk = null, bErr = cid ? '' : 'no contact';
      for (let i = 0; cid && i < 2 && !(bk && bk.bookings && bk.bookings[0]); i++)
        bk = await a('book', [q.eventId, q.unit, cid, q.date, q.time + ':00', endDate, hhmm(eB) + ':00', 0, { [PAX_FIELD]: String(d.pax) }]).catch((e) => { bErr = String(e.message || e).slice(0, 100); return null; });
      const b0 = bk && bk.bookings && bk.bookings[0];
      if (!b0 || !b0.id) {   /* the very last resort: a note holds the room with the guest's phone and details */
        if (F.includes('note')) throw new Error('TEST – the calendar note was refused on purpose too');
        result = await noteBooking(env, d, q, ref);
        how.push('a calendar note holds the room (SimplyBook refused the booking: ' + (bErr || 'no answer') + ')');
      } else result = { bookingId: b0.id, code: b0.code };
      if (how.length) result.fallback = how;
      if (late && result.bookingId) result.email = await a('editClient', [cid, { name: d.name, email: d.email, phone: d.phone }]).then(() => 'ok').catch((e) => 'no: ' + String(e.message || e).slice(0, 60));
      /* SimplyBook's own guest bookings are confirmed; ours come in unconfirmed. Confirming sends the guest's one email. */
      /* (no confirm step: SimplyBook has no confirmBooking for our account – bookings made here are confirmed already; tested 3 Nov) */
      /* the details SimplyBook doesn't show: the name typed on the page (SimplyBook keeps an existing contact's name),
         what was really paid (SimplyBook shows the base service price) */
      const note = (d.pay === 'test' ? '*** TEST BOOKING (HitPay sandbox, nobody paid) – CANCEL IT ***\n' : '') + `Online booking (round2.sg) · paid $${q.total.toFixed(2)} via HitPay · ref ${ref}\nBooked as: ${d.name} · ${d.phone} · ${d.email} · ${d.pax} guests` +
        `\nGuest session ${q.time}–${q.end} (the SimplyBook end, ${hhmm(eB)}, includes 15 min cleaning)` +
        (q.hours > 3 ? `\nIncludes +${q.hours - 3}h extension (${q.time}–${q.end})` : '') + (d.msg ? `\nTV message: ${d.msg.kind}, ${d.msg.after} min after start` : '') +
        (d.agreed ? `\nAgreed to T&C, privacy policy and "non-cancellable, non-refundable" at ${new Date(d.agreed + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')}` : '') +
        (b0 && b0.code ? `\nBooking page: ${PUBLIC_BOOK}/b/${b0.code}` : '');   /* owner, 15 Nov: the guest's link in SimplyBook too */
      if (b0 && b0.id) result.comment = await a('setBookingComment', [b0.id, note]).then(() => 'saved').catch((e) => 'not saved: ' + String(e.message || e).slice(0, 80));
    }
    if (d.msg && !result.dryRun) result.tv = await tvMessage(env, d, q, ref, result.bookingId).catch((e) => ({ problem: String(e.message || e).slice(0, 120) }));
  } catch (err) { result = { problem: 'paid – booking not created: ' + String(err.message || err).slice(0, 150) }; }
  result.at = Date.now(); result.source = source;
  /* noise rule for online bookings straight away, not only when SimplyBook's callback comes (owner, 10 Nov: Anisah, 6 pax in
     Max on 11 Dec, booked online, didn't block Bella) */
  if (result.bookingId && !result.dryRun && +d.pax >= NOISE_PAX && NOISE[q.unit]) await noiseSync(env, [q.date], 'online booking').catch((e) => console.log('[noise] online ' + String(e.message || e).slice(0, 120)));
  await hb.done(ref, result);   /* first, so the guest's page shows the outcome straight away */
  await hb.kvSet('gapc', {}).catch(() => null); await hb.kvSet('gcal', null).catch(() => null);   /* the booking board asks SimplyBook afresh (its 2–10 min memory) */
  /* paid but not in SimplyBook (slot gone, SimplyBook down…): tell staff straight away so they can call / refund */
  const T = d.pay === 'test' ? 'TEST · ' : '';
  const who = `${q.unit === 11 ? 'Maximillion' : q.room} · ${q.date} ${q.time}–${q.end} (${q.hours}h) · paid $${q.total.toFixed(2)}\n${d.name} · ${d.phone} · ${d.email} · ref ${ref}`;
  if (result.problem) await humanAlert(env, ref, T + '⚠️ Paid online – NOT booked', result.problem + '\n' + who).catch(() => null);
  else if (result.fallback) await humanAlert(env, ref, T + (result.note ? '⚠️ Paid online – held by a NOTE only' : '⚠️ Online booking – check it'), 'Booked using ' + result.fallback.join('; ') + '\n' + who).catch(() => null);
  else if (result.email && result.email !== 'ok') await humanAlert(env, ref, T + '⚠️ Online booking – no email reached the guest', 'SimplyBook refused the email (' + result.email + '). Booked fine – WhatsApp them the details.\n' + who).catch(() => null);
  if (!result.problem && !result.dryRun) await staffAlert(env, `🎮 NEW ONLINE BOOKING\n${q.unit === 11 ? 'Maximillion' : q.room} · ${q.date} ${q.time}–${q.end} (${q.hours}h)\n${d.name} · ${d.pax} guests · ${d.phone}\nPaid $${q.total.toFixed(2)}${d.pay === 'test' ? ' (TEST – sandbox, cancel it)' : ''} · ref ${ref}${d.msg ? '\nTV message: ' + d.msg.kind : ''}`).catch(() => null);
  if (!result.problem && !result.dryRun) await paidStat(q, d).catch(() => null);
  d.done = result;
  return result.problem ? { ok: false, err: result.problem, h: d } : { ok: true, h: d };
}

/* website stats (Firebase /web, round2-tv-launcher docs/site-stats.md): +1 paid booking for today, per room, per length.
   Numbers only. The control centre's Website tab shows them next to the booking page's own counters. */
async function paidStat(q, d) {
  const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), inc = { '.sv': { increment: 1 } };
  const body = { board_paid: inc, ['board_paid_' + GM_ROOM[q.unit].replace('max', 'maximillion')]: inc, ['board_paid_len_' + q.hours]: inc };
  await fetch('https://round2-tv-default-rtdb.asia-southeast1.firebasedatabase.app/web/days/' + day + '.json', { method: 'PATCH', body: JSON.stringify(body) });
}

/* celebration message → the guest messages system (Make "GUEST MESSAGE LINKS"): a link for this booking, then the
   message on it. It then shows in the control centre's Guest messages like any other (staff can move or cancel it),
   and the guest can still change it at cue.round2.sg/CODE until it pops up. */
async function tvMessage(env, d, q, ref, bid) {
  if (!env.GM_STAFF) return { problem: 'no staff code' };
  const call = async (body) => {
    const t = await gmFwd(env, body); let j; try { j = JSON.parse(t); } catch (e) { throw new Error('Messages: ' + String(t).slice(0, 60)); }
    if (j.error) throw new Error(j.error); return j;
  };
  const start = Date.UTC(+q.date.slice(0, 4), +q.date.slice(5, 7) - 1, +q.date.slice(8, 10), +q.time.slice(0, 2), +q.time.slice(3, 5)) - 8 * 3600e3;
  const link = await call({ action: 'create', staff: env.GM_STAFF, room: GM_ROOM[q.unit], start, label: 'Online · ' + d.name.slice(0, 30) });
  const m = d.msg;
  await call({ action: 'submit', code: link.code, kind: m.kind, to: m.to, from: m.from, title: m.title, text: m.text, at: start + m.after * 60e3 });
  await book(env).qSet(link.code, GM_ROOM[q.unit], start + m.after * 60e3, start + q.hours * 3600e3).catch(() => null);
  await book(env).lSet(link.code, GM_ROOM[q.unit], start, start + 3 * 3600e3, bid).catch(() => null);
  await book(env).gmDrop('__LIST__').catch(() => null);
  return { code: link.code, at: start + m.after * 60e3 };
}

/* ---------- In session (control centre tab "In session"): today's sessions per room, and +1/+2/+3 hour extensions ----------
   An extension is ALWAYS recorded the way staff do it by hand (docs/booking-times.md "Extensions as calendar notes"):
   stacked 1-hour time-blocked SimplyBook notes tagged EXT, starting at the session's SimplyBook end (each hour already
   holds the 15-min cleaning). Vale and Atlas are one space: the twin room gets the same notes (tagged SYSTEM BLOCK), the
   same way the Make mirror blocks the twin with a SYSTEM BLOCK booking. Mirror blocks are never shown as sessions.
   Then "About 10 minutes to go" and "That's a wrap!" move to the new end (or are made if there were none), and the TV
   shows "+N CREDITS ADDED" (no OK needed unless staff tick it). Undo puts everything back. */
const SYS_CLIENTS = ['2472', '2476'];          /* Make mirror's SYSTEM BLOCK clients (in Atlas for a Vale booking, in Vale for an Atlas one) */
/* Vale/Atlas twin block as a time-blocked NOTE (14 Nov; before that a booking under clients 2472/2476 – those stay as they are) */
const MIR_RE = /SYSTEM\s*BLOCK\s*·\s*TWIN/i;
const mirMine = (x, bid) => x.k === 'n' && MIR_RE.test(x.name || '') && new RegExp('src b' + bid + '(?!\\d)').test(x.name || '');
/* every time-blocked or plain note between two dates – SimplyBook gives 200 a page; with twin blocks as notes a long range can
   pass that (latelist 46 days, the guest calendar 31 days) */
async function notesRange(s2, from, to) {
  const out = [];
  for (let p = 1; p <= 10; p++) {
    const nt = await s2('GET', '/admin/calendar-notes?filter[date_from]=' + from + '&filter[date_to]=' + to + '&on_page=200&page=' + p), P = (nt && nt.data) || [];
    for (const n of P) if (!out.some((x) => String(x.id) === String(n.id))) out.push(n);
    if (P.length < 200) break;
  }
  return out;
}
const SYS_RE = /SYSTEM\s*BLOCK/i, HOLD_RE = /ONLINE\s*HOLD/i, EXT_RE = /\bEXT\b/i, LATE_RE = /(?:\blate|·|BLOCK · \w+) till [0-9:]+[ap]m/i;   /* a control-centre session note: "· late till 1am" (late by its times) or "· till 7pm" (owner, 5 Nov: a 4–7pm session keyed in here isn't late); twin "SYSTEM BLOCK · Vale (late) till …". Not EXT notes. */
const sgMs0 = (t) => { const m = String(t || '').match(/(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - 8 * 3600e3 : 0; };
const sgStr = (ms) => new Date(ms + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
const sgDay = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const FB_BASE = 'https://round2-tv-default-rtdb.asia-southeast1.firebasedatabase.app/r2/';
const R2_TXT = {
  wrapup: { title: 'About 10 minutes to go', text: 'Just a heads-up: this session wraps up in about 10 minutes. A good time to save your game and gather your things. Thanks for playing with us!' },
  timeup: { title: 'That’s a wrap!', text: 'This session has come to an end. We hope you had a great time! Please save your game and gather your things, so we can get the room ready for the next guests. See you again soon!' },
};
/* one timer tick reads each day from SimplyBook once, shared by the 1-hour reminder, Auto wrap-up and the clean-up
   (env.__tick is only set on the timer's own env, so screens and buttons always read fresh) */
function sessDay(env, day) {
  const M = env.__tick; if (!M) return sessDay0(env, day);
  if (!M.has(day)) M.set(day, sessDay0(env, day).catch((e) => { M.delete(day); throw e; }));
  return M.get(day);
}
async function sessDay0(env, day) {
  const a = await admin(env), s2 = await sb2(env);
  const [bk, nt] = await Promise.all([
    a('getBookings', [{ booking_type: 'non_cancelled', date_from: addDays(day, -1), date_to: addDays(day, 1) }]),   /* through the next morning: +1h past midnight (overnight review 5 Nov) */
    s2('GET', '/admin/calendar-notes?filter[date_from]=' + addDays(day, -1) + '&filter[date_to]=' + addDays(day, 1) + '&on_page=200'),
  ]);
  const d0 = sgMs0(day + ' 00:00'), d1 = d0 + 86400e3 + 6 * 3600e3, items = [];
  for (const b of Object.values(bk || {})) {
    const s = sgMs0(b.start_date || b.start_date_time), e = sgMs0(b.end_date || b.end_date_time);
    if (!s || !e || e <= d0 || s >= d1 || !ROOMS[+b.unit_id]) continue;
    const name = String(b.client || b.client_name || ''), cid = String(b.client_id || '');
    items.push({ k: 'b', id: String(b.id), unit: +b.unit_id, s, e, name, cid, phone: String(b.client_phone || ''), sys: SYS_CLIENTS.includes(cid) || SYS_RE.test(name), code: String(b.code || '') });
  }
  for (const n of ((nt && nt.data) || [])) {
    const s = sgMs0(n.start_date_time), e = sgMs0(n.end_date_time), unit = +n.provider_id;
    if (!n.time_blocked || !s || !e || e <= d0 || s >= d1 || !ROOMS[unit]) continue;
    const txt = String(n.note || '');
    items.push({ k: 'n', id: String(n.id), unit, s, e, name: txt, sys: SYS_RE.test(txt), ext: EXT_RE.test(txt), blk: e - s > 12 * 3600e3 });
  }
  /* sessions = a booking (or a WhatsApp note) + the EXT notes stacked straight after it */
  const out = [];
  for (const u of Object.keys(ROOMS).map(Number)) {
    const its = items.filter((x) => x.unit === u && !x.blk).sort((x, y) => x.s - y.s), used = new Set();
    for (const it of its) {
      if (used.has(it) || (it.k === 'n' && it.ext)) continue;
      used.add(it); const S = { key: it.k + it.id, unit: u, room: GM_ROOM[u], name: it.name, k: it.k, sys: it.sys, phone: it.phone || '', s: it.s, e0: it.e, end: it.e, ext: [] };
      for (;;) { const nx = its.find((x) => !used.has(x) && x.k === 'n' && x.ext && Math.abs(x.s - S.end) <= 5 * 60e3); if (!nx) break; used.add(nx); S.ext.push({ id: nx.id, s: nx.s, e: nx.e, note: nx.name }); S.end = Math.max(S.end, nx.e); }
      out.push(S);
    }
    for (const it of its) if (!used.has(it)) out.push({ key: 'n' + it.id, unit: u, room: GM_ROOM[u], name: it.name, k: 'n', sys: it.sys, orphanExt: true, s: it.s, e0: it.e, end: it.e, ext: [] });
  }
  for (const S of out) S.guestEnd = S.end - BUF * 60e3;
  return { items, sessions: out.filter((S) => S.end > d0 && S.s < d0 + 86400e3) };
}
/* everything that would stand in the way of [from, to) in this room (and its twin), other than the session itself */
function sessClash(day, S, from, to) {
  const tw = MIRROR[S.unit], mine = new Set([S.key, ...S.ext.map((x) => 'n' + x.id)]), out = [];
  const twinSame = (x) => x.unit === tw && Math.abs(x.s - S.s) <= 5 * 60e3;   /* the twin's copy of this session (mirror block) */
  const twinChain = new Set(); if (tw) for (const T of day.sessions.filter((T) => twinSame(T))) { twinChain.add(T.key); T.ext.forEach((x) => twinChain.add('n' + x.id)); }
  for (const x of day.items) {
    if (x.unit !== S.unit && x.unit !== tw) continue;
    const key = x.k + x.id; if (mine.has(key) || twinChain.has(key)) continue;
    if (x.s < to && x.e > from) out.push({ room: ROOMS[x.unit][0], what: x.k === 'b' ? (x.sys ? 'twin room booking' : 'booking: ' + (x.name || 'guest')) : (HOLD_RE.test(x.name || '') ? 'an online guest is paying for this time (held ~10 min)' : MIR_RE.test(x.name || '') ? 'twin room booking' : (x.blk ? 'room blocked: ' : 'note: ') + (x.name || '').slice(0, 40)), s: x.s, e: x.e });
  }
  /* closing = 11:15pm of the shop night the session belongs to (12am–11am starts count as the night before), checked on
     the GUEST end like the booking page (a guest may end exactly at 11:15pm; the cleaning after it is fine) – time check 2 Nov */
  const closeT = sgMs0(sgDay(S.s - SHADOW_TILL * 60e3) + ' ' + hhmm(CLOSE));
  if (to - BUF * 60e3 > closeT + 60e3) out.push({ room: ROOMS[S.unit][0], what: 'past closing time (11:15pm)', s: closeT, e: to });
  return out;
}
/* the Round2 end-of-session messages for this room around a guest end time */
function sessMsgs(links, room, guestEnd) {
  const L = (links || []).filter((x) => /^R2/.test(x.key) && x.data && x.data.room === room && x.data.status === 'approved');
  const pick = (kind, at) => L.filter((x) => x.data.kind === kind && Math.abs(+x.data.at - at) <= 20 * 60e3).sort((a, b) => Math.abs(+a.data.at - at) - Math.abs(+b.data.at - at))[0] || null;
  const w = pick('wrapup', guestEnd - 10 * 60e3), t = pick('timeup', guestEnd);
  const one = (x) => x && { code: x.key, at: +x.data.at, kind: x.data.kind, onTv: x.data.onTv === 'yes' };
  return { wrapup: one(w), timeup: one(t) };
}
async function makeLinks(env, hb) {
  const L = (await hb.getMode()).msgLocal ? null : await hb.gmGet('__LIST__');
  let raw = L && L.exp > Date.now() && L.link && L.link.raw;
  if (!raw) raw = await gmList(env, hb);
  try { return JSON.parse(raw).links || []; } catch (e) { return []; }
}
async function insess(env, hb, f) {
  const now = Date.now(), day = /^\d{4}-\d\d-\d\d$/.test(f.day || '') ? f.day : sgDay(now - SHADOW_TILL * 60e3);
  const [D, links] = await Promise.all([sessDay(env, day), makeLinks(env, hb)]);
  /* the shop night (owner, 2 Nov): the list is one night – from 7am to 7am – so tonight's after-midnight sessions are on it
     all evening, and it only switches to the next day at 7am. Sessions before 7am of this date belong to last night
     (shown only while still running). */
  { const d0 = sgMs0(day + ' 00:00'); D.sessions = D.sessions.filter((S) => S.s >= d0 + SHADOW_TILL * 60e3 || S.guestEnd > now);
    const D2 = await sessDay(env, addDays(day, 1)), n0 = sgMs0(addDays(day, 1) + ' 00:00');
    for (const S of D2.sessions) if (S.s >= n0 && S.s < n0 + SHADOW_TILL * 60e3 && !D.sessions.some((x) => x.key === S.key)) D.sessions.push(S);
    for (const it of D2.items) if (!D.items.some((x) => x.k === it.k && x.id === it.id)) D.items.push(it); }
  const rooms = {};
  for (const u of Object.keys(ROOMS)) rooms[GM_ROOM[u]] = { unit: +u, name: ROOMS[u][0], twin: MIRROR[u] ? GM_ROOM[MIRROR[u]] : null, sessions: [] };
  for (const S of D.sessions) {
    if (S.sys) continue;                        /* mirror blocks (SYSTEM BLOCK) aren't sessions: the booking shows in its own room */
    const st = now < S.s ? 'next' : now < S.guestEnd ? 'now' : now < S.end ? 'cleaning' : 'done';
    const after = D.items.filter((x) => (x.unit === S.unit || x.unit === MIRROR[S.unit]) && x.s >= S.end - 5 * 60e3 && !(x.k === 'n' && x.ext && x.unit === S.unit) && !(x.unit === MIRROR[S.unit] && x.sys)).sort((a, b) => a.s - b.s)[0];
    rooms[S.room].sessions.push({ key: S.key, k: S.k, name: S.name, phone: S.phone, start: S.s, bookedEnd: S.e0 - BUF * 60e3, guestEnd: S.guestEnd, sbEnd: S.end, ext: S.ext, orphanExt: !!S.orphanExt, st, nextAt: after ? after.s : null, msgs: sessMsgs(links, S.room, S.guestEnd) });
  }
  return { ok: true, day, now, rooms, recent: (await hb.extList()).filter((r) => !/^ZZTEST/.test(r.name || '')).slice(0, 60) };   /* tonight + History; System check tests left out */
}
/* 12-hour clock for note text: 12am, 11:30pm */
function clock12(ms) { const d = new Date(ms + 8 * 3600e3), H = d.getUTCHours(), M = d.getUTCMinutes(); return ((H % 12) || 12) + (M ? ':' + String(M).padStart(2, '0') : '') + (H < 12 ? 'am' : 'pm'); }
/* which note an extension stretches: the session's last EXT note (else a new one); in the twin, the EXT/SYSTEM BLOCK note
   that ends where the session ends now (else a new one) */
function extNotePlan(D, S, to) {
  const last = S.ext.length ? S.ext[S.ext.length - 1] : null, tw = MIRROR[S.unit];
  /* a Late session note (owner, 1 Nov): no EXT note – the note itself is stretched and its text rewritten
     ("karen 2 pax · late till 1am"), so the part SimplyBook shows before 12am tells the new end. Bookings and
     ordinary notes keep the EXT note. Same for its Vale/Atlas twin ("SYSTEM BLOCK · Vale late till …"). */
  if (S.k === 'n' && !last && LATE_RE.test(S.name)) {
    const main = { unit: S.unit, late: true, edit: { id: S.key.slice(1), s: S.s, e: S.e0, note: S.name } };
    let twin = null;
    if (tw) {
      const t = D.items.filter((x) => x.unit === tw && x.k === 'n' && x.sys && LATE_RE.test(x.name) && Math.abs(x.s - S.s) <= 5 * 60e3 && Math.abs(x.e - S.end) <= 5 * 60e3)[0];
      twin = t ? { unit: tw, twin: true, late: true, edit: { id: t.id, s: t.s, e: t.e, note: t.name } } : { unit: tw, twin: true, edit: null };
    }
    return { main, twin };
  }
  const main = { unit: S.unit, edit: last ? { id: String(last.id), s: last.s, e: last.e, note: last.note } : null };
  let twin = null;
  if (tw) {
    const t = D.items.filter((x) => x.unit === tw && x.k === 'n' && !x.blk && x.ext && Math.abs(x.e - S.end) <= 5 * 60e3).sort((a, b) => b.e - a.e)[0];
    twin = { unit: tw, twin: true, edit: t ? { id: t.id, s: t.s, e: t.e, note: t.name } : null };
  }
  return { main, twin };
}
/* put SimplyBook notes back: delete the ones made, restore the ones stretched */
async function extRevert(s2, list) {
  const probs = [];
  for (const n of (list || []).slice().reverse()) {
    try {
      if (n.made || !n.was) await s2('DELETE', '/admin/calendar-notes/' + n.id);
      else await s2('PUT', '/admin/calendar-notes/' + n.id, { provider_id: n.unit, service_id: null, start_date_time: sgStr(n.was.s), end_date_time: sgStr(n.was.e), note_type_id: 1, note: n.was.note, mode: 'provider', time_blocked: true });
    } catch (e) { probs.push('note ' + n.id + ': ' + String(e.message || e).slice(0, 60)); }
  }
  return probs;
}
async function extend(env, hb, f) {
  const now = Date.now(), test = !!f.test, day = /^\d{4}-\d\d-\d\d$/.test(f.day || '') ? f.day : sgDay(now - SHADOW_TILL * 60e3), today = day === sgDay(now - SHADOW_TILL * 60e3);
  const h = +f.hours, ack = f.ack === 'yes';
  if (![1, 2, 3].includes(h)) return { error: 'Pick +1, +2 or +3 hours.' };
  /* the tab's Test button: just the banner, on the TV staff picked (use an empty room) – nothing else changes */
  if (test && !f.key) {
    const room = String(f.room || ''); if (!Object.values(GM_ROOM).includes(room)) return { error: 'Pick a room for the test.' };
    const banner = { title: '+' + h + ' CREDIT' + (h > 1 ? 'S' : '') + ' ADDED', text: 'Your session has been extended by ' + h + ' hour' + (h > 1 ? 's' : '') + '.', ack };
    return { ok: true, test: true, banner: await sessBanner(env, room, banner, true, hb) };
  }
  let D = await sessDay(env, day), S = D.sessions.find((x) => x.key === String(f.key || ''));
  if (!S) { const D2 = await sessDay(env, addDays(day, 1)), S2 = D2.sessions.find((x) => x.key === String(f.key || '')); if (S2) { D = D2; S = S2; } }   /* tonight's after-midnight session */
  if (!S || S.sys) return { error: 'That session isn’t in SimplyBook any more. Refresh.' };
  if (f.end && +f.end !== S.end) return { error: 'This session changed since you looked (someone already extended it?). Refresh and check.' };
  { const nd = sgDay(S.end + h * 3600e3); if (nd !== sgDay(S.s)) { const Dx = await sessDay(env, nd); for (const it of Dx.items) if (!D.items.some((x) => x.k === it.k && x.id === it.id)) D.items.push(it); } }   /* an extension past midnight sees the next day's notes/bookings too */
  const from = S.end, to = S.end + h * 3600e3, newGuest = to - BUF * 60e3, tw = MIRROR[S.unit];
  const clash = sessClash(D, S, from, to);
  const links = today ? await makeLinks(env, hb) : [];
  const old = sessMsgs(links, S.room, S.guestEnd);
  const plan = { room: ROOMS[S.unit][0], twin: tw ? ROOMS[tw][0] : null, name: S.name, hours: h, guestEndWas: S.guestEnd, guestEnd: newGuest, sbEnd: to,
    notes: [{ s: from, e: to }], note: extNotePlan(D, S, to),
    wrapup: { at: newGuest - 10 * 60e3, was: old.wrapup && old.wrapup.at, make: !old.wrapup }, timeup: { at: newGuest, was: old.timeup && old.timeup.at, make: !old.timeup },
    banner: { title: '+' + h + ' CREDIT' + (h > 1 ? 'S' : '') + ' ADDED', text: 'Your session has been extended by ' + h + ' hour' + (h > 1 ? 's' : '') + '.', ack }, clash };
  if (test) {   /* test: nothing in SimplyBook or the message queue changes; only this room's TV shows the banner (marked TEST) */
    const b = await sessBanner(env, S.room, plan.banner, true, hb);
    return { ok: true, test: true, plan, banner: b };
  }
  if (f.dry) return { ok: true, dry: true, plan };
  if (clash.length && f.force !== 'yes') return { ok: false, clash: true, plan };
  /* ONE note per room (owner, 31 Oct: easy to read on the phone): the session's EXT note is stretched to the new end and
     its text rewritten ("EXT till 12am · Amanda"); only if there's none yet is one made. Same for the Vale/Atlas twin. */
  const s2 = await sb2(env), done = [], who = (S.name || 'guest').replace(/\s+/g, ' ').trim().split(' ')[0].slice(0, 14);
  const body = (unit, st, en, text) => ({ provider_id: unit, service_id: null, start_date_time: sgStr(st), end_date_time: sgStr(en), note_type_id: 1, note: text, mode: 'provider', time_blocked: true });
  try {
    for (const N of [plan.note.main, plan.note.twin].filter(Boolean)) {
      const text = N.late ? String(N.edit.note).replace(LATE_RE, (m) => { const x = m.replace(/till [0-9:]+[ap]m/i, 'till ' + clock12(N.twin ? to : newGuest)); return lateSess(S.s, newGuest) && !/\blate till/i.test(x) ? x.replace(/till /i, 'late till ') : x; })
        : N.twin ? 'SYSTEM BLOCK · EXT ' + ROOMS[S.unit][0] + ' till ' + clock12(to) : 'EXT till ' + clock12(newGuest) + ' · ' + who;
      if (N.edit) {
        await s2('PUT', '/admin/calendar-notes/' + N.edit.id, body(N.unit, N.edit.s, to, text));
        done.push({ unit: N.unit, id: N.edit.id, was: { s: N.edit.s, e: N.edit.e, note: N.edit.note } });
      } else {
        const r = await s2('POST', '/admin/calendar-notes', body(N.unit, from, to, text));
        done.push({ unit: N.unit, id: String(r.id), made: true });
      }
    }
  } catch (e) {
    await extRevert(s2, done);
    return { error: 'SimplyBook didn’t take the extension, nothing was changed: ' + String(e.message || e).slice(0, 120) };
  }
  const made = done;
  const rec = { room: S.room, unit: S.unit, key: S.key, name: S.name, hours: h, notes: made, guestEndWas: S.guestEnd, guestEnd: newGuest, moved: [], created: [], problems: [] };
  if (today) {
    const md = await hb.getMode(), autoOn = !!md.autoEnd && !(md.autoOff || []).includes(S.key);
    const call = async (body) => { const t = await gmFwd(env, Object.assign({ staff: env.GM_STAFF }, body)); let j = null; try { j = JSON.parse(t); } catch (e) {} if (!j || j.error) throw new Error((j && j.error) || 'Make didn’t answer'); return j; };
    for (const kind of ['wrapup', 'timeup']) {
      const at = plan[kind].at, cur = old[kind];
      try {
        if (cur) { await call({ action: 'move', code: cur.code, start: at, room: S.room }); rec.moved.push({ code: cur.code, from: cur.at, to: at }); }
        else if (f.msgs === 'no' || autoOn) continue;   /* toggle off, or Auto wrap-up handles it (no Make): don't add new ones – existing ones still move */
        else { const j = await call({ action: 'r2', room: S.room, kind, to: '', from: 'The Round2 team', title: R2_TXT[kind].title, text: R2_TXT[kind].text, ack: 'yes', at }); rec.created.push({ code: j.code || j.key || '', at, kind }); }
      } catch (e) { rec.problems.push(kind + ': ' + String(e.message || e).slice(0, 80)); }
    }
    await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null);
    rec.banner = await sessBanner(env, S.room, plan.banner, false, hb);
  }
  const id = 'x' + now.toString(36);
  await hb.extPut(id, rec);
  await autoRun(env, 'extended').catch(() => null);   /* Auto wrap-up follows the new end straight away */
  await shadowSync(env, [sgDay(S.s - SHADOW_TILL * 60e3)]).catch(() => null);   /* the 11:30pm label shows the new end */
  return { ok: true, id, plan, done: rec };
}
/* In session › "+ Late session" (owner, 1 Nov): a WhatsApp / walk-in session keyed in by staff, including ones running
   past midnight (SimplyBook's own calendar closes at midnight; its API takes notes past it). The engine writes ONE
   calendar note from arrival to guest end + 15 min cleaning, text "<name> <pax> pax · late till 1am · control centre",
   so In session, the 1-hour reminder, +1h and "That's a wrap!" read it like any session. Vale/Atlas: the twin gets a
   SYSTEM BLOCK note too. dry=1 → the plan and any clash, nothing written. */
/* ===== Auto end-of-session messages (owner, 1 Nov) =====
   Switch (TV messages › Auto end messages, staff code): when on, every session today – SimplyBook bookings and calendar
   notes, late sessions too – gets "About 10 minutes to go" (guest end − 10 min) and "That's a wrap!" (guest end) as
   soon as the engine sees it, and they're kept in sync every 10 minutes and on every SimplyBook change:
   new session → added; moved / extended → moved; gone (cancelled, note deleted) → cancelled.
   NO MAKE (owner, 1 Nov: Make credits): the engine keeps its own schedule (Durable Object table autoq) and its alarm
   writes the message straight to the room's TV in Firebase, like the 5-minute reminder; a guest message not OK'd yet
   goes first. Messages someone already set (+1h, Late session, Round2 messages) are left alone, never doubled; while the
   switch is on, +1h and Late session don't add new ones themselves. A session can be set to "off". Skips SYSTEM BLOCKs
   and stray EXT notes. More than 4 sessions gone at once → nothing cancelled, logged. */
async function autoRun(env, why) {
  const hb = book(env), mode = await hb.getMode();
  if (!mode.autoEnd || !env.GM_STAFF) return { off: true };
  if (!(await hb.autoLock(true))) return { busy: true };   /* one run at a time (cron + SimplyBook ping together) */
  try { return await autoRun2(env, hb, mode, why); } finally { await hb.autoLock(false); }
}
async function autoRun2(env, hb, mode, why) {
  const now = Date.now(), sg = new Date(now + 8 * 3600e3), hm = sg.getUTCHours() * 60 + sg.getUTCMinutes(), today = sgDay(now);
  /* the shop night (owner, 2 Nov): tonight = this date from 7am + tomorrow's sessions before 7am; switches at 7am */
  const N = sgDay(now - SHADOW_TILL * 60e3), days = [N];
  const sess = [];
  for (const S of (await sessDay(env, N)).sessions) if (!S.sys && !S.orphanExt && ROOMS[S.unit] && !sess.some((x) => x.key === S.key)) sess.push(S);
  const tm = addDays(N, 1), m0 = sgMs0(tm + ' 00:00'), allTm = new Set();
  for (const S of (await sessDay(env, tm)).sessions) { allTm.add(S.key); if (S.s >= m0 && S.s < m0 + SHADOW_TILL * 60e3 && !S.sys && !S.orphanExt && ROOMS[S.unit] && !sess.some((x) => x.key === S.key)) sess.push(S); }
  days.push(tm);
  const off = new Set(mode.autoOff || []), rows = await hb.autoAll(), q = await hb.qList(), log = { t: now, why, made: 0, moved: 0, cancelled: 0, adopted: 0, problems: [] };
  const own = new Set(rows.filter((r) => r.code).map((r) => r.code)), pending = (r) => !r.sent || (r.code && r.at > now);
  const call = async (body) => { const t = await gmFwd(env, Object.assign({ staff: env.GM_STAFF }, body)); let j = null; try { j = JSON.parse(t); } catch (e) {} if (!j || j.error) throw new Error((j && j.error) || 'no answer'); return j; };
  for (const S of sess) {
    if (S.guestEnd <= now + 60e3) continue;
    const mine = rows.filter((r) => r.key === S.key);
    if (off.has(S.key)) { if (mine.some(pending)) { await hb.autoDel(S.key); log.cancelled++; } continue; }
    /* someone already set Round2 messages for this end (+1h, Late session, Round2 messages): leave it to those */
    const byHand = q.filter((m) => /^R2/.test(m.code) && !own.has(m.code) && m.room === S.room && (Math.abs(m.at - S.guestEnd) <= 5 * 60e3 || Math.abs(m.at - (S.guestEnd - 10 * 60e3)) <= 5 * 60e3));
    if (byHand.length && !mine.length) { log.adopted++; continue; }
    for (const kind of ['wrapup', 'timeup']) {
      const at = kind === 'wrapup' ? S.guestEnd - 10 * 60e3 : S.guestEnd, r = mine.find((x) => x.kind === kind);
      /* (owner, 20 Nov: reanne moved Bella → Max, no wrap in Max) its message was cancelled behind its back: still to come but no
         longer in the TV queue. Not made again (staff may have cancelled it on purpose) – logged so the Auto page shows it. */
      if (r && r.code && r.at > now + 60e3 && !q.some((m) => m.code === r.code) && !log.problems.some((x) => x.indexOf(r.code) >= 0)) log.problems.push(S.room + ' ' + kind + ': ' + r.code + ' was cancelled outside Auto (not on the TV)');
      if (r && r.code && r.at === at && r.room === S.room) continue;
      if (r && (r.code ? r.at <= now : r.sent === 1) ) continue;   /* already on the TV */
      if (at <= now) continue;
      try {
        if (r && r.code) { await call({ action: 'move', code: r.code, start: at, room: S.room }); await hb.autoPut(S.key, kind, S.room, sgDay(S.s), at, S.guestEnd, r.code); log.moved++; }
        else {
          const j = await call({ action: 'r2', room: S.room, kind, to: '', from: 'The Round2 team', title: R2_TXT[kind].title, text: R2_TXT[kind].text, ack: 'yes', at, label: 'auto' });
          await hb.autoPut(S.key, kind, S.room, sgDay(S.s), at, S.guestEnd, j.code); log.made++;
        }
      } catch (e) { log.problems.push(S.room + ' ' + kind + ': ' + String(e.message || e).slice(0, 60)); }
    }
  }
  /* sessions that are gone (cancelled / deleted) – only for the days just read */
  const keys = [...new Set(rows.filter((r) => days.includes(r.day) && pending(r) && r.gend > now && !sess.some((S) => S.key === r.key) && !(r.day === tm && allTm.has(r.key))).map((r) => r.key))];   /* tomorrow's daytime sessions aren't "gone", just not tonight */
  if (keys.length > 4) log.problems.push(keys.length + ' sessions vanished at once – nothing cancelled, check SimplyBook');
  else for (const k of keys) { await hb.autoDel(k); log.cancelled++; }
  if (log.made || log.moved || log.cancelled) { await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null); }
  if (log.made || log.moved || log.cancelled || log.problems.length || why !== 'cron') await hb.kvSet('autoLast', log);
  return log;
}
/* the Auto end messages page: the switch, and today's sessions with their two messages */
async function autoApi(env, hb, f) {
  const mode = await hb.getMode();
  if (f.set === 'on' || f.set === 'off') { mode.autoEnd = f.set === 'on'; mode.autoBy = String(f.by || '').slice(0, 30); mode.autoT = Date.now(); await hb.setMode(mode); if (mode.autoEnd) await autoRun(env, 'switched on'); else await hb.autoClear(); }
  if (f.key && (f.sess === 'on' || f.sess === 'off')) { const s2 = new Set(mode.autoOff || []); if (f.sess === 'off') s2.add(String(f.key)); else s2.delete(String(f.key)); mode.autoOff = [...s2].slice(-200); await hb.setMode(mode); if (f.sess === 'off') await hb.autoDel(String(f.key)); if (mode.autoEnd && f.sess === 'on') await autoRun(env, 'session on'); }
  if (f.run) await autoRun(env, 'run now');
  const now = Date.now(), N = sgDay(now - SHADOW_TILL * 60e3), days = [N], m2 = await hb.getMode();   /* the shop night (7am to 7am) */
  const recs = await hb.autoAll(), off = new Set(m2.autoOff || []), list = [];
  const tm = addDays(N, 1), m0 = sgMs0(tm + ' 00:00'); days.push(tm);   /* tonight's after-midnight sessions too */
  /* lite=1 (System check › Light check, 16 Nov): heartbeat + SimplyBook counters only – the session list costs 2 SimplyBook
     requests a day looked at, and the light check must cost none */
  for (const d of (f.lite === '1' ? [] : days)) for (const S of (await sessDay(env, d)).sessions) {
    if (S.sys || S.orphanExt || !ROOMS[S.unit] || list.some((x) => x.key === S.key)) continue;
    if (d === tm && !(S.s >= m0 && S.s < m0 + SHADOW_TILL * 60e3)) continue;
    const mine = recs.filter((x) => x.key === S.key), w = mine.find((x) => x.kind === 'wrapup'), t = mine.find((x) => x.kind === 'timeup');
    list.push({ key: S.key, room: S.room, unit: S.unit, name: String(S.name || '').slice(0, 40), k: S.k, s: S.s, guestEnd: S.guestEnd, done: S.guestEnd <= now, off: off.has(S.key),
      msgs: mine.length ? { w: !!w, t: !!t, wAt: w && w.at, tAt: t && t.at, wSent: !!w && (w.code ? w.at <= now : w.sent === 1), tSent: !!t && (t.code ? t.at <= now : t.sent === 1), wCode: w && w.code, tCode: t && t.code, own: true, synced: !!t && t.gend === S.guestEnd } : null });
  }
  const q = await hb.qList(), own = new Set(recs.filter((r) => r.code).map((r) => r.code));
  for (const x of list) if (!x.msgs && q.some((m) => /^R2/.test(m.code) && !own.has(m.code) && m.room === x.room && (Math.abs(m.at - x.guestEnd) <= 5 * 60e3 || Math.abs(m.at - (x.guestEnd - 10 * 60e3)) <= 5 * 60e3))) x.msgs = { w: true, t: true, own: false, synced: true };
  return { ok: true, on: !!m2.autoEnd, by: m2.autoBy || '', t: m2.autoT || 0, now, last: await hb.kvGet('autoLast'), cronLast: await hb.kvGet('cronLast'), cronPrev: await hb.kvGet('cronPrev'), sbToday: await hb.kvGet('sbn:' + sgDay(now)), sbBy: await hb.kvGet('sbb:' + sgDay(now)), sbYesterday: await hb.kvGet('sbn:' + addDays(sgDay(now), -1)), orphanLast: await hb.kvGet('orphanLast'), sessions: list.sort((a, b) => a.guestEnd - b.guestEnd) };
}
const sgDayName = (ms) => new Date(ms + 8 * 3600e3).toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(/,/g, '');
async function late(env, hb, f) {
  const unit = +f.unit, day = String(f.day || ''), st = String(f.start || ''), en = String(f.end || '');
  if (!ROOMS[unit]) return { error: 'Pick a room.' };
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d\d:\d\d$/.test(st) || !/^\d\d:\d\d$/.test(en)) return { error: 'Pick the date, arrival time and end time.' };
  if (+st.slice(3) % 15 || +en.slice(3) % 15) return { error: 'Times go in 15-minute steps (like bookings).' };
  const name = String(f.name || '').replace(/\s+/g, ' ').trim().slice(0, 40), pax = Math.max(0, Math.min(20, parseInt(f.pax, 10) || 0));
  if (!name) return { error: 'Type the guest’s name.' };
  if (!pax) return { error: 'Type how many pax (it decides the room set-up and controllers).' };
  const s = sgMs0(day + ' ' + st); let guestEnd = sgMs0(day + ' ' + en); if (guestEnd <= s) guestEnd += 86400e3;   /* end after midnight */
  const blockEnd = guestEnd + BUF * 60e3, hrs = (guestEnd - s) / 3600e3;
  if (hrs < 0.5 || hrs > 12) return { error: 'That’s ' + (Math.round(hrs * 10) / 10) + ' hours – check the times.' };
  if (s < Date.now() - 12 * 3600e3 || s > Date.now() + 120 * 86400e3) return { error: 'That date is too far back or ahead.' };
  /* clash: anything already in this room (or its twin) between arrival and the end of cleaning */
  const days = [day]; if (sgDay(blockEnd - 1) !== day) days.push(sgDay(blockEnd - 1));
  const items = []; for (const d of days) for (const it of (await sessDay(env, d)).items) if (!items.some((x) => x.k === it.k && x.id === it.id)) items.push(it);
  const tw = MIRROR[unit], room = ROOMS[unit][0];
  /* change an existing session (Upcoming late sessions › Change): its own notes don't count as a clash, and they're
     replaced by the new one (put back if SimplyBook refuses the new one) */
  const old = f.replace ? await lateFind(env, String(f.replace), String(f.oldDay || '')) : null;
  if (f.replace && !old) return { error: 'That session isn’t in SimplyBook any more. Refresh the list.' };
  const skip = new Set(old ? old.notes.map((n) => n.id) : []);
  const clash = items.filter((it) => (it.unit === unit || it.unit === tw) && it.s < blockEnd && it.e > s && !(it.k === 'n' && skip.has(it.id)))
    .map((it) => ({ room: ROOMS[it.unit][0], what: it.k === 'b' ? 'booking' : HOLD_RE.test(it.name || '') ? 'online guest paying (held ~10 min)' : it.blk ? 'room blocked' : 'note', name: String(it.name || '').slice(0, 40), from: clock12(it.s), to: clock12(it.e) }));
  /* the room must also be open in SimplyBook (day off, break, closed): the booking page asks SimplyBook the same thing
     (system check 2 Nov: Kaeden had no free slots online but Late session saw nothing). Only the part inside opening
     hours can be checked; past closing is staff's call. Not for Change (its own old note would count). */
  if (!f.replace && !clash.some((c) => c.room === room)) {
    const d0 = sgMs0(day + ' 00:00'), sM = (s - d0) / 60e3, eM = Math.min((blockEnd - d0) / 60e3, CLOSE);
    if (sM >= 11 * 60 && sM < CLOSE && eM > sM) {
      try {
        const ph = await holidays(), dow = new Date(day + 'T00:00:00Z').getUTCDay(), dt = dow === 0 || dow === 5 || dow === 6 || ph.has(day) ? 'peak' : 'off';
        const gaps = await gapsFor(await pub(env), day, unit, dt);
        if (!gaps.some(([a, b]) => a <= sM && b >= eM)) clash.push({ room, what: 'SimplyBook', name: 'shows ' + room + ' closed or unavailable then (day off, break or block)', from: clock12(s), to: clock12(d0 + eM * 60e3) });
      } catch (e) {}
    }
  }
  const lateW = lateSess(s, guestEnd) ? 'late till ' : 'till ';   /* "late" only when the times are late (owner, 5 Nov) */
  const text = name + ' ' + pax + ' pax · ' + lateW + clock12(guestEnd) + ' · control centre';
  /* "About 10 minutes to go" + "That's a wrap!" on the TV (toggle, default on): only for sessions starting within 24 h,
     so a session cancelled days later doesn't leave messages behind on an empty room's TV */
  const autoOn = !!(await hb.getMode()).autoEnd;
  const wantMsgs = f.msgs !== 'no' && !autoOn, soonEnough = s - Date.now() < 24 * 3600e3 && guestEnd > Date.now() + 10 * 60e3;
  const plan = { room, twin: tw ? ROOMS[tw][0] : null, name, pax, arrives: clock12(s), guestEnd: clock12(guestEnd), blockEnd: clock12(blockEnd), hours: Math.round(hrs * 100) / 100,
    nextDay: sgDay(guestEnd) !== day, arrivesDay: sgDayName(s), leavesDay: sgDayName(guestEnd), text, clash, msgs: f.msgs === 'no' ? 'off' : autoOn ? 'auto' : wantMsgs ? (soonEnough ? { wrapup: clock12(guestEnd - 10 * 60e3), timeup: clock12(guestEnd) } : 'later') : 'off' };
  /* REAL BOOKING FIRST (owner, 12 Nov): inside opening hours (start 11am–8:15pm, guest leaves by 11:15pm the same day), 3–6 whole
     hours, nothing in the way and the guest's mobile typed → a proper SimplyBook booking: it gets a booking code, the guest's
     booking page (/b/<code>: TV message, receipt, rescheduling) and – with an email – SimplyBook's confirmation email.
     Anything else (late, odd lengths, clashes, Change) stays a note, exactly as before. */
  const phone = String(f.phone || '').replace(/[^\d+]/g, ''), email = String(f.email || '').trim().slice(0, 80), p8 = phone.replace(/\D/g, '').slice(-8);
  const stM = (s - sgMs0(day + ' 00:00')) / 60e3, geM = (guestEnd - sgMs0(day + ' 00:00')) / 60e3;
  const noteWhy = f.replace ? 'change of a session' : f.kind === 'note' ? 'staff chose a note' : p8.length < 8 ? 'no mobile number' : ![3, 4, 5, 6].includes(hrs) ? 'not 3–6 whole hours' : stM < 660 || stM > 1215 || geM > CLOSE ? 'outside opening hours (late)' : clash.length ? 'something in the way' : '';
  /* owner, 16 Nov: no email (or one that doesn't look right) → STILL a real booking, with a random stand-in email nobody reads
     (example.com never delivers – SimplyBook's confirmation email goes nowhere, nobody at Round2 is notified). The guest gets
     the booking page link on WhatsApp instead, with self-rescheduling like online guests. */
  const emailOk = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), standIn = !emailOk;
  const sbEmail = emailOk ? email : '';   /* sbContact keeps the number's contact, or gives a new one a placeholder (16 Nov) */
  /* owner, 15 Nov (kikay: no email → the shared "Round2 online guest" contact): a booking with the guest's own contact first;
     no email, or SimplyBook refuses the contact → a NOTE (2nd option); the shared Round2 contact only if the note is refused too */
  const bookable = !noteWhy;
  plan.as = noteWhy ? 'note' : 'booking'; plan.whyNote = noteWhy; plan.standIn = standIn; plan.badEmail = !!email && !emailOk;
  if (!noteWhy) { try { const q0 = await quote(env, { unit, date: day, time: st, hours: hrs }); plan.price = q0.total; } catch (e) { plan.as = 'note'; plan.whyNote = String(e.message || e).slice(0, 60); } }
  if (f.dry) return { ok: true, dry: true, plan };
  if (clash.length && f.force !== 'yes') return { ok: false, clash: true, plan };
  if (plan.as === 'booking') {
    const r = await lateBooking(env, hb, { unit, day, st, hrs, name, pax, phone, email: sbEmail, standIn, by: String(f.by || '').slice(0, 30), msgs: f.msgs }).catch((e) => ({ error: String(e.message || e).slice(0, 160) }));
    if (r.ok) {
      const msgs = [];
      if (wantMsgs && soonEnough) {
        for (const kind of ['wrapup', 'timeup']) {
          const at = kind === 'wrapup' ? guestEnd - 10 * 60e3 : guestEnd;
          try { const t = await gmFwd(env, { staff: env.GM_STAFF, action: 'r2', room: GM_ROOM[unit], kind, to: '', from: 'The Round2 team', title: R2_TXT[kind].title, text: R2_TXT[kind].text, ack: 'yes', at }); let j = null; try { j = JSON.parse(t); } catch (e) {} msgs.push(j && !j.error ? { kind, at, ok: true } : { kind, at, problem: (j && j.error) || 'Make didn’t answer' }); } catch (e) { msgs.push({ kind, at, problem: String(e.message || e).slice(0, 80) }); }
        }
        await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null);
      }
      return { ok: true, plan, booking: r, msgs, notes: [] };
    }
    plan.as = 'note'; plan.whyNote = 'SimplyBook refused the booking (' + (r.error || 'no answer') + ') – saved as a note instead';
  }

  const s2 = await sb2(env), done = [];
  const body = (u, txt) => ({ provider_id: u, service_id: null, start_date_time: sgStr(s), end_date_time: sgStr(blockEnd), note_type_id: 1, note: txt, mode: 'provider', time_blocked: true });
  if (old) {
    const pr = await lateDel(s2, old.notes);
    if (pr.length) { await lateRestore(s2, old.notes.filter((n) => !pr.some((x) => x.startsWith('note ' + n.id + ':'))), hb).catch(() => null); return { error: 'SimplyBook didn’t let go of the old note, nothing was changed: ' + pr.join('; ').slice(0, 120) }; }
    await lateMsgsCancel(env, hb, old.S).catch(() => null);
  }
  try {
    const r = await s2('POST', '/admin/calendar-notes', body(unit, text)); done.push({ unit, id: String(r.id), made: true });
    if (tw) { const r2 = await s2('POST', '/admin/calendar-notes', body(tw, 'SYSTEM BLOCK · ' + room + ' ' + lateW + clock12(blockEnd))); done.push({ unit: tw, id: String(r2.id), made: true }); }
  } catch (e) {
    await extRevert(s2, done);
    /* the final failsafe (owner, 15 Nov): a new daytime session SimplyBook could book → book it on the shared Round2 contact */
    if (!old && bookable && (!clash.length || f.force === 'yes')) {
      const r = await lateBooking(env, hb, { unit, day, st, hrs, name, pax, phone, email: emailOk ? email : '', by: String(f.by || '').slice(0, 30), msgs: f.msgs, generic: true }).catch((e2) => ({ error: String(e2.message || e2).slice(0, 120) }));
      if (r.ok) { plan.as = 'booking'; plan.whyNote = 'the note was refused (' + String(e.message || e).slice(0, 80) + ') – booked on the shared Round2 contact'; return { ok: true, plan, booking: r, msgs: [], notes: [] }; }
    }
    if (old) await lateRestore(s2, old.notes, hb).catch(() => null);
    return { error: 'SimplyBook didn’t take the note, nothing was changed: ' + String(e.message || e).slice(0, 120) + (old ? ' (the old session was put back; its TV messages were cancelled – re-add them in Round2 messages if needed)' : '') };
  }
  if (old && done[0]) await hb.lRenote(old.S.key.slice(1), done[0].id).catch(() => null);   /* guest links follow the new note */
  const tied = done[0] ? await hb.lTieWaiting(GM_ROOM[unit], s, done[0].id).catch(() => 0) : 0;   /* a guest link made first, waiting for this time */
  /* box unticked = no wrap-up messages for this session at all: Auto wrap-up (now or if switched on later) skips it */
  if (f.msgs === 'no' && done[0]) { const m = await hb.getMode(), o = new Set(m.autoOff || []); o.add('n' + done[0].id); m.autoOff = [...o].slice(-200); await hb.setMode(m); }
  const msgs = [];
  if (wantMsgs && soonEnough) {
    for (const kind of ['wrapup', 'timeup']) {
      const at = kind === 'wrapup' ? guestEnd - 10 * 60e3 : guestEnd;
      try {
        const t = await gmFwd(env, { staff: env.GM_STAFF, action: 'r2', room: GM_ROOM[unit], kind, to: '', from: 'The Round2 team', title: R2_TXT[kind].title, text: R2_TXT[kind].text, ack: 'yes', at });
        let j = null; try { j = JSON.parse(t); } catch (e) {}
        msgs.push(j && !j.error ? { kind, at, ok: true } : { kind, at, problem: (j && j.error) || 'Make didn’t answer' });
      } catch (e) { msgs.push({ kind, at, problem: String(e.message || e).slice(0, 80) }); }
    }
    await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null);
  }
  await autoRun(env, 'late session').catch(() => null);
  const nights = new Set(); for (const t of [s, old && old.S.s].filter(Boolean)) nights.add(sgDay(t - SHADOW_TILL * 60e3));   /* AFTER 12AM and TILL labels */
  await shadowSync(env, [...nights]).catch(() => null);
  /* the guest's confirmation link (owner, 16 Nov) – a Change keeps the same link, now pointing at the new note */
  let link = null;
  if (done[0]) {
    const info = { day: sgDay(s), unit, name, pax, phone: p8.length === 8 ? phone : '' };
    if (old) await noteLinkMove(hb, old.S.key.slice(1), done[0].id, info).catch(() => null);
    link = await noteLink(hb, done[0].id, info).catch(() => null);
  }
  return { ok: true, plan, notes: done, msgs, replaced: !!old, tied, link: link && link.link };
}
/* ===== Confirmation link for a session saved as a NOTE (owner, 16 Nov: "why doesn't Add a session give a booking
   confirmation link to WhatsApp them – why limit it to real SimplyBook bookings"). A note has no SimplyBook booking code,
   so the engine gives it its own: DO kv nconf:<code> = {nid, day, unit, name, pax, phone, t, tv}, nlink:<note id> = code.
   book.round2.sg/c/<code> = the same "You're booked" ticket as an online booking, read LIVE from the note (+1h / EXT and
   Change follow; a deleted note says "changed or cancelled – WhatsApp us"). /c/<code>/tv = the guest's TV message page
   (cue.round2.sg, made on first use and tied to the note). Notes keyed in before this get a link from Add a session's list
   (gm latelink). */
const NC_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', NC_RE = /^N[A-Z0-9]{7}$/;
async function noteLink(hb, nid, info) {
  nid = String(nid); const had = await hb.kvGet('nlink:' + nid);
  if (had) return { code: had, link: PUBLIC_BOOK + '/c/' + had };
  let code; do { const b = crypto.getRandomValues(new Uint8Array(7)); code = 'N' + [...b].map((x) => NC_ABC[x % NC_ABC.length]).join(''); } while (await hb.kvGet('nconf:' + code));
  await hb.kvSet('nconf:' + code, Object.assign({ nid, t: Date.now() }, info)); await hb.kvSet('nlink:' + nid, code);
  return { code, link: PUBLIC_BOOK + '/c/' + code, made: true };
}
async function noteLinkMove(hb, oldNid, newNid, info) {
  const code = await hb.kvGet('nlink:' + oldNid); if (!code) return null;
  const r = (await hb.kvGet('nconf:' + code)) || {}; Object.assign(r, info, { nid: String(newNid), moved: Date.now() });
  await hb.kvSet('nconf:' + code, r); await hb.kvSet('nlink:' + newNid, code); return code;
}
/* Add a session › list: a confirmation link for a note keyed in before 16 Nov (or made in SimplyBook with "· till") */
async function latelink(env, hb, f) {
  const F = await lateFind(env, String(f.id || ''), String(f.day || '')); if (!F) return { error: 'That session isn’t in SimplyBook any more. Refresh the list.' };
  const txt = String(F.S.name || ''), pm = txt.match(/(\d+)\s*(?:pax|ppl|pp)\b/i);
  const r = await noteLink(hb, F.S.key.slice(1), { day: sgDay(F.S.s), unit: F.S.unit, name: txt.split(' · ')[0].replace(/\s*\d+\s*(?:pax|ppl|pp)\b.*$/i, '').trim().slice(0, 40), pax: pm ? +pm[1] : 0, phone: '' });
  return { ok: true, link: r.link };
}
/* the 4-box booking page for a NOTE (owner, 16 Nov: "the same page, consistent"): ticket, TV message, WhatsApp, add to calendar;
   late-night / odd-length sessions can't be moved online (SimplyBook doesn't sell those times) → the Reschedule box says WhatsApp us */
async function noteApi(env, hb, ref, f) {
  const r = await hb.kvGet('nconf:' + ref); if (!r) return { stop: 'notfound' };
  const F = await lateFind(env, r.nid, r.day).catch(() => null); if (!F) return { stop: 'gone' };
  if (f.act === 'pay') return { error: 'This session is changed with our team – WhatsApp us.' };
  const S = F.S, now = Date.now(), today = sgDay(now), d0 = sgMs0(today + ' 00:00'), bDay = Math.round((sgMs0(sgDay(S.s) + ' 00:00') - d0) / 86400e3);
  const ND = Math.min(70, Math.max(G_DAYS, bDay + 31))   /* 19 Nov: was bDay + 8 – a guest booked for 12 Dec couldn't see past 19 Dec to move to 26 Dec */, ph = await holidays(), days = [], cal = [];
  for (let i = 0; i < ND; i++) { const date = addDays(today, i), w = new Date(date + 'T00:00:00Z').getUTCDay(); days.push({ date, peak: w === 0 || w === 5 || w === 6 || ph.has(date) }); const o = {}; for (const u of Object.keys(ROOMS)) o[G_NAME(u)] = []; cal.push(o); }
  const C = { now: Math.floor((now - d0) / 60e3), days, cal, bk: { room: G_NAME(S.unit), day: bDay, t: sgMins(S.s), h: Math.round((S.guestEnd - S.s) / 36e3) / 100, paid: 0 }, moves: 0, grace: false };
  return { ok: true, C, info: { name: r.name || 'guest', room: C.bk.room, code: ref, ext: S.ext.length ? 1 : 0, graceEnd: 0, made: r.t, paid0: 0, staff: true, test: false, dry: false, pax: r.pax || '',
    tv: r.tv ? r.tv.code : '', msg: null, moves: [], note: true } };
}
async function notePage(env, u) {
  const parts = u.pathname.slice(3).split('/'), code = String(parts[0] || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12), hb = book(env);
  const gone = () => H(PAGE(`<h1>Your booking</h1><p>We can’t show this session here – it may have been changed or cancelled. Message us on WhatsApp and we’ll sort it out.</p><a class="btn" target="_top" href="https://wa.me/6591625767?text=${encodeURIComponent('Hi Round2, about my booking ' + code)}">WhatsApp us</a>`));
  const r = NC_RE.test(code) ? await hb.kvGet('nconf:' + code) : null; if (!r) return gone();
  const F = await lateFind(env, r.nid, r.day).catch(() => null); if (!F) return gone();
  const S = F.S;
  if (parts[1] === 'tv') {
    if (!r.tv) {
      const j = await gmFwd(env, { action: 'create', staff: env.GM_STAFF, room: GM_ROOM[S.unit], start: S.s, label: 'Note · ' + String(r.name || 'guest').slice(0, 30) }).then((x) => JSON.parse(x)).catch(() => ({}));
      if (!j.code) return H(PAGE('<h1>Couldn’t open the message page</h1><p>Please try again in a minute, or WhatsApp us on +65 9162 5767.</p>'));
      r.tv = { code: j.code }; await hb.kvSet('nconf:' + code, r);
      await hb.lPair(j.code, GM_ROOM[S.unit], S.s, S.s + 3 * 3600e3, { nid: String(r.nid) }).catch(() => null); await hb.gmDrop('__LIST__');
    }
    return Response.redirect('https://cue.round2.sg/' + r.tv.code, 302);
  }
  return Response.redirect(u.origin + '/move?ref=' + code, 302);   /* the same 4-box page as every booking (owner, 16 Nov) */
}
/* Add a session as a real SimplyBook booking (see late): its own contact (the name typed – never an old contact's name), booked
   like an online booking (end + 15 min cleaning, pax), then a booking record so /b/<code> and /done work and the guest can
   reschedule online. Returns the link for staff to copy and send on WhatsApp. */
async function lateBooking(env, hb, x) {
  const q = await quote(env, { unit: x.unit, date: x.day, time: x.st, hours: x.hrs }), a = await admin(env), how = [], cErr = [];
  let cid = null, late = false;
  if (x.generic) { cid = await sbGeneric(env, a).catch(() => null); if (cid) how.push('the shared "Round2 online guest" contact – the note was refused too'); }
  else { const c = await sbContact(a, x.name, x.email || undefined, x.phone, cErr).catch(() => null); if (c) { cid = c.cid; late = c.late; } }
  /* no old contact found by phone, no shared contact here (owner, 15 Nov): the caller makes a note instead */
  if (!cid) throw new Error('SimplyBook wouldn’t take the guest’s contact' + (cErr.length ? ' (' + cErr.join(' | ').slice(0, 140) + ')' : ''));
  const eB = mins(q.time) + q.hours * 60 + BUF, endDate = eB >= 1440 ? addDays(q.date, 1) : q.date;
  let bErr = ''; const bk = await a('book', [q.eventId, q.unit, cid, q.date, q.time + ':00', endDate, hhmm(eB % 1440) + ':00', 0, { [PAX_FIELD]: String(x.pax) }]).catch((e) => { bErr = String(e.message || e).slice(0, 100); return null; });
  const b0 = bk && bk.bookings && bk.bookings[0]; if (!b0 || !b0.id) throw new Error(bErr || 'no booking id');
  if (late && x.email && !x.standIn) await a('editClient', [cid, { name: x.name, email: x.email, phone: x.phone }]).catch(() => null);   /* (never true since 16 Nov: sbContact always gives an email) */
  const gEmail = x.standIn ? '' : (x.email || '');   /* the stand-in (example.com) is never the guest's email anywhere else */
  const ref = 'R2B' + crypto.randomUUID().replace(/-/g, '').slice(0, 9).toUpperCase();
  await a('setBookingComment', [b0.id, `Booked by staff (control centre › Add a session${x.by ? ', ' + x.by : ''}) · ref ${ref}\nBooked as: ${x.name} · ${x.phone}${x.standIn ? ' · no email given (SimplyBook keeps the number’s contact or a placeholder email)' : x.email ? ' · ' + x.email : ''} · ${x.pax} pax\nBooking page: ${PUBLIC_BOOK}/b/${b0.code}` + (how.length ? '\nContact: ' + how.join(', ') : '')]).catch(() => null);
  const s = mins(q.time), e = s + q.hours * 60;
  await hb.addPaid({ ref, date: q.date, unit: q.unit, s, e, phone: x.phone.replace(/\D/g, '').slice(-8), email: gEmail.toLowerCase(), data: { q, name: x.name, email: gEmail, standIn: !!x.standIn, phone: x.phone, pax: x.pax, pay: 'staff', by: x.by || '', done: { bookingId: String(b0.id), code: String(b0.code || ''), at: Date.now(), source: 'Add a session' } } });
  await hb.kvSet('gapc', {}).catch(() => null); await hb.kvSet('gcal', null).catch(() => null);
  if ((await hb.getMode()).mirror === 'engine') await mirrorOnSb(env, String(b0.id), 'create').catch(() => null);   /* Vale/Atlas: the twin blocked straight away (SimplyBook's callback would too; the lock stops doubles) */
  await hb.onSb(String(b0.id), 'create').catch(() => null);
  if (+x.pax >= NOISE_PAX && NOISE[q.unit]) await noiseSync(env, [q.date], 'Add a session').catch(() => null);
  if (x.msgs === 'no') { const m = await hb.getMode(), o = new Set(m.autoOff || []); o.add('b' + b0.id); m.autoOff = [...o].slice(-200); await hb.setMode(m); }
  await autoRun(env, 'late session').catch(() => null);
  return { ok: true, bid: String(b0.id), code: String(b0.code || ''), ref, link: PUBLIC_BOOK + '/b/' + b0.code, price: q.total, emailed: !!gEmail, standIn: !!x.standIn, how };
}
/* ===== Upcoming late sessions (owner, 1 Nov): list / change / cancel from the Late session page =====
   A session starting after midnight is hidden in SimplyBook's calendar, so staff can't move or delete it there (the
   "↓ AFTER 12AM" marker is only a label). Listed: control-centre late notes, and any time-blocked note that starts
   12am–11am or runs past midnight, for the next 45 days. Only NOTES are ever touched, never bookings. */
async function lateFind(env, id, day) {
  if (!/^\d+$/.test(id) || !/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const D = await sessDay(env, day), S = D.sessions.find((x) => x.key === 'n' + id && x.k === 'n' && !x.sys);
  if (!S) return null;
  const tw = MIRROR[S.unit], ids = new Set([id, ...S.ext.map((x) => x.id)]);
  const notes = D.items.filter((x) => x.k === 'n' && (ids.has(x.id) || (tw && x.unit === tw && x.sys && !HOLD_RE.test(x.name) && x.s >= S.s - 5 * 60e3 && x.s < S.end)))
    .map((x) => ({ id: x.id, unit: x.unit, s: x.s, e: x.e, note: x.name }));
  return { S, notes };
}
async function lateDel(s2, notes) {
  const probs = [];
  for (const n of notes) { try { await s2('DELETE', '/admin/calendar-notes/' + n.id); } catch (e) { probs.push('note ' + n.id + ': ' + String(e.message || e).slice(0, 60)); } }
  return probs;
}
async function lateRestore(s2, notes, hb) {   /* put back = new note ids: guest links tied to the old ones go with them */
  for (const n of notes) {
    const r = await s2('POST', '/admin/calendar-notes', { provider_id: n.unit, service_id: null, start_date_time: sgStr(n.s), end_date_time: sgStr(n.e), note_type_id: 1, note: n.note, mode: 'provider', time_blocked: true });
    if (hb && r && r.id) await hb.lRenote(n.id, r.id).catch(() => null);
  }
}
/* the session's own "About 10 minutes to go" / "That's a wrap!" (Round2 messages at its end), still to come */
async function lateMsgsCancel(env, hb, S) {
  const now = Date.now(), room = GM_ROOM[S.unit]; let n = 0;
  for (const m of await hb.qList()) {
    if (!/^R2/.test(m.code) || m.room !== room || m.at <= now) continue;
    if (Math.abs(m.at - S.guestEnd) > 5 * 60e3 && Math.abs(m.at - (S.guestEnd - 10 * 60e3)) > 5 * 60e3) continue;
    try { await gmFwd(env, { staff: env.GM_STAFF, action: 'cancel', code: m.code }); n++; } catch (e) {}
  }
  if (n) { await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null); }
  return n;
}
async function latelist(env, hb) {
  const s2 = await sb2(env), now = Date.now(), today = sgDay(now);
  const nt = await notesRange(s2, addDays(today, -1), addDays(today, 45));
  const its = [];
  for (const n of nt) {
    const s = sgMs0(n.start_date_time), e = sgMs0(n.end_date_time), unit = +n.provider_id, txt = String(n.note || '');
    if (!n.time_blocked || !s || !e || !ROOMS[unit] || SYS_RE.test(txt) || e - s > 12 * 3600e3) continue;
    its.push({ id: String(n.id), unit, s, e, txt, ext: EXT_RE.test(txt) });
  }
  its.sort((a, b) => a.s - b.s);
  const out = [];
  for (const it of its) {
    if (it.ext) continue;
    let end = it.e, nExt = 0;
    for (;;) { const nx = its.find((x) => x.ext && x.unit === it.unit && Math.abs(x.s - end) <= 5 * 60e3); if (!nx) break; end = nx.e; nExt++; }
    const guestEnd = end - BUF * 60e3, sgH = new Date(it.s + 8 * 3600e3).getUTCHours();
    if (guestEnd <= now) continue;
    if (!(LATE_RE.test(it.txt) || sgH * 60 < SHADOW_TILL || sgDay(guestEnd - 1) !== sgDay(it.s))) continue;
    const pm = it.txt.match(/(\d+)\s*(?:pax|ppl|pp)\b/i);
    const nc = await hb.kvGet('nlink:' + it.id);   /* its confirmation link, if it has one (16 Nov) */
    out.push({ link: nc ? PUBLIC_BOOK + '/c/' + nc : '', id: it.id, unit: it.unit, room: ROOMS[it.unit][0], text: it.txt.slice(0, 80), name: it.txt.split(' · ')[0].replace(/\s*\d+\s*(?:pax|ppl|pp)\b.*$/i, '').trim().slice(0, 40), pax: pm ? +pm[1] : 0,
      s: it.s, guestEnd, day: sgDay(it.s), night: sgDay(it.s - SHADOW_TILL * 60e3), ext: nExt, live: it.s <= now });
  }
  /* real bookings made here (owner, 12 Nov): listed with their booking link to copy / WhatsApp again; changed with Move a booking */
  for (const x of await hb.staffBookings(addDays(today, -1))) {
    const q = x.d.q, dn = x.d.done || {}, s = sgMs0(q.date + ' ' + q.time), guestEnd = s + q.hours * 3600e3;
    if (guestEnd <= now || !dn.code) continue;
    out.push({ kind: 'booking', id: 'b' + dn.bookingId, ref: x.ref, code: dn.code, link: PUBLIC_BOOK + '/b/' + dn.code, unit: q.unit, room: ROOMS[q.unit][0], name: x.d.name || '', pax: +x.d.pax || 0, phone: x.d.phone || '',
      text: x.d.name || '', s, guestEnd, day: q.date, night: sgDay(s - SHADOW_TILL * 60e3), ext: 0, live: s <= now, moved: (x.d.moves || []).length });
  }
  out.sort((a, b) => a.s - b.s);
  return { ok: true, now, sessions: out };
}
/* ===== Wrap-up messages with no session left (owner, 2 Nov) =====
   A booking cancelled or a note deleted straight in SimplyBook leaves its "About 10 minutes to go" / "That's a wrap!"
   behind. Every 10 min and on every SimplyBook change: each such Round2 message due in the next 24 h needs a session in
   that room ending then (wrapup = end − 10 min, ±5 min); none → cancelled. Left alone: messages under 15 min old (still
   being set up), and everything if SimplyBook answers with an empty day or more than 4 would go at once (logged). */
async function msgOrphans(env, why, dry) {
  if (!env.GM_STAFF) return { off: true };
  const hb = book(env), now = Date.now(), want = [];
  /* (20 Nov) the Auto end messages' own ones are left to autoRun – it moves them with their session (room or time) and cancels
     them when the session goes. Both running at once on a SimplyBook move cancelled reanne's moved wrap in Max. */
  const autoOwn = new Set((await hb.autoAll()).filter((r) => r.code).map((r) => r.code));
  for (const m of await hb.qList()) {
    if (!/^R2/.test(m.code) || autoOwn.has(m.code) || m.at <= now + 60e3 || m.at > now + 24 * 3600e3) continue;
    const d = await hb.msgGet(m.code);
    if (!d || d.status !== 'approved' || !['wrapup', 'timeup'].includes(d.kind) || now - (+d.created || 0) < 15 * 60e3) continue;
    want.push({ code: m.code, room: m.room, kind: d.kind, at: m.at, end: d.kind === 'wrapup' ? m.at + 10 * 60e3 : m.at });
  }
  const log = { t: now, why, checked: want.length, cancelled: [], problems: [] };
  if (!want.length) return log;
  const sess = [];
  for (const day of [...new Set(want.map((w) => sgDay(w.end - 1)))]) {
    const D = await sessDay(env, day);
    if (!D.items.length) { log.problems.push('SimplyBook gave an empty ' + day + ' – nothing cancelled'); return log; }
    for (const S of D.sessions) if (!S.sys) sess.push(S);
  }
  const gone = want.filter((w) => !sess.some((S) => GM_ROOM[S.unit] === w.room && Math.abs(S.guestEnd - w.end) <= 5 * 60e3));
  log.gone = gone.map((w) => ({ code: w.code, room: w.room, kind: w.kind, at: w.at }));
  if (dry) return log;
  if (gone.length > 4) log.problems.push(gone.length + ' at once – nothing cancelled, check SimplyBook');
  else for (const w of gone) { try { await gmFwd(env, { staff: env.GM_STAFF, action: 'cancel', code: w.code }); log.cancelled.push(w.code); } catch (e) { log.problems.push(w.code + ': ' + String(e.message || e).slice(0, 60)); } }
  if (log.cancelled.length) { await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null); }
  if (log.cancelled.length || log.problems.length) await hb.kvSet('orphanLast', log);
  return log;
}
async function latecancel(env, hb, f) {
  const old = await lateFind(env, String(f.id || ''), String(f.day || ''));
  if (!old) return { error: 'That session isn’t in SimplyBook any more. Refresh the list.' };
  const s2 = await sb2(env), tw = old.notes.filter((n) => +n.unit !== +old.S.unit);
  const p0 = await lateDel(s2, tw); if (p0.length) return { error: 'SimplyBook didn’t remove the twin room’s block, so nothing else was changed: ' + p0.join('; ').slice(0, 160) };   /* overnight review 5 Nov */
  const probs = await lateDel(s2, old.notes.filter((n) => +n.unit === +old.S.unit));
  const msgs = await lateMsgsCancel(env, hb, old.S).catch(() => 0);
  await autoRun(env, 'late cancelled').catch(() => null);
  await shadowSync(env, [sgDay(old.S.s - SHADOW_TILL * 60e3)]).catch(() => null);
  return probs.length ? { error: 'Some notes didn’t delete: ' + probs.join('; ').slice(0, 160) } : { ok: true, removed: old.notes.length, msgs };
}
/* ===== After-midnight markers (owner, 1 Nov) =====
   SimplyBook's calendar only shows 11am–12am, so a session STARTING after midnight (Late session, WhatsApp note) sits
   off-screen on the next day's calendar. For each one the engine keeps a NON-blocking note at 11:30pm–11:45pm the night
   before (on SimplyBook's 15-min grid: ending AT 12am spills down the whole next day, 11:59pm isn't drawn at all), same room: "↓ AFTER 12AM · karen 2 pax · 12:15am–3am Mon 2 Nov". It blocks nothing and the engine
   never reads it as a session (only time-blocked notes are sessions), so +1h, EXT notes, reminders and wrap-up messages
   keep using the real note. Kept in sync after Late session / +1h, and every 30 min for tonight and tomorrow night
   (moved, extended, deleted → marker follows). Only notes starting "↓ AFTER 12AM" / "↓ TILL" are ever touched.
   Also (owner, 1 Nov): a session that starts before midnight and runs past it (extended, late note) gets
   "↓ TILL 1:15AM · Amanda" there, since SimplyBook's bar stops at 12am. */
/* THE SHOP NIGHT (owner, 2 Nov): a session starting before 7am belongs to the night before, and every screen switches to
   the new day at 7am (staff wake ~10am and want today's list on the way in). One constant for every module. */
const SHADOW_RE = /^↓ (AFTER 12AM|TILL \d)/, SHADOW_TILL = 7 * 60;
async function shadowSync(env, nights) {
  const s2 = await sb2(env), log = { made: 0, gone: 0, kept: 0, nights: nights.length };
  for (const N of nights) {
    const D = addDays(N, 1), d0 = sgMs0(D + ' 00:00'), want = [];
    for (const S of (await sessDay(env, D)).sessions) {
      if (S.sys || S.orphanExt || !ROOMS[S.unit] || S.s < d0 || S.s >= d0 + SHADOW_TILL * 60e3) continue;
      const who = String(S.name || 'guest').split(' · ')[0].replace(/\s+/g, ' ').trim().slice(0, 30);
      want.push({ unit: S.unit, text: '↓ AFTER 12AM · ' + who + ' · ' + clock12(S.s) + '–' + clock12(S.guestEnd) + ' ' + sgDayName(S.s).replace(/ \d{4}$/, '') });
    }
    for (const S of (await sessDay(env, N)).sessions) {   /* started tonight, runs past midnight */
      if (S.sys || S.orphanExt || !ROOMS[S.unit] || S.s >= d0 || S.guestEnd <= d0) continue;
      const who = String(S.name || 'guest').split(' · ')[0].replace(/\s+/g, ' ').trim().slice(0, 30);
      want.push({ unit: S.unit, text: '↓ TILL ' + clock12(S.guestEnd).toUpperCase() + ' · ' + who });
    }
    const nt = await s2('GET', '/admin/calendar-notes?filter[date_from]=' + N + '&filter[date_to]=' + N + '&on_page=200');
    const have = ((nt && nt.data) || []).filter((n) => SHADOW_RE.test(String(n.note || '')) && sgDay(sgMs0(n.start_date_time)) === N);
    for (const n of have) {
      const i = want.findIndex((w) => w.unit === +n.provider_id && w.text === String(n.note) && /23:45/.test(String(n.end_date_time)));   /* older markers (other times) get replaced */
      if (i >= 0) { want.splice(i, 1); log.kept++; } else { await s2('DELETE', '/admin/calendar-notes/' + n.id); log.gone++; }
    }
    for (const w of want) {
      await s2('POST', '/admin/calendar-notes', { provider_id: w.unit, service_id: null, start_date_time: N + ' 23:30:00', end_date_time: N + ' 23:45:00', note_type_id: 1, note: w.text, mode: 'provider', time_blocked: false });
      log.made++;
    }
  }
  return log;
}
/* the "+N CREDITS ADDED" banner on the room's TV (kind 'extend': coin-into-slot animation). Last in line (owner, 31 Oct):
   while another message is on the TV and not OK'd yet (a guest's message, or a Round2 one), the banner waits and goes up
   right after that OK (the engine checks every 30 s, for up to an hour). It does replace "About 10 minutes to go" /
   "That's a wrap!" (the extension has just moved those) and an older credit banner. No OK needed unless staff ticked it. */
const BANNER_WAIT_MS = 3600e3;
function tvBusy(c, k, now) {
  return !!(c && c.id && c.ack !== false && +c.until > now && +c.at <= now + 60e3 && !(k && k.id === c.id) && !/^(wrapup|timeup|extend)$/.test(String(c.kind || '')));
}
async function sessBannerPut(env, room, b, test) {
  const base = FB_BASE + env.TV_KEY + '/' + room, now = Date.now(), id = 'e' + now.toString(36);
  const m = { id, kind: 'extend', n: +String(b.title).replace(/\D/g, '') || 1, title: b.title, text: b.text + (test ? ' (TEST)' : ''), from: 'The Round2 team', ack: !!b.ack, at: now, until: now + (b.ack ? 20 : 5) * 60e3, t: { '.sv': 'timestamp' } };
  const r = await fetch(base + '/msg.json', { method: 'PUT', body: JSON.stringify(m) }).catch(() => null);
  return r && r.ok ? { shown: true, id } : { shown: false, why: 'the TV database didn’t take it' };
}
async function sessBanner(env, room, b, test, hb) {
  if (!env.TV_KEY) return { shown: false, why: 'no TV key in the engine' };
  const base = FB_BASE + env.TV_KEY + '/' + room, now = Date.now();
  const [c, k] = await Promise.all([fetch(base + '/msg.json').then((r) => r.json()).catch(() => null), fetch(base + '/msgAck.json').then((r) => r.json()).catch(() => null)]);
  if (tvBusy(c, k, now)) {
    if (!hb) return { shown: false, why: 'another message is on the TV and not OK’d yet' };
    const qid = 'b' + now.toString(36);
    await hb.bqAdd(qid, room, { b, test: !!test });
    return { shown: false, queued: true, qid, why: 'waiting in line: “' + String(c.title || 'a message').slice(0, 40) + '” is on the TV and not OK’d yet' };
  }
  return sessBannerPut(env, room, b, test);
}
async function extUndo(env, hb, f) {
  const d = await hb.extGet(String(f.id || ''));
  if (!d) return { error: 'Nothing to undo.' };
  if (d.undone) return { error: 'Already undone.' };
  if (Date.now() - d.t > 30 * 60e3) return { error: 'It’s been over 30 minutes. Change it in SimplyBook and the message calendar instead.' };
  /* a later +1h on the same session would be wiped too (overnight review 5 Nov): undo that one first */
  if ((await hb.extList()).some((x) => x.key && x.key === d.key && x.t > d.t && !x.undone && x.id !== String(f.id))) return { error: 'This session was extended again after this. Undo the later +1h first.' };
  const s2 = await sb2(env), probs = [];
  probs.push(...await extRevert(s2, d.notes));
  for (const m of d.moved || []) { const t = await gmFwd(env, { action: 'move', staff: env.GM_STAFF, code: m.code, start: m.from, room: d.room }); if (/"error"/.test(t)) probs.push('move back ' + m.code); }
  for (const m of d.created || []) if (m.code) { const t = await gmFwd(env, { action: 'cancel', staff: env.GM_STAFF, code: m.code }); if (/"error"/.test(t)) probs.push('cancel ' + m.code); }
  if (d.banner && d.banner.qid) await hb.bqDel(d.banner.qid);
  if (d.banner && d.banner.id && env.TV_KEY) {
    const u = FB_BASE + env.TV_KEY + '/' + d.room + '/msg.json', c = await fetch(u).then((r) => r.json()).catch(() => null);
    if (c && c.id === d.banner.id) await fetch(u, { method: 'DELETE' }).catch(() => null);
  }
  await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null);
  await hb.extDone(String(f.id), Date.now());
  await shadowSync(env, [sgDay((+d.guestEndWas || Date.now()) - SHADOW_TILL * 60e3)]).catch(() => null);   /* the 11:30pm label follows */
  await autoRun(env, 'undo').catch(() => null);   /* Auto wrap-up follows the old end again */
  return { ok: true, problems: probs };
}

/* ---------- guest messages front door: POST /gm (same form fields as the Make webhook) ----------
   The cue page (round2-tv-launcher manager/msg/), the staff page and the control centre call this instead of Make, so the
   Make webhook address isn't in any public page. It only passes on what Make would accept: real codes, real changes,
   the right staff code; it caches each link for a minute (page reloads cost nothing), caps guest edits, and limits how
   often one visitor can call. Saves Make operations (10,000 a month shared) – docs/guest-messages.md "Front door". */
const GM_GUEST_EDITS = 8, GM_STAFF_ACTIONS = ['create', 'list', 'move', 'now', 'cancel', 'r2', 'push', 'retime'];
async function gmFwd(env, fields) { return book(env).msgRoute(fields); }   /* the engine's own store, or Make while mode.msgLocal is off */
const gmJ = (o) => J(o);
/* Make's full list (staff code), kept for 15 min and used to rebuild the timer's queue */
async function gmList(env, hb) {
  const raw = await gmFwd(env, { action: 'list', staff: env.GM_STAFF });
  if (raw && raw.trim().charAt(0) === '{' && !/"error"/.test(raw.slice(0, 40))) {
    await hb.gmPut('__LIST__', { raw }, null, 900e3);
    try { await hb.qSync(JSON.parse(raw).links || []); } catch (e) {}
  }
  return raw;
}
/* Make a guest link (owner, 2 Nov): what's in this room at this start time, so staff pick the guest the link is for.
   exact = starts exactly then (a booking, or a note = WhatsApp / late-session guest); others = the rest of that day there. */
async function gmSlot(env, room, start) {
  room = String(room || '').trim().toLowerCase().replace('maximillion', 'max');
  const unit = +(Object.keys(GM_ROOM).find((u) => GM_ROOM[u] === room) || 0);
  if (!unit || !(start > 0)) return { error: 'Pick the room and start time.' };
  const D = await sessDay(env, sgDay(start));
  const its = D.sessions.filter((S) => S.unit === unit && !S.sys && !S.orphanExt).sort((a, b) => a.s - b.s).map((S) => {
    const it = D.items.find((x) => x.k + x.id === S.key) || {};
    return { key: S.key, kind: S.k === 'b' ? 'booking' : 'note', name: String(S.name || '').replace(/\s+/g, ' ').trim().slice(0, 60), s: S.s, guestEnd: S.guestEnd, cid: it.cid || '', exact: S.s === start };
  });
  return { ok: true, room, start, exact: its.filter((x) => x.exact), others: its.filter((x) => !x.exact) };
}
/* Guest messages › Pair: everything in every room that day (the link's own day), to pick the guest a waiting link is for */
async function gmDay(env, day) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day || '')) return { error: 'Pick the day.' };
  const D = await sessDay(env, day);
  const its = D.sessions.filter((S) => !S.sys && !S.orphanExt && GM_ROOM[S.unit]).sort((a, b) => a.s - b.s).map((S) => {
    const it = D.items.find((x) => x.k + x.id === S.key) || {};
    return { key: S.key, kind: S.k === 'b' ? 'booking' : 'note', room: GM_ROOM[S.unit], name: String(S.name || '').replace(/\s+/g, ' ').trim().slice(0, 60), s: S.s, guestEnd: S.guestEnd, cid: it.cid || '' };
  });
  return { ok: true, day, sessions: its };
}
async function linkPairTo(env, hb, f) {
  const code = String(f.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), key = String(f.key || ''), day = String(f.day || '');
  if (!code || !/^[bn]\d+$/.test(key)) return { error: 'Pick the booking or note.' };
  const D = await gmDay(env, day); if (D.error) return D;
  const S = D.sessions.find((x) => x.key === key); if (!S) return { error: 'That booking or note isn’t in SimplyBook any more. Refresh.' };
  const L = JSON.parse(await gmFwd(env, { action: 'list', staff: env.GM_STAFF }) || '{}').links || [], x = L.find((y) => y.key === code);
  if (!x || !x.data || x.data.status === 'cancelled') return { error: 'That link was cancelled or isn’t there any more.' };
  let moved = false;
  if (x.data.room !== S.room || +x.data.start !== S.s) {
    const j = JSON.parse(await gmFwd(env, { action: 'move', staff: env.GM_STAFF, code, start: S.s, room: S.room }) || '{}');
    if (j.error) return { error: j.error }; moved = true;
  }
  await hb.lPair(code, S.room, S.s, S.s + 3 * 3600e3, S.kind === 'booking' ? { bid: key.slice(1), cid: S.cid } : { nid: key.slice(1) });
  await hb.fLog({ code, a: 'tied by hand', to: key, room: S.room, start: S.s, moved });
  await hb.gmDrop('__LIST__'); await hb.gmDrop(code); await gmList(env, hb).catch(() => null);
  return { ok: true, paired: S.kind, moved, room: S.room, start: S.s };
}
/* every 10 min: notes and waiting links checked, then a heads-up for any link still not tied 3 h before its start */
async function waitWarn(env) {
  const hb = book(env); await hb.fNotes().catch(() => null);
  const R = await hb.lWarnDue(); if (!R.length || !env.VAPID_JWK) return { warned: R.length };
  const subs = (await hb.pushList()).filter((x) => x.kinds.includes('soon') || x.kinds.includes('booking'));
  for (const r of R) {
    const unit = +(Object.keys(GM_ROOM).find((u) => GM_ROOM[u] === r.room) || 0);
    const msg = { kind: 'soon', title: '⏳ ' + roomTitle(unit) + ' · guest link not tied yet', body: 'Starts ' + clock12(+r.start) + ' ' + sgDayName(+r.start) + ', but nothing in SimplyBook starts then. Check the note or booking time, or tap Pair in Guest messages.', tag: 'wait' + r.code, url: '/?tab=guestmsgs' };
    const m2 = await logAlert(env, 'soon', msg, { type: 'wait', code: r.code, unit, room: GM_ROOM[unit] || r.room, s: +r.start });
    await Promise.all(subs.map(async (s) => hb.pushResult(s.id, await pushOne(env, s.sub, m2))));
  }
  return { warned: R.length, phones: subs.length };
}
/* tie a new link to what staff picked (pair = b<id> / n<id>), or to the one thing starting exactly then; 'none' = wait */
async function linkPair(env, hb, code, room, start, pair) {
  let sl = null; try { sl = await gmSlot(env, room, start); } catch (e) {}
  const ex = (sl && sl.exact) || [], want = String(pair || '');
  const pick = want === 'none' ? null : /^[bn]\d+$/.test(want) ? ex.find((x) => x.key === want) : ex.length === 1 ? ex[0] : null;
  const p = !pick ? {} : pick.kind === 'booking' ? { bid: pick.key.slice(1), cid: pick.cid } : { nid: pick.key.slice(1) };
  await hb.lPair(code, String(room || '').toLowerCase().replace('maximillion', 'max'), start, start + 3 * 3600e3, p);
  return pick ? pick.kind : 'waiting';
}
/* ===== Move a booking (owner, 12 Nov): staff move a guest's booking to another room / day / time from the control centre.
   The fee is the same demand-based fee guests will see online (rescheduling plan, docs/rescheduling-plan.md): it depends on
   how likely someone else would have booked the NEW slot (room × day × time × hours before × how full that room already is),
   minus how likely the freed slot sells again, minus any price difference the guest pays. Levels: Upgrade $5 / $15 / $25 / $35;
   the Vale/Atlas twin back-to-back in the same room goes one level up (owner: lets the used room be cleaned last).
   Staff may lower or waive the fee (logged). Payment: PayNow QR shown in the control centre, a normal HitPay link to send on
   WhatsApp, or "paid in shop" (Tap to Pay). The move itself = SimplyBook editBook, then the usual chain (Vale/Atlas block,
   guest messages, Auto wrap-up) runs at once. Figures measured 12 Nov from bookings 1 Aug–10 Nov. */
const MV_GRP = { 5: 'busy', 8: 'busy', 9: 'busy', 10: 'quiet', 11: 'quiet', 12: 'quiet', 7: 'quiet' };
const MV_RF = { 5: 58 / 52.7, 8: 58 / 52.7, 9: 42 / 52.7, 10: 32 / 23.7, 11: 27 / 23.7, 12: 12 / 23.7, 7: 1 };
const MV_RFEB = { 5: 15 / 35, 8: 33 / 35, 9: 57 / 35, 10: 38 / 51, 11: 74 / 51, 12: 41 / 51, 7: 1 };
const MV_PT = { busy: { eb: [3, 6, 18, 35], mid: [10, 13, 31, 49], aft: [26, 29, 42, 52], eve: [32, 38, 48, 56] }, quiet: { eb: [5, 12, 22, 38], mid: [8, 12, 26, 41], aft: [12, 12, 16, 20], eve: [10, 11, 15, 17] } };
const MV_AVGD = { 5: 1.36, 8: 1.54, 9: 1.14, 10: 0.83, 11: 0.98, 12: 0.57, 7: 0.9 };
/* (fee levels replaced 12 Nov by move + popular time – see mvQuote) */
function mvBand(m) { return m === EB_START ? 'eb' : m < 855 ? 'mid' : m < 1035 ? 'aft' : 'eve'; }
function mvShareBy(h) { const P = [[0, 1], [12, 0.7], [24, 0.56], [72, 0.31], [168, 0.15]]; if (h >= 168) return 0.15; for (let k = 0; k < 4; k++) if (h <= P[k + 1][0]) return P[k][1] + (P[k + 1][1] - P[k][1]) * (h - P[k][0]) / (P[k + 1][0] - P[k][0]); return 0.15; }
/* how many guest bookings a room already has that day vs normal by now → ×1.25 (filling fast) / ×0.8 (quiet day) */
function mvPace(D, unit, date, peak, now) {
  const ld = (sgMs0(date + ' 11:00') - now) / 3600e3; if (ld > 7 * 24) return [1, ''];
  const tw = unit === 5 || unit === 12, n = D.sessions.filter((S) => S.k === 'b' && !S.sys && (tw ? S.unit === 5 || S.unit === 12 : S.unit === unit)).length;
  const exp = (tw ? MV_AVGD[5] + MV_AVGD[12] : MV_AVGD[unit]) * (peak ? 1.2 : 0.9) * mvShareBy(Math.max(0, ld)), r = (n + 0.5) / (exp + 0.5);
  return n >= 1 && r >= 1.8 ? [1.25, ROOMS[unit][0] + ' filling fast'] : r <= 0.4 ? [0.8, 'quiet day for ' + ROOMS[unit][0]] : [1, ''];
}
function mvSell(unit, m, leadH, peak, pace, bd) {
  const a = MV_PT[MV_GRP[unit]][bd || mvBand(m)], x = [6, 12, 24, 72]; let p;
  if (leadH <= 6) p = a[0] * Math.max(0.5, leadH / 6); else if (leadH >= 72) p = a[3] * Math.min(1.19, 1 + 0.19 * (leadH - 72) / 96);
  else for (let k = 0; k < 3; k++) if (leadH <= x[k + 1]) { p = a[k] + (a[k + 1] - a[k]) * (leadH - x[k]) / (x[k + 1] - x[k]); break; }
  return Math.min(0.95, p / 100 * ((bd || mvBand(m)) === 'eb' ? MV_RFEB[unit] : MV_RF[unit]) * (peak ? 1.06 : 0.97) * pace);
}
const mvPrice3 = (type, peak, m) => { const P = PRICES[type]; return m === EB_START ? P.eb.base : P[peak ? 'peak' : 'off'].base; };
/* expected value of a sale in that slot (11am = early bird; 11:15am–2pm part early bird, part afternoon; Vale+Atlas = one space) */
function mvExpV1(unit, m, leadH, peak, pace) {
  const t = ROOMS[unit][1], b = mvBand(m), eb = mvPrice3(t, peak, EB_START), full = mvPrice3(t, peak, Math.max(m, 855));
  if (b === 'eb') { const q = mvSell(unit, m, leadH, peak, pace, 'eb'); return [q * eb, q]; }
  if (b === 'mid') { const w = (m - 675) / (840 - 675), q1 = mvSell(unit, m, leadH, peak, pace, 'eb'), q2 = mvSell(unit, m, leadH, peak, pace, 'aft'); return [(1 - w) * q1 * eb + w * q2 * full, (1 - w) * q1 + w * q2]; }
  const q = mvSell(unit, m, leadH, peak, pace); return [q * mvPrice3(t, peak, m), q];
}
function mvExpV(unit, m, leadH, peak, pace) { if (unit === 5 || unit === 12) { const v = mvExpV1(5, m, leadH, peak, pace), a = mvExpV1(12, m, leadH, peak, pace); return v[0] + (1 - v[1]) * a[0]; } return mvExpV1(unit, m, leadH, peak, pace)[0]; }
/* the Vale/Atlas session just before or after the new one: in the same twin room (rushed turnaround) or the other one */
function mvTwin(D, unit, s, e, skipKeys) {
  if (unit !== 5 && unit !== 12) return '';
  let same = false, other = false;
  for (const x of D.items) {
    if (x.k !== 'b' || x.sys || (x.unit !== 5 && x.unit !== 12) || skipKeys.has('b' + x.id)) continue;
    const before = x.e <= s && s - x.e <= 30 * 60e3, after = x.s >= e && x.s - e <= 30 * 60e3;
    if (before || after) { if (x.unit === unit) same = true; else other = true; }
  }
  return same ? 'same' : other ? 'other' : '';
}
async function mvBooking(env, bid) {
  const b = await (await admin(env))('getBookingDetails', [String(bid)]).catch((e) => ({ err: String(e.message || e).slice(0, 120) }));
  if (!b || b.err || !b.unit_id) throw new Error('Couldn’t read that booking from SimplyBook' + (b && b.err ? ': ' + b.err : '.'));
  const st = String(b.start_date_time || ''), en = String(b.end_date_time || '');
  if (String(b.is_confirm) === '0' && /cancel/i.test(String(b.status || ''))) throw new Error('That booking is cancelled.');
  if (SYS_CLIENTS.includes(String(b.client_id))) throw new Error('That’s a Vale/Atlas SYSTEM BLOCK, not a guest booking.');
  const s = sgMs0(st), e = sgMs0(en), hours = Math.round((e - s - BUF * 60e3) / 3600e3);
  const fields = {}; for (const x of [].concat(b.additional_fields || [])) if (x && x.field_name) fields[x.field_name] = String(x.value != null ? x.value : '');
  return { bid: String(b.id), code: String(b.code || ''), unit: +b.unit_id, cid: String(b.client_id), name: String(b.client_name || ''), event: String(b.event_id), date: st.slice(0, 10), time: st.slice(11, 16), s, e, hours, fields };
}
/* the booking's +h (EXT) notes: owner, 12 Nov – they move with the booking (made in In session; one per room + its twin) */
function mvExtOf(D, B) {
  const S = D.sessions.find((x) => x.key === 'b' + B.bid); if (!S || !S.ext.length) return { min: 0, main: [], twin: [] };
  const tw = MIRROR[B.unit], a = S.ext[0].s, z = S.end;
  const twin = tw ? D.items.filter((x) => x.unit === tw && x.k === 'n' && !x.blk && x.ext && x.s >= a - 5 * 60e3 && x.e <= z + 5 * 60e3) : [];
  return { min: Math.round((S.end - S.e0) / 60e3), main: S.ext.map((x) => ({ id: String(x.id), s: x.s, e: x.e })), twin: twin.map((x) => ({ id: String(x.id), s: x.s, e: x.e })) };
}
async function mvQuote(env, f) {
  const hb = book(env), now = Date.now(), B = await mvBooking(env, f.bid);
  if (B.s < now - 15 * 60e3) throw new Error('That session has already started.');
  const hours = +f.hours || B.hours, unit = +f.unit || B.unit, date = /^\d{4}-\d\d-\d\d$/.test(f.date || '') ? f.date : B.date, time = /^\d\d:\d\d$/.test(f.time || '') ? f.time : B.time;
  const q = await quote(env, { unit, date, time, hours });
  const s = sgMs0(date + ' ' + time), eB0 = s + hours * 3600e3 + BUF * 60e3;
  if (s < now) throw new Error('That time has passed.');
  if (unit === B.unit && date === B.date && time === B.time && hours === B.hours) throw new Error('That’s the booking as it is now.');
  const D0 = await sessDay(env, sgDay(B.s - SHADOW_TILL * 60e3)), D1 = await sessDay(env, sgDay(s - SHADOW_TILL * 60e3));
  const X = mvExtOf(D0, B);   /* its +h moves with it, so the new time must be free for the extra time too */
  /* anything in the way at the new time, apart from this booking and its own Vale/Atlas block */
  const e = eB0 + X.min * 60e3;
  const mir = await hb.kvGet('mir:' + B.bid), skip = new Set(['b' + B.bid].concat(mir && mir.blk ? ['b' + mir.blk] : []).concat(mir && mir.note ? ['n' + mir.note] : []).concat(X.main.concat(X.twin).map((n) => 'n' + n.id)));
  const twinBlk = (x) => mirMine(x, B.bid) || (x.k === 'b' && x.sys && (x.unit === 5 || x.unit === 12) && D0.items.concat(D1.items).some((y) => y.k === 'b' && y.id === B.bid && Math.abs(y.s - x.s) <= 5 * 60e3));
  const tw = MIRROR[unit], clash = [];
  for (const x of D1.items) {
    if (x.unit !== unit && x.unit !== tw) continue;
    if (skip.has(x.k + x.id) || twinBlk(x)) continue;
    if (f.holdRef && x.k === 'n' && String(x.name || '').includes('ref ' + f.holdRef)) continue;   /* this move's own ONLINE HOLD note (a remembered day may still list it) */
    if (x.s < e && x.e > s) clash.push(ROOMS[x.unit][0] + ': ' + (x.k === 'b' ? (x.sys ? 'twin room booking' : 'booking ' + (x.name || 'guest')) : HOLD_RE.test(x.name || '') ? 'an online guest is paying for this time' : MIR_RE.test(x.name || '') ? 'twin room booking' : (x.blk ? 'room blocked' : 'note: ' + String(x.name || '').slice(0, 40))) + ' ' + clock12(x.s) + '–' + clock12(x.e));
  }
  const closeT = sgMs0(sgDay(s - SHADOW_TILL * 60e3) + ' ' + hhmm(CLOSE)); if (e - BUF * 60e3 > closeT + 60e3) clash.push('past closing time (11:15pm)');
  /* the fee */
  const ph = await holidays(), pk = (d) => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w === 0 || w === 5 || w === 6 || ph.has(d); };
  const oPeak = pk(B.date), held = await hb.holdOfBid(B.bid), oq = await quote(env, { unit: B.unit, date: B.date, time: B.time, hours: Math.min(6, Math.max(3, B.hours)) }).catch(() => null);
  const paid = held && held.data && held.data.q ? +held.data.q.total : oq ? oq.total : 0;
  const pN = mvPace(D1, unit, date, q.peak, now)[0], why = mvPace(D1, unit, date, q.peak, now)[1], pO = mvPace(D0, B.unit, B.date, oPeak, now)[0];
  const lN = (s - now) / 3600e3, lO = (B.s - now) / 3600e3, m = mins(time), mO = mins(B.time);
  const v3N = mvPrice3(ROOMS[unit][1], q.peak, m), v3O = mvPrice3(ROOMS[B.unit][1], oPeak, mO);
  const money = mvExpV(unit, m, lN, q.peak, pN) - mvExpV(B.unit, mO, lO, oPeak, pO) - Math.max(0, v3N - v3O);
  const twin = mvTwin(D1, unit, s, e, skip), eb = mO === EB_START;
  /* the fee in two parts (owner, 12 Nov): the move – upgrade $5 (bigger room) / peak time $5 (same kind of room) / move $15 –
     plus "popular time" +$10/+$20 for what the move part doesn't cover; Vale/Atlas straight after a session in the same twin
     room +$10, the other twin room −$10 where that still covers the cost. Early-bird bookings: always move $15. */
  /* same rule as the guest page's gLogic.feeOf (owner, 14 Nov): add hours = no fee; $5 only for a bigger kind of room or the same kind at a dearer rate */
  const RK = { netflix: 1, deluxe: 2, vip: 3 }, rN = RK[ROOMS[unit][1]], rO = RK[ROOMS[B.unit][1]], addOnly = unit === B.unit && date === B.date && time === B.time && hours > B.hours;
  let dearer = false; try { dearer = (await quote(env, { unit, date, time, hours: 3 })).total > (await quote(env, { unit: B.unit, date: B.date, time: B.time, hours: 3 })).total + 0.004; } catch (e) {}
  const up = !eb && q.total > paid + 0.004 && (rN > rO || (rN === rO && dearer)), base = addOnly ? 0 : up ? 5 : 15, name = addOnly ? 'add hours' : up ? (rN > rO ? 'upgrade' : 'peak time') : 'move';
  const xs = money - base; let add = addOnly || xs <= 5 ? 0 : Math.min(20, Math.ceil((xs - 5) / 5) * 5);   /* $5 steps, same as the guest page (owner, 12 Nov) */
  if (addOnly) add = 0; else if (twin === 'same') add = Math.min(20, add + 10); else if (twin === 'other' && add && base + add - 10 >= money - 5) add -= 10;
  const diff = Math.max(0, Math.round((q.total - paid) * 100) / 100), fee = base + add;
  return { ok: !clash.length, clash, ext: X.min, from: { bid: B.bid, code: B.code, room: ROOMS[B.unit][0], unit: B.unit, date: B.date, time: B.time, hours: B.hours, name: B.name, paid, online: !!held },
    to: { room: q.room, unit, date, time, hours, end: q.end, price: q.total, peak: q.peak, earlyBird: q.earlyBird },
    level: name, base, add, fee, diff, total: Math.round((fee + diff) * 100) / 100, reason: [why, twin === 'same' ? 'same Vale/Atlas room straight after another session' : twin === 'other' ? 'other Vale/Atlas room – easy turnaround' : ''].filter(Boolean).join(' · '),
    lostSales: Math.round(money * 100) / 100 };
}
/* do the move in SimplyBook (after payment, or waived / paid in shop) */
async function mvExecute(env, mv, how) {
  const hb = book(env);
  if (!(await hb.lock('mvlock:' + mv.from.bid, 120e3))) return { error: 'Someone is moving this booking right now.' };
  try {
    if (mv.hold || mv.holdNotes) { if (mv.holdNotes && !mv.holdNotesDone) { await holdNotesDel(env, mv.holdNotes).catch(() => null); mv.holdNotesDone = Date.now(); } await hb.mvHoldDrop(mv.ref).catch(() => null); }   /* our own hold off, then the fresh check and the move */
    const Q = await mvQuote(env, { bid: mv.from.bid, unit: mv.to.unit, date: mv.to.date, time: mv.to.time, hours: mv.to.hours, holdRef: mv.ref });
    if (!Q.ok) return { error: 'That time isn’t free any more: ' + Q.clash.join('; '), clash: Q.clash };
    const B = await mvBooking(env, mv.from.bid), q = await quote(env, { unit: mv.to.unit, date: mv.to.date, time: mv.to.time, hours: mv.to.hours });
    const X0 = mvExtOf(await sessDay(env, sgDay(B.s - SHADOW_TILL * 60e3)), B);
    const a = await admin(env), eB = mins(q.time) + q.hours * 60 + BUF;
    /* its own Vale/Atlas block goes first (else SimplyBook sees the twin room busy); put back if the move fails */
    const mir = await hb.kvGet('mir:' + B.bid);
    if (mir && mir.blk) { await a('cancelBooking', [mir.blk]).catch(() => null); await hb.kvSet('mir:' + B.bid, null); await hb.kvSet('mirb:' + mir.blk, null); }
    else if (mir && mir.note) { await (await sb2(env))('DELETE', '/admin/calendar-notes/' + mir.note).catch(() => null); await hb.kvSet('mir:' + B.bid, null); }
    await hb.kvSet('mvpush:' + B.bid, Date.now() + 10 * 60e3).catch(() => null);   /* set BEFORE SimplyBook hears of it: its own 'changed' alert is skipped, ours (with who + what was paid) goes instead */
    const ed = await a('editBook', [B.bid, q.eventId, q.unit, B.cid, q.date, q.time + ':00', eB >= 1440 ? addDays(q.date, 1) : q.date, hhmm(eB % 1440) + ':00', 0, B.fields]).then(() => true).catch((e) => String(e.message || e).slice(0, 160));
    await mirrorOnSb(env, B.bid, 'change').catch(() => null);   /* new block in the other twin (or the old one put back) */
    if (ed !== true) { await hb.kvSet('mvpush:' + B.bid, 0).catch(() => null); return { error: 'SimplyBook didn’t take the move – the booking is unchanged: ' + ed }; }
    /* its +h (EXT) notes follow: same length after the new end, new room, text rewritten; the Vale/Atlas twin note is redone */
    let extProb = '';
    if (X0.min) {
      try {
        const s2 = await sb2(env), d = sgMs0(q.date + ' ' + q.time) - B.s, ns = B.e + d, ne = ns + X0.min * 60e3, who = (B.name || 'guest').replace(/\s+/g, ' ').trim().split(' ')[0].slice(0, 14);
        const body = (unit, st, en, text) => ({ provider_id: unit, service_id: null, start_date_time: sgStr(st), end_date_time: sgStr(en), note_type_id: 1, note: text, mode: 'provider', time_blocked: true });
        const [first, ...rest] = X0.main;
        await s2('PUT', '/admin/calendar-notes/' + first.id, body(q.unit, ns, ne, 'EXT till ' + clock12(ne - BUF * 60e3) + ' · ' + who));
        for (const n of rest) await s2('DELETE', '/admin/calendar-notes/' + n.id).catch(() => null);
        for (const n of X0.twin) await s2('DELETE', '/admin/calendar-notes/' + n.id).catch(() => null);
        if (MIRROR[q.unit]) await s2('POST', '/admin/calendar-notes', body(MIRROR[q.unit], ns, ne, 'SYSTEM BLOCK · EXT ' + ROOMS[q.unit][0] + ' till ' + clock12(ne)));
      } catch (e) { extProb = String(e.message || e).slice(0, 120); await humanAlert(env, 'mvext-' + B.bid, 'Moved booking: its +h note didn’t follow', `${B.name || 'Guest'} moved to ${q.room} ${q.date} ${q.time}, but the extra-hours (EXT) note didn’t move: ${extProb}. Fix it in SimplyBook (or In session).`).catch(() => null); }
    }
    const rec = { t: Date.now(), bid: B.bid, name: B.name, ext: X0.min, extProb, from: mv.from, to: { room: q.room, unit: q.unit, date: q.date, time: q.time, hours: q.hours }, level: mv.level, feeWas: mv.feeWas, fee: mv.fee, diff: mv.diff, total: mv.total, how, by: mv.by || '', why: mv.why || '', ref: mv.ref || '', guest: !!mv.guest, addHours: !!mv.addHours, moveNo: mv.moveNo || 0, add: mv.add || 0, snug: !!mv.snug, cost: mv.cost != null ? Math.round(mv.cost * 100) / 100 : null };
    await hb.holdMove(B.bid, q, rec).catch(() => null);   /* the guest's booking page shows the new room and time */
    await hb.kvSet('gapc', {}).catch(() => null); await hb.kvSet('gcal', null).catch(() => null);
    await hb.onSb(B.bid, 'change').catch(() => null);   /* guest TV messages follow */
    /* its noise block (4+ guests: Max/Atlas → Bella, Bella → Atlas) follows now – old day and new day – instead of waiting for
       SimplyBook's notice or the next sweep (review 14 Nov: up to an hour, or two days for far-off dates) */
    await noiseSync(env, [sgDay(B.s), q.date], 'moved').catch((e) => console.log('[noise] moved ' + String(e.message || e).slice(0, 120)));
    await autoRun(env, 'moved').catch(() => null);
    const L = (await hb.kvGet('mvlog')) || []; L.unshift(rec); await hb.kvSet('mvlog', L.slice(0, 300));
    await mvStats(env, true).catch(() => null);   /* trip-wires: a push alert when one turns red */
    /* staff phones (owner, 12 Nov): who moved it and what was paid – same tag as the booking's own alert, so it replaces "MOVED" */
    if (env.VAPID_JWK) {
      const sp = (x) => (x.room === 'Max' || +x.unit === 11 ? 'Max' : x.room) + ' ' + new Date(x.date + 'T12:00:00Z').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(/,/g, '') + ', ' + clock12(sgMs0(x.date + ' ' + x.time));
      const paid = +mv.total > 0 ? 'paid $' + (+mv.total).toFixed(2).replace(/\.00$/, '') + ' (fee $' + (+mv.fee) + (+mv.diff > 0 ? ' + $' + (+mv.diff).toFixed(2).replace(/\.00$/, '') + ' difference' : '') + ')' : 'no charge' + (mv.grace ? ' (free 15 min)' : '');
      await pushAll(env, 'booking', { title: roomTitle(q.unit) + ' · ' + (B.name || 'Guest'), body: (mv.addHours || (mv.from.date === q.date && mv.from.time === q.time && +mv.from.unit === +q.unit && q.hours > mv.from.hours) ? '➕ HOURS ADDED ' : '🔁 RESCHEDULED ') + (mv.guest ? 'online by the guest' + (mv.moveNo === 2 ? ' (2nd move)' : '') : 'by ' + (mv.by || 'staff')) + '\nwas ' + sp(mv.from) + (mv.from.hours ? ' · ' + mv.from.hours + 'h' : '') + '\nnow ' + sp({ room: q.room, unit: q.unit, date: q.date, time: q.time }) + ' · ' + q.hours + 'h\n' + paid, tag: 'bk' + B.bid, url: '/?tab=resched', ctx: { type: 'booking', change: 'move', bid: String(B.bid), room: q.room, name: B.name || '' } }).catch(() => null);
    }
    return { ok: true, moved: rec };
  } finally { await hb.kvSet('mvlock:' + mv.from.bid, 0); }
}
async function mvPayStatus(env, mv) {
  for (const p of mv.prs || []) {
    const pr = await hitpay(envFor(env, p.env || 'live'), 'GET', '/payment-requests/' + p.id).catch(() => null);
    const pays = (pr && pr.payments) || [], want = Math.round(mv.total * 100);
    if (pr && (pr.status === 'completed' || pays.some((x) => /^(succeeded|completed|paid)$/i.test(String(x.status || '')) && Math.round(+x.amount * 100) === want))) return { paid: true, via: p.kind };
  }
  return { paid: false };
}
/* let go of a move's hold: its SimplyBook ONLINE HOLD notes, the kv entry and (when closing it unpaid) its payment link */
async function mvHoldRelease(env, mv, status) {
  const hb = book(env);
  if (mv.holdNotes && mv.holdNotes.length && !mv.holdNotesDone) { await holdNotesDel(env, mv.holdNotes).catch(() => null); mv.holdNotesDone = Date.now(); }
  await hb.mvHoldDrop(mv.ref).catch(() => null);
  if (status) { for (const p of mv.prs || []) await cancelLink(envFor(env, p.env || 'live'), p.id); mv.status = status; }
  await hb.kvSet('mv:' + mv.ref, mv);
}
async function mvComplete(env, ref, source) {
  const hb = book(env), mv = await hb.kvGet('mv:' + ref);
  if (!mv) return { error: 'unknown move' };
  if (mv.status === 'done') return { ok: true, already: true, moved: mv.result };
  if (mv.status === 'expired' || mv.status === 'released') { const st0 = await mvPayStatus(env, mv).catch(() => ({})); if (!st0.paid) return { paid: false, closed: mv.status }; }   /* money that still arrived is honoured below */
  if (!(await hb.lock('mvdone:' + ref, 120e3))) return { busy: true };
  const st = await mvPayStatus(env, mv); if (!st.paid) { await hb.kvSet('mvdone:' + ref, 0); return { paid: false }; }
  const r = await mvExecute(env, mv, 'paid ' + (st.via || 'HitPay'));
  mv.status = r.ok ? 'done' : 'failed'; mv.result = r.moved || null; mv.err = r.error || ''; await hb.kvSet('mv:' + ref, mv);
  if (!r.ok) await humanAlert(env, 'move-' + ref, 'Paid move didn’t go through', `${mv.from.name || 'Guest'} paid $${mv.total.toFixed(2)} to move ${mv.from.room} ${mv.from.date} ${mv.from.time} → ${mv.to.room} ${mv.to.date} ${mv.to.time}, but: ${r.error}. Move it by hand or refund (HitPay). Ref ${ref}.`).catch(() => null);
  return r;
}
/* ===== Guest rescheduling – the rules and the fee (owner, 12 Nov; docs/rescheduling-plan.md). ONE copy of the logic: the
   engine runs it to charge, and serves the very same function to the guest page (/move/logic.js) to show prices, so the
   price on the card is always the price charged. Plain JS on purpose (it runs in browsers too) – no engine helpers inside.
   C = { now: minutes since midnight of day 0 (SG), days: [{date, peak}], cal: [{Room: [[start, end(+cleaning), physRoom]]}],
         bk: {room, day, t, h, paid}, moves: guest moves used, grace: first 15 min after booking / the last move } */
function gLogic(C) {
  var ROOMS = { Vale: ['#E8436A', 'netflix'], Kaeden: ['#4DB848', 'netflix'], Scarlett: ['#F2C21B', 'netflix'], Kai: ['#24B49A', 'deluxe'], Bella: ['#7A5BE0', 'deluxe'], Atlas: ['#E9E7EF', 'deluxe'], Maximillion: ['#E0402F', 'vip'] };
  var PR = { netflix: { off: [49, 16.30, 28.58, 39.20], peak: [69, 23, 40.25, 55.20], eb: { off: [16.33, 32.67, 49], peak: [23, 46, 69] } }, deluxe: { off: [79, 26.30, 39.50, 47.40], peak: [99, 33, 49.50, 59.40], eb: { off: [26.33, 52.67, 79], peak: [33, 66, 99] } }, vip: { off: [109, 36.30, 54.50, 65.40], peak: [129, 43, 64.50, 77.40], eb: { off: [36.33, 72.67, 109], peak: [43, 86, 129] } } };
  var OPEN = 660, LAST = 1215, CLOSE = 1395, BUF = 15, LOCK = 855, NOW = C.now, ND = C.days.length;
  function peak(i) { return !!(C.days[i] && C.days[i].peak); }
  function rate(i, t) { return t === OPEN ? 'eb' : peak(i) ? 'peak' : 'off'; }
  function price(room, i, t, h) { var T = ROOMS[room][1], r = rate(i, t), P = PR[T]; if (r === 'eb') { var pk = peak(i) ? 'peak' : 'off'; return 35 + (h > 3 ? P.eb[pk][h - 4] : 0); } return P[r][0] + (h > 3 ? P[r][h - 3] : 0); }
  function O() { var b = C.bk; return { room: b.room, day: b.day, t: b.t, h: b.h, paid: b.paid, eb: b.t === OPEN }; }
  function leadH() { var o = O(); return (o.day * 1440 + o.t - NOW) / 60; }
  /* owner, 18 Nov: the first 15 minutes after BOOKING are for fixing a wrong pick – any free day or time, like a booking 3+ days
     away, even when the session is tomorrow or an early bird (C.fresh; not after a move, or one paid same-day change would
     open every other day). Still closed under 3 h, and the new time still has to be 3 h+ from now. */
  function stage() { var L = leadH(); return L < 3 ? 'closed' : C.fresh ? 'early' : L < 24 ? 'day' : L < 72 ? 'late' : 'early'; }
  /* what's taken in a room on a day (bookings + cleaning, blocks, notes, people paying online); new times start 3h+ from now */
  function taken(i, room) {
    if (i < 0 || i >= ND || !C.cal[i]) return [[0, 2000]];
    var out = (C.cal[i][room] || []).map(function (x) { return x.slice(); }), o = O();
    if (room === o.room && i === o.day) out = out.filter(function (x) { return !(x[0] < o.t + o.h * 60 + BUF && x[1] > o.t); });
    var cut = NOW + 180 - i * 1440; if (cut > OPEN) out.push([OPEN, Math.min(cut, CLOSE + BUF)]);
    return out.sort(function (a, b) { return a[0] - b[0]; });
  }
  function fits(i, room, t, h) { var e = t + h * 60; if (e > CLOSE) return 'past'; var bz = taken(i, room); for (var k = 0; k < bz.length; k++) { if (t < bz[k][1] && e + BUF > bz[k][0]) return bz[k][0]; } return true; }
  /* never leave fewer sellable 3h sessions in that free stretch than it could hold before */
  function deadGap(i, room, t, h) { var bz = taken(i, room), e = t + h * 60 + BUF, pe = OPEN, ns = CLOSE + BUF, U = 180 + BUF; bz.forEach(function (x) { if (x[1] <= t && x[1] > pe) pe = x[1]; if (x[0] >= e && x[0] < ns) ns = x[0]; }); var before = Math.floor((ns - pe) / U), after = 1 + Math.floor((t - pe) / U) + Math.floor((ns - e) / U); return after < before; }
  /* the rules: '' = allowed, else why not */
  function why(i, room, t, h) {
    var o = O(), st = stage();
    if (st === 'closed') return 'closed';
    if (!ROOMS[room] || [3, 4, 5, 6].indexOf(h) < 0 || t % 15 || t < OPEN || t > LAST) return 'taken';
    if (fits(i, room, t, h) !== true) return 'taken';
    if (i === o.day && room === o.room && t === o.t && h === o.h) return 'same';
    if (i * 1440 + t - NOW < 180) return 'soon';
    if (st === 'day') { if (i !== o.day) return 'sameday'; if (price(room, i, t, h) < price(o.room, o.day, o.t, o.h) || (t < o.t && room === o.room && h <= o.h)) return 'upgrade'; }
    /* owner, 14 Nov: early-bird slots are prized – we want that guest to come. On their own day they may always start later or
       add hours; another day only while 3+ days away (a slot given up later than that rarely sells again). And for everyone:
       later on your OWN day is never "a new morning slot", so the 2:15pm rule doesn't apply to it. */
    if (st === 'late' && o.eb && i !== o.day) return 'sameday';
    if (st === 'late' && t < LOCK && !(i === o.day && t >= o.t)) return 'lock';
    /* ADD HOURS (owner, 14 Nov, option C): measured from the day as it really is – the room's actual bookings, with this
       booking where it sits now. If the longer session leaves room for just as many 3h bookings after it, it's always offered.
       If it costs one, it's offered only when the extra hours earn at least what is lost (each lost slot's price × its chance
       of still selling) – else 'gapadd' = "WhatsApp us". Every other move keeps the dead-gap rule. */
    if (i === o.day && room === o.room && t === o.t && h > o.h) { if (!addPays(h)) return 'gapadd'; }
    else if (deadGap(i, room, t, h)) return 'gap';
    return '';
  }
  /* the 3h bookings that still fit after an end time e, packed back to back up to the next booking, and what they're worth */
  function packAfter(e) {
    var o = O(), ns = CLOSE + BUF, U = 180 + BUF, n = 0, v = 0;
    taken(o.day, o.room).forEach(function (x) { if (x[0] >= o.t + o.h * 60 + BUF && x[0] < ns) ns = x[0]; });
    for (var s = e; s <= LAST && s + U <= ns; s += U) { n++; v += expV(o.room, o.day, s, Math.max(0, (o.day * 1440 + s - NOW) / 60)); }
    return [n, v];
  }
  function addPays(h) { var o = O(), a = packAfter(o.t + o.h * 60 + BUF), b = packAfter(o.t + h * 60 + BUF); if (b[0] >= a[0]) return true; return price(o.room, o.day, o.t, h) - price(o.room, o.day, o.t, o.h) >= a[1] - b[1]; }
  function okStart(i, room, t) { var o = O(); if (i === o.day && room === o.room && t === o.t) return true; return [3, 4, 5, 6].some(function (h) { return why(i, room, t, h) === ''; }); }
  function starts(i, room) { var a = []; for (var t = OPEN; t <= LAST; t += 15) if (okStart(i, room, t)) a.push(t); return a; }
  function locked(i, room) { if (stage() !== 'late') return []; var a = []; for (var t = OPEN; t < LOCK; t += 15) if (fits(i, room, t, 3) === true && i * 1440 + t - NOW >= 180) a.push(t); return a; }
  function dayFull(i) { return Object.keys(ROOMS).every(function (r) { return !starts(i, r).length; }); }
  /* DEMAND: how likely a free slot still sells, by room group × time band × hours before (measured 1 Aug–10 Nov) */
  var GRP = { Vale: 'busy', Scarlett: 'busy', Kai: 'busy', Bella: 'quiet', Maximillion: 'quiet', Atlas: 'quiet', Kaeden: 'quiet' };
  var RF = { Vale: 58 / 52.7, Scarlett: 58 / 52.7, Kai: 42 / 52.7, Bella: 32 / 23.7, Maximillion: 27 / 23.7, Atlas: 12 / 23.7, Kaeden: 1 };
  var RFEB = { Vale: 15 / 35, Scarlett: 33 / 35, Kai: 57 / 35, Bella: 38 / 51, Maximillion: 74 / 51, Atlas: 41 / 51, Kaeden: 1 };
  var PT = { busy: { eb: [3, 6, 18, 35], mid: [10, 13, 31, 49], aft: [26, 29, 42, 52], eve: [32, 38, 48, 56] }, quiet: { eb: [5, 12, 22, 38], mid: [8, 12, 26, 41], aft: [12, 12, 16, 20], eve: [10, 11, 15, 17] } };
  var AVGD = { Vale: 1.36, Scarlett: 1.54, Kai: 1.14, Bella: .83, Maximillion: .98, Atlas: .57, Kaeden: .9 };
  function band(t) { return t === OPEN ? 'eb' : t < 855 ? 'mid' : t < 1035 ? 'aft' : 'eve'; }
  function shareBy(h) { var P = [[0, 1], [12, .7], [24, .56], [72, .31], [168, .15]]; if (h >= 168) return .15; for (var k = 0; k < 4; k++) if (h <= P[k + 1][0]) return P[k][1] + (P[k + 1][1] - P[k][1]) * (h - P[k][0]) / (P[k + 1][0] - P[k][0]); return .15; }
  /* how that room's bookings that day compare with normal by now (Vale + Atlas counted together) */
  function pace(i, room) {
    if (!room || !C.cal[i]) return [1, '']; var ld = (i * 1440 + OPEN - NOW) / 60; if (ld > 7 * 24) return [1, ''];
    var tw = room === 'Vale' || room === 'Atlas', bz = 0;
    (C.cal[i][room] || []).forEach(function (x) { if (x[1] - x[0] > 720) return; bz += Math.max(0, Math.min(x[1], CLOSE + BUF) - Math.max(x[0], OPEN)); });
    var n = Math.round(bz / 195), exp = (tw ? AVGD.Vale + AVGD.Atlas : AVGD[room]) * (peak(i) ? 1.2 : .9) * shareBy(Math.max(0, ld)), r = (n + .5) / (exp + .5);
    var nm = room === 'Maximillion' ? 'Max' : room; return n >= 1 && r >= 1.8 ? [1.25, nm + ' filling fast'] : r <= .4 ? [.8, 'quiet day for ' + nm] : [1, ''];
  }
  function sellP(room, i, t, lh, bd) {
    var a = PT[GRP[room]][bd || band(t)], x = [6, 12, 24, 72], p;
    if (lh <= 6) p = a[0] * Math.max(.5, lh / 6); else if (lh >= 72) p = a[3] * Math.min(1.19, 1 + .19 * (lh - 72) / 96);
    else { for (var k = 0; k < 3; k++) if (lh <= x[k + 1]) { p = a[k] + (a[k + 1] - a[k]) * (lh - x[k]) / (x[k + 1] - x[k]); break; } }
    return Math.min(.95, p / 100 * ((bd || band(t)) === 'eb' ? RFEB[room] : RF[room]) * (peak(i) ? 1.06 : .97) * pace(i, room)[0]);
  }
  /* expected value of a sale in a slot: 11am = early bird; 11:15am–2pm part early bird, part afternoon; Vale + Atlas = one space */
  function expV0(room, i, t, ld) { var b = band(t), eb = price(room, i, OPEN, 3), full = price(room, i, Math.max(t, 855), 3); if (b === 'eb') { var q = sellP(room, i, t, ld, 'eb'); return [q * eb, q]; } if (b === 'mid') { var w = (t - 675) / (840 - 675), q1 = sellP(room, i, t, ld, 'eb'), q2 = sellP(room, i, t, ld, 'aft'); return [(1 - w) * q1 * eb + w * q2 * full, (1 - w) * q1 + w * q2]; } var q3 = sellP(room, i, t, ld); return [q3 * price(room, i, t, 3), q3]; }
  function expV(room, i, t, ld) { if (room === 'Vale' || room === 'Atlas') { var pv = expV0('Vale', i, t, ld), pa = expV0('Atlas', i, t, ld); return pv[0] + (1 - pv[1]) * pa[0]; } return expV0(room, i, t, ld)[0]; }
  /* Vale/Atlas turnaround: the session just before/after in the SAME twin room (rushed) or the OTHER one (cleaned calmly) */
  function load(i, room, t, h) {
    var r = { same: false, other: false }; if (room !== 'Vale' && room !== 'Atlas') return r; var E = t + (h || 3) * 60;
    ['Vale', 'Atlas'].forEach(function (src) { taken(i, src).forEach(function (x) { var before = x[1] <= t && t - x[1] <= 30 && x[0] > OPEN - 1 && x[1] - x[0] <= 420, after = x[0] >= E + BUF && x[0] - (E + BUF) <= 30 && x[1] - x[0] <= 420; if (!before && !after) return; var phys = x[2] || src; if (phys === room) r.same = true; else r.other = true; }); });
    return r;
  }
  function demand(i, room, t, h) { var o = O(), lN = (i * 1440 + t - NOW) / 60, lO = leadH(), vN = price(room, i, t, 3), vO = price(o.room, o.day, o.t, 3); var cost = expV(room, i, t, lN) - expV(o.room, o.day, o.t, lO) - Math.max(0, vN - vO); return { cost: cost, money: cost, load: load(i, room, t, h || o.h), p: sellP(room, i, t, lN), why: pace(i, room)[1] }; }
  function snug(i, room, t, h) { var e = t + (h || O().h) * 60 + BUF; return taken(i, room).some(function (x) { return (x[1] === t && x[0] > OPEN - 1 && !(i === 0 && x[0] === OPEN && x[1] === NOW + 180)) || x[0] === e; }); }
  /* THE FEE: MOVE $15 / UPGRADE $5 (bigger room) / PEAK TIME $5 (same kind of room) – plus the price difference – plus POPULAR
     +$5…+$20 in $5 steps; Vale/Atlas same twin back-to-back +$10, other twin −$10 where still covered; "$5 OFF" a popular slot
     that fits snugly next to another booking (guests aren't told why). Early-bird bookings: always MOVE $15. */
  function feeOf(i, room, t, h) {
    /* owner, 14 Nov: ADD HOURS (same day, room and start, just longer) = no change fee, only the extra hours' price, and it
       doesn't use up a move. $5 only for a real upgrade: a bigger kind of room (UPGRADE), or the same kind at a dearer rate
       (PEAK TIME) – longer hours alone no longer make a move "$5 peak time"; a smaller room is never an upgrade. */
    var o = O(), hh = h || o.h, d = demand(i, room, t, hh);
    if (i === o.day && room === o.room && t === o.t && hh > o.h) return { base: 0, name: 'ADD HOURS', add: 0, total: 0, d: d, snug: false, addOnly: true };
    var RK = { netflix: 1, deluxe: 2, vip: 3 }, rN = RK[ROOMS[room][1]], rO = RK[ROOMS[o.room][1]], dearer = price(room, i, t, 3) > price(o.room, o.day, o.t, 3) + .004;
    var up = !o.eb && price(room, i, t, hh) > o.paid + .004 && (rN > rO || (rN === rO && dearer)), base = up ? 5 : 15, name = up ? (rN > rO ? 'UPGRADE' : 'PEAK TIME') : 'MOVE';
    var x = d.money - base, add = x <= 5 ? 0 : Math.min(20, Math.ceil((x - 5) / 5) * 5);
    if (d.load.same) add = Math.min(20, add + 10); else if (d.load.other && add && base + add - 10 >= d.money - 5) add -= 10;
    var sn = !o.eb && !d.load.same && add > 0 && snug(i, room, t, hh) && base + add - 5 >= d.money - 5; if (sn) add -= 5;
    return { base: base, name: name, add: add, total: base + add, d: d, snug: sn };
  }
  /* what the guest pays in change fee for this slot: free in the grace minutes; the 2nd move +$10 */
  function fee(i, room, t, h) { if (C.grace) return 0; var F = feeOf(i, room, t, h); if (F.addOnly) return 0; return F.total + (C.moves === 1 ? 10 : 0); }
  function diff(i, room, t, h) { return Math.max(0, Math.round((price(room, i, t, h) - O().paid) * 100) / 100); }
  function total(i, room, t, h) { return Math.round((fee(i, room, t, h) + diff(i, room, t, h)) * 100) / 100; }
  return { ROOMS: ROOMS, OPEN: OPEN, LAST: LAST, CLOSE: CLOSE, BUF: BUF, LOCK: LOCK, O: O, peak: peak, rate: rate, price: price, leadH: leadH, stage: stage, taken: taken, fits: fits, why: why, starts: starts, locked: locked, dayFull: dayFull, pace: pace, sellP: sellP, feeOf: feeOf, fee: fee, diff: diff, total: total, snug: snug };
}
/* ===== Guest rescheduling online (owner, 12 Nov: "launch all") – book.round2.sg/move?ref=… from the booking page.
   The calendar for the guest page comes from ONE SimplyBook bookings read + ONE notes read for the next month, kept 3 min and
   wiped on every change (same moments as the booking board's memory) – never the per-room free-time calls (SimplyBook limit).
   The move itself is the staff move (mvExecute): after payment, re-checked fresh, then SimplyBook editBook + the usual chain. */
const G_NAME = (u) => (+u === 11 ? 'Maximillion' : ROOMS[u][0]);
const G_DAYS = 31, G_TTL = 3 * 60e3;
async function gCalItems(env, from, to, fresh) {
  const hb = book(env), C = fresh ? null : await hb.kvGet('gcal').catch(() => null);
  if (C && C.from === from && C.to >= to && Date.now() - C.t < G_TTL) return C.items;
  const a = await admin(env), s2 = await sb2(env);
  const [bk, nt] = await Promise.all([
    a('getBookings', [{ booking_type: 'non_cancelled', date_from: from, date_to: to }]),
    notesRange(s2, from, to),
  ]);
  const items = [];
  for (const b of Object.values(bk || {})) {
    const s = sgMs0(b.start_date || b.start_date_time), e = sgMs0(b.end_date || b.end_date_time), unit = +b.unit_id;
    if (!s || !e || !ROOMS[unit]) continue;
    const cid = String(b.client_id || ''), name = String(b.client || b.client_name || '');
    items.push({ k: 'b', id: String(b.id), unit, s, e, sys: SYS_CLIENTS.includes(cid) || SYS_RE.test(name) });
  }
  for (const n of (nt || [])) {
    const s = sgMs0(n.start_date_time), e = sgMs0(n.end_date_time), unit = +n.provider_id;
    if (!n.time_blocked || !s || !e || !ROOMS[unit]) continue;
    const txt = String(n.note || '');
    items.push({ k: 'n', id: String(n.id), unit, s, e, sys: SYS_RE.test(txt), ext: EXT_RE.test(txt) });
  }
  await hb.kvSet('gcal', { t: Date.now(), from, to, items }).catch(() => null);
  return items;
}
/* everything the rules need for one booking (C for gLogic), or { stop: why } */
async function gCtx(env, ref, fresh) {
  const hb = book(env), h = await hb.get(String(ref || '').replace(/[^A-Z0-9]/g, ''));
  if (!h || !h.data || !h.data.q) return { stop: 'notfound' };
  if (h.status === 'cancelled') return { stop: 'cancelled' };
  const d = h.data, bid = d.done && d.done.bookingId ? String(d.done.bookingId) : '';
  const dry = !!(d.done && d.done.dryRun);   /* a test run that never went into SimplyBook: same page, can't really be moved */
  if (h.status !== 'paid' || (!bid && !dry)) return { stop: 'notbooked' };
  const now = Date.now(), today = sgDay(now), d0 = sgMs0(today + ' 00:00');
  const q = d.q, bS = sgMs0(q.date + ' ' + q.time), bDay = Math.round((sgMs0(q.date + ' 00:00') - d0) / 86400e3);
  const ND = Math.min(70, Math.max(G_DAYS, bDay + 31))   /* 19 Nov: was bDay + 8 – a guest booked for 12 Dec couldn't see past 19 Dec to move to 26 Dec */, to = addDays(today, ND);
  const items = await gCalItems(env, addDays(today, -1), to, fresh);
  /* the booking as SimplyBook has it now (staff may have changed it there) */
  const me = dry ? { k: 'b', id: 'dry', unit: q.unit, s: bS, e: bS + (q.hours * 60 + BUF) * 60e3 } : items.find((x) => x.k === 'b' && x.id === bid);
  if (!me || (dry && bS < now)) return { stop: bS < now ? 'past' : 'gone' };
  const mir = await hb.kvGet('mir:' + bid), skip = new Set(['b' + bid].concat(mir && mir.blk ? ['b' + mir.blk] : []).concat(mir && mir.note ? ['n' + mir.note] : []));
  const mvH = await hb.mvHoldsAll(); for (const x of mvH) if (x.bid === bid) for (const id of x.notes || []) skip.add('n' + id);   /* this guest's own unpaid move hold never blocks them */
  /* its +h (EXT) notes and the twin's copy of them: an extended booking is moved by staff (WhatsApp) */
  let ext = 0, end = me.e; for (;;) { const nx = items.find((x) => x.k === 'n' && x.ext && x.unit === me.unit && Math.abs(x.s - end) <= 5 * 60e3 && !skip.has('n' + x.id)); if (!nx) break; skip.add('n' + nx.id); ext += nx.e - nx.s; end = nx.e; }
  if (MIRROR[me.unit]) for (const x of items) if (x.k === 'n' && x.sys && x.unit === MIRROR[me.unit] && x.s >= me.s - 5 * 60e3 && x.e <= end + 5 * 60e3) skip.add('n' + x.id);
  for (const x of items) if (x.k === 'b' && x.sys && (x.unit === 5 || x.unit === 12) && Math.abs(x.s - me.s) <= 5 * 60e3 && Math.abs(x.e - me.e) <= 5 * 60e3 && x.unit !== me.unit) skip.add('b' + x.id);
  const ph = await holidays(), days = [], cal = [];
  for (let i = 0; i < ND; i++) { const date = addDays(today, i), w = new Date(date + 'T00:00:00Z').getUTCDay(); days.push({ date, peak: w === 0 || w === 5 || w === 6 || ph.has(date) }); const o = {}; for (const u of Object.keys(ROOMS)) o[G_NAME(u)] = []; cal.push(o); }
  const put = (unit, s, e, phys) => {
    for (let i = Math.max(0, Math.floor((s - d0) / 86400e3) - 1); i < ND && i <= Math.floor((e - d0) / 86400e3); i++) {
      const ds = d0 + i * 86400e3, a = Math.round((s - ds) / 60e3), b = Math.round((e - ds) / 60e3);
      if (b <= 0 || a >= 2000) continue;
      cal[i][G_NAME(unit)].push([Math.max(0, a), Math.min(2000, b), phys]);
    }
  };
  for (const x of items) {
    if (skip.has(x.k + x.id)) continue;
    /* which Vale/Atlas room a session is really in: a SYSTEM BLOCK is the other twin's guests */
    const phys = (x.unit === 5 || x.unit === 12) && x.sys ? G_NAME(MIRROR[x.unit]) : G_NAME(x.unit);
    put(x.unit, x.s, x.e, phys);
  }
  /* people paying online right now (the board's holds) */
  for (const r of await hb.rows(`SELECT unit, s, e, date FROM holds WHERE date >= ? AND ((status = 'pending' AND exp > ?) OR (status = 'booking' AND created > ?))`, today, now, now - 3 * 3600e3)) {
    const dS = sgMs0(r.date + ' 00:00'); for (const u of [r.unit, MIRROR[r.unit]].filter(Boolean)) put(u, dS + r.s * 60e3, dS + (r.e + BUF) * 60e3, G_NAME(r.unit));
  }
  for (const x of mvH) if (x.bid !== bid && x.exp > now) { const dS = sgMs0(x.date + ' 00:00'); for (const u of x.units) put(u, dS + x.s * 60e3, dS + (x.e + BUF) * 60e3, G_NAME(x.unit)); }   /* another guest is paying for a move into it */
  const moves = (d.moves || []).filter((m) => m.guest && !m.addHours), last = Math.max((d.done && d.done.at) || h.created || 0, ...moves.map((m) => m.t || 0));
  const hours = Math.round((me.e - me.s - BUF * 60e3) / 3600e3), t = Math.round((me.s - (d0 + bDay * 86400e3)) / 60e3);
  const paid = d.paid != null ? +d.paid : +q.total;
  const C = { now: Math.floor((now - d0) / 60e3), days, cal, bk: { room: G_NAME(me.unit), day: Math.round((sgMs0(sgDay(me.s) + ' 00:00') - d0) / 86400e3), t: sgMins(me.s), h: hours, paid }, moves: moves.length, grace: now - last < 15 * 60e3, fresh: !(d.moves || []).length && now - ((d.done && d.done.at) || h.created || 0) < 15 * 60e3 };
  return { h, d, bid, C, ext, today, graceEnd: last + 15 * 60e3, moves, dry };
}
function sgMins(ms) { const x = new Date(ms + 8 * 3600e3); return x.getUTCHours() * 60 + x.getUTCMinutes(); }
async function gApi(env, f, origin) {
  const hb = book(env), ref = String(f.ref || '').replace(/[^A-Z0-9]/g, '');
  if (NC_RE.test(ref)) return noteApi(env, hb, ref, f);   /* a session saved as a note (16 Nov) */
  const beta = await hb.getMode();
  if (beta.gResched === false) return { stop: 'off' };
  if (f.mv) {   /* after paying: did it go through? */
    const mref = String(f.mv).replace(/[^A-Z0-9]/g, ''), mv = await hb.kvGet('mv:' + mref);
    if (!mv || mv.guestRef !== ref) return { error: 'Unknown move.' };
    if (mv.status === 'pending') await mvComplete(env, mref, 'guest page').catch(() => null);
    if (f.back === '1') { const m1 = await hb.kvGet('mv:' + mref); if (m1 && m1.status === 'pending' && m1.guest && !(await mvPayStatus(env, m1).catch(() => ({ paid: true }))).paid) await mvHoldRelease(env, m1, 'released').catch(() => null); }   /* came back without paying → the slot is free again now */
    const m2 = await hb.kvGet('mv:' + mref); return { ok: true, status: m2.status, moved: m2.result || null, err: m2.err ? 'not moved' : '' };
  }
  const X = await gCtx(env, ref, f.act === 'pay');
  if (X.stop) return { stop: X.stop };
  const info = { name: X.d.name || '', room: X.C.bk.room, code: (X.d.done && X.d.done.code) || '', ext: X.ext ? Math.round(X.ext / 60e3) : 0, graceEnd: X.graceEnd, made: (X.d.done && X.d.done.at) || X.h.created, paid0: +(X.d.qWas || X.d.q).total,
    staff: X.d.pay === 'staff', test: X.d.pay === 'test' || !!X.dry, dry: !!X.dry, pax: X.d.pax || '', tv: (X.d.done && X.d.done.tv && X.d.done.tv.code) || '', msg: X.d.msg ? { title: String(X.d.msg.title || '').slice(0, 60), after: +X.d.msg.after || 0 } : null, moves: (X.d.moves || []).map((m) => ({ t: m.t, guest: !!m.guest, from: m.from, to: m.to, fee: m.fee, diff: m.diff, total: m.total, ref: m.ref || '', how: m.how, add: !!m.addHours })) };
  if (f.act !== 'pay') return { ok: true, C: X.C, info };
  /* PAY: the same rules and fee on fresh data */
  if (X.dry) return { error: 'This is a test booking that was never put in our calendar, so it can’t really be moved. Everything up to here works the same as a real booking.' };
  if (X.ext) return { error: 'This booking has extra time added – WhatsApp us to move it.' };
  const L = gLogic(X.C), room = String(f.room || ''), i = X.C.days.findIndex((x) => x.date === f.date), t = +f.t, hrs = +f.h;
  if (i < 0 || !L.ROOMS[room]) return { error: 'Pick a day and room again.' };
  const w = L.why(i, room, t, hrs);
  if (w) return { error: { taken: 'That time was just taken – pick another.', soon: 'New times must be at least 3 hours from now.', closed: 'No rescheduling within 3 hours of your session.', sameday: 'Under 24 hours before: same-day changes only.', upgrade: 'Under 24 hours before: upgrades only.', lock: 'Under 3 days before: new times from 2:15pm only.', gap: 'That time isn’t available.', gapadd: 'Those extra hours can’t be added online – WhatsApp us and we’ll check.', same: 'That’s your booking as it is.' }[w] || 'That time isn’t available.', why: w, C: X.C };
  const F = L.feeOf(i, room, t, hrs), fee = L.fee(i, room, t, hrs), diff = L.diff(i, room, t, hrs), total = L.total(i, room, t, hrs);
  if (X.C.moves >= 2 && !F.addOnly) return { error: 'You’ve used both moves for this booking – WhatsApp us.' };
  if (f.total != null && Math.abs(+f.total - total) > 0.004) return { changed: true, total, fee, diff, C: X.C };
  const unit = +Object.keys(ROOMS).find((u) => G_NAME(u) === room), time = hhmm(t);
  /* the staff move's own fresh check (SimplyBook read now, its +h, the twin) */
  const Q = await mvQuote(env, { bid: X.bid, unit, date: f.date, time, hours: hrs });
  if (!Q.ok) return { error: 'That time was just taken – pick another.', C: X.C };
  const mref = 'MV' + crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
  const mv = { ref: mref, status: 'pending', t: Date.now(), from: Q.from, to: Q.to, level: F.name.toLowerCase(), feeWas: fee, fee, diff, total, add: F.add, snug: F.snug, cost: F.d.money, by: 'guest online', why: '', prs: [], guest: true, guestRef: ref, addHours: !!F.addOnly, moveNo: F.addOnly ? 0 : X.C.moves + 1, grace: !!X.C.grace };
  if (total < 0.01) {
    await hb.kvSet('mv:' + mref, mv);
    const r = await mvExecute(env, mv, 'guest · nothing to pay');
    mv.status = r.ok ? 'done' : 'failed'; mv.result = r.moved || null; mv.err = r.error || ''; await hb.kvSet('mv:' + mref, mv);
    return r.ok ? { ok: true, done: true, mv: mref } : { error: 'That time was just taken – pick another.', C: X.C };
  }
  /* HOLD the new slot while they pay – the booking page's rules (owner, 14 Nov): 10 minutes, the room and its twin, a SimplyBook
     ONLINE HOLD note so staff see it, the payment page ends with the hold. A new try by the same booking drops its old hold. */
  const hs = t, he = t + hrs * 60, exp = Date.now() + HOLD_SEC * 1000;
  const H = await hb.mvHoldAdd({ ref: mref, bid: X.bid, date: f.date, unit, units: [unit, MIRROR[unit]].filter(Boolean), s: hs, e: he, exp, notes: [] });
  for (const o of H.old || []) { const om = await hb.kvGet('mv:' + o.ref); if (om && om.status === 'pending' && !(await mvPayStatus(env, om).catch(() => ({}))).paid) await mvHoldRelease(env, om, 'released').catch(() => null); }
  if (!H.ok) return { error: 'Someone is paying for that time right now – pick another, or try again in 10 minutes.', C: X.C };
  mv.hold = { exp }; await hb.kvSet('mv:' + mref, mv);
  mv.holdNotes = await holdNotesMake(env, mref, { date: f.date, time, hours: hrs, unit, room }, X.d.pax || 0).catch(() => []);
  if (mv.holdNotes.length) await hb.mvHoldNotes(mref, mv.holdNotes);
  await hb.kvSet('mv:' + mref, mv);
  const when = new Date(f.date + 'T00:00:00Z').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const e = envFor(env, X.d.pay === 'test' ? 'test' : 'live');
  const form = { amount: total.toFixed(2), currency: 'SGD', purpose: `Round2 reschedule → ${room === 'Maximillion' ? 'Max' : room} · ${when} ${clock12(sgMs0(f.date + ' ' + time))} (change fee $${fee}${diff ? ' + $' + diff.toFixed(2) + ' price difference' : ''})`,
    reference_number: mref + 'G', webhook: `${origin}/move/hitpay`, redirect_url: `${PUBLIC_BOOK}/move?ref=${ref}&mv=${mref}`, name: X.d.name || 'Round2 guest',
    expiry_date: new Date(exp + PAGE_GRACE + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ') };   /* the payment page ends with the hold */
  if (X.d.email && /@/.test(X.d.email)) form.email = X.d.email;
  let pr; try { pr = await hitpay(e, 'POST', '/payment-requests', form); } catch (err) { await mvHoldRelease(env, mv, 'released').catch(() => null); throw err; }
  mv.prs.push({ id: pr.id, kind: 'online', env: X.d.pay === 'test' ? 'test' : 'live' }); await hb.kvSet('mv:' + mref, mv);
  return { ok: true, url: pr.url, mv: mref, total, holdUntil: exp };
}
/* ===== Rescheduling beta: stats and trip-wires (owner, 12 Nov – the demo's owner view, live). Last 28 days of moves.
   Red → one push alert a day per trip-wire ("we review the rules"). Moves before 12 Nov have no lost-sale estimate. */
const MV_WIRES = [
  { k: 'moved', name: 'of online bookings moved', lim: 15, bad: (v) => v > 15, limTxt: 'limit 15%' },
  { k: 'short', name: 'of moves were under 3 days before', lim: 50, bad: (v) => v > 50, limTxt: 'limit 50%' },
  { k: 'peak', name: 'of moves went into Fri–Sun evenings', lim: 33, bad: (v) => v > 33, limTxt: 'limit 33%' },
  { k: 'rebook', name: 'of freed slots were booked again', lim: 15, bad: (v) => v < 15, limTxt: 'at least 15%' },
  { k: 'profit', name: 'average gain per move (fee + difference − estimated lost sale)', lim: 0, bad: (v) => v < 0, limTxt: 'above $0', money: true },
];
async function mvStats(env, alert) {
  const hb = book(env), now = Date.now(), since = now - 28 * 86400e3, L = ((await hb.kvGet('mvlog')) || []).filter((m) => m.t >= since);
  const booked = (await hb.rows(`SELECT COUNT(*) AS n FROM holds WHERE status IN ('paid', 'cancelled') AND created >= ? AND json_extract(data, '$.done.bookingId') IS NOT NULL`, since))[0].n;
  const G = L.filter((m) => m.guest), lead = (m) => (sgMs0(m.from.date + ' ' + m.from.time) - m.t) / 3600e3;
  const pct = (a, b) => (b ? Math.round(100 * a / b) : 0), dow = (d) => new Date(d + 'T00:00:00Z').getUTCDay();
  /* freed slots booked again: one SimplyBook read over the moved-from dates */
  let rebooked = 0, freedPast = 0;
  if (L.length) {
    try {
      const ds = L.map((m) => m.from.date).sort(), a = await admin(env);
      const bk = Object.values((await a('getBookings', [{ booking_type: 'non_cancelled', date_from: ds[0], date_to: ds[ds.length - 1] }])) || {});
      for (const m of L) {
        const s = sgMs0(m.from.date + ' ' + m.from.time), e = s + (m.from.hours || 3) * 3600e3, tw = MIRROR[m.from.unit];
        freedPast++;
        if (bk.some((b) => { const u = +b.unit_id, bs = sgMs0(b.start_date || b.start_date_time), be = sgMs0(b.end_date || b.end_date_time); return (u === m.from.unit || (tw && u === tw && !SYS_CLIENTS.includes(String(b.client_id)))) && String(b.id) !== String(m.bid) && bs < e && be > s; })) rebooked++;
      }
    } catch (e) { freedPast = 0; }
  }
  const withCost = L.filter((m) => m.cost != null);
  const v = {
    moved: pct(G.length, booked), short: pct(L.filter((m) => lead(m) < 72).length, L.length),
    peak: pct(L.filter((m) => [0, 5, 6].includes(dow(m.to.date)) && mins(m.to.time) >= 1035).length, L.length),
    rebook: pct(rebooked, freedPast), profit: withCost.length ? Math.round(withCost.reduce((a, m) => a + (+m.fee || 0) + (+m.diff || 0) - (+m.cost || 0), 0) / withCost.length * 100) / 100 : 0,
  };
  const wires = MV_WIRES.map((w) => ({ k: w.k, name: w.name, value: v[w.k], money: !!w.money, lim: w.limTxt, red: L.length >= 5 && w.bad(v[w.k]), n: w.k === 'profit' ? withCost.length : w.k === 'rebook' ? freedPast : w.k === 'moved' ? booked : L.length }));
  const out = { ok: true, since, moves: L.length, guest: G.length, staff: L.length - G.length, free: L.filter((m) => !(+m.total > 0)).length, booked,
    fees: L.reduce((a, m) => a + (+m.fee || 0), 0), diffs: L.reduce((a, m) => a + (+m.diff || 0), 0), lowered: L.reduce((a, m) => a + Math.max(0, (+m.feeWas || 0) - (+m.fee || 0)), 0),
    second: G.filter((m) => m.moveNo === 2).length, wires, note: L.length < 5 ? 'Trip-wires only turn red after 5 moves (too few to judge).' : '' };
  if (alert) for (const w of wires.filter((x) => x.red)) {
    const k = 'mvwire:' + w.k + ':' + sgDay(now); if (await hb.kvGet(k)) continue; await hb.kvSet(k, 1);
    await humanAlert(env, 'mvwire-' + w.k, 'Rescheduling trip-wire: ' + w.name, `${w.money ? '$' + w.value : w.value + '%'} ${w.name} in the last 4 weeks (${w.lim}). Time to review the reschedule rules – control centre › Bookings › Rescheduling.`).catch(() => null);
  }
  return out;
}
async function mvApi(env, hb, f, origin) {
  const act = f.action;
  if (act === 'mvday') {   /* the guest bookings on a day (shop night) */
    const day = /^\d{4}-\d\d-\d\d$/.test(f.day || '') ? f.day : sgDay(Date.now() - SHADOW_TILL * 60e3), D = await sessDay(env, day);
    const L0 = D.sessions.filter((S) => S.k === 'b' && !S.sys), codes = await hb.codesFor(L0.map((S) => S.key.slice(1)));   /* each booking's guest link (online / Add a session bookings) */
    return { ok: true, day, list: L0.sort((a, b) => a.s - b.s).map((S) => ({ link: codes[S.key.slice(1)] ? PUBLIC_BOOK + '/b/' + codes[S.key.slice(1)] : '', bid: S.key.slice(1), room: ROOMS[S.unit][0], unit: S.unit, name: S.name, s: S.s, guestEnd: S.guestEnd, hours: Math.round((S.e0 - S.s - BUF * 60e3) / 3600e3), ext: Math.round((S.end - S.e0) / 60e3), started: S.s < Date.now() })) };
  }
  if (act === 'mvquote') return Object.assign({ ok: true }, await mvQuote(env, f));
  if (act === 'mvfree') {   /* the free start times on a day for this booking (no extra SimplyBook calls: the day's notes + bookings) */
    const B = await mvBooking(env, f.bid), hours = +f.hours || B.hours, date = f.date, D = await sessDay(env, date), mir = await hb.kvGet('mir:' + B.bid), out = {};
    const X = mvExtOf(await sessDay(env, sgDay(B.s - SHADOW_TILL * 60e3)), B);
    const skip = new Set(['b' + B.bid].concat(mir && mir.blk ? ['b' + mir.blk] : []).concat(mir && mir.note ? ['n' + mir.note] : []).concat(X.main.concat(X.twin).map((n) => 'n' + n.id))), now = Date.now();
    for (const u of Object.keys(ROOMS).map(Number)) {
      const tw = MIRROR[u], L = [];
      for (let m = 660; m <= 1215; m += 15) {
        const s = sgMs0(date + ' ' + hhmm(m)), e = s + hours * 3600e3 + BUF * 60e3 + X.min * 60e3; if (s < now + 15 * 60e3) continue;
        if (m + hours * 60 + X.min > CLOSE) continue;
        if (D.items.some((x) => (x.unit === u || x.unit === tw) && !skip.has(x.k + x.id) && !mirMine(x, B.bid) && !(x.k === 'b' && x.sys && D.items.some((y) => y.id === B.bid && Math.abs(y.s - x.s) <= 5 * 60e3)) && x.s < e && x.e > s)) continue;
        L.push(m);
      }
      out[ROOMS[u][0]] = L;
    }
    return { ok: true, date, hours, ext: X.min, free: out };
  }
  if (act === 'mvpay' || act === 'mvlink') {   /* PayNow QR (mvpay) or a normal payment link for WhatsApp (mvlink) */
    const Q = await mvQuote(env, f); if (!Q.ok) return { error: 'Not free: ' + Q.clash.join('; ') };
    const fee = f.fee != null && f.fee !== '' ? Math.max(0, Math.min(Q.fee, Math.round(+f.fee))) : Q.fee, total = Math.round((fee + Q.diff) * 100) / 100;
    if (total < 1) return { error: 'Nothing to pay – use “Move now”.' };
    let ref = String(f.ref || '').replace(/[^A-Z0-9]/g, ''), mv = ref ? await hb.kvGet('mv:' + ref) : null;
    if (!mv || mv.status !== 'pending' || mv.total !== total || mv.to.unit !== Q.to.unit || mv.to.date !== Q.to.date || mv.to.time !== Q.to.time) {
      ref = 'MV' + crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
      mv = { ref, status: 'pending', t: Date.now(), from: Q.from, to: Q.to, level: Q.level, feeWas: Q.fee, fee, diff: Q.diff, total, cost: Q.lostSales, by: String(f.by || '').slice(0, 30), why: String(f.why || '').slice(0, 120), prs: [] };
    }
    const e = envFor(env, 'live'), when = new Date(Q.to.date + 'T00:00:00Z').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    const form = { amount: total.toFixed(2), currency: 'SGD', purpose: `Round2 move → ${Q.to.room} · ${when} ${Q.to.time} (fee $${fee}${Q.diff ? ' + $' + Q.diff.toFixed(2) + ' difference' : ''})`, reference_number: ref + (act === 'mvpay' ? 'Q' : 'L'), webhook: `${origin}/move/hitpay`, name: Q.from.name || 'Round2 guest' };
    if (act === 'mvpay') { form['payment_methods[]'] = 'paynow_online'; form.generate_qr = 'true'; }
    const pr = await hitpay(e, 'POST', '/payment-requests', form);
    mv.prs.push({ id: pr.id, kind: act === 'mvpay' ? 'PayNow QR' : 'link' }); await hb.kvSet('mv:' + ref, mv);
    return { ok: true, ref, total, fee, diff: Q.diff, url: pr.url, qr: act === 'mvpay' ? (pr.qr_code_data && pr.qr_code_data.qr_code) || null : null };
  }
  if (act === 'mvstatus') {   /* the control centre asks every few seconds while the QR is up */
    const ref = String(f.ref || '').replace(/[^A-Z0-9]/g, ''), mv = await hb.kvGet('mv:' + ref); if (!mv) return { error: 'Unknown move.' };
    if (mv.status === 'pending') { const r = await mvComplete(env, ref, 'poll'); const m2 = await hb.kvGet('mv:' + ref); return { ok: true, status: m2.status, moved: m2.result, err: m2.err || r.error || '' }; }
    return { ok: true, status: mv.status, moved: mv.result, err: mv.err || '' };
  }
  if (act === 'mvnow') {   /* waived, nothing to pay, or paid in shop (Tap to Pay) */
    const Q = await mvQuote(env, f); if (!Q.ok) return { error: 'Not free: ' + Q.clash.join('; ') };
    const fee = f.fee != null && f.fee !== '' ? Math.max(0, Math.min(Q.fee, Math.round(+f.fee))) : Q.fee, total = Math.round((fee + Q.diff) * 100) / 100;
    const how = f.how === 'shop' ? 'paid in shop' : total < 0.01 ? (Q.fee && !fee ? 'waived' : 'nothing to pay') : '';
    if (!how) return { error: 'There’s $' + total.toFixed(2) + ' to pay – show the QR, send a link, or tick “Paid in shop”.' };
    if (f.how !== 'shop' && fee < Q.fee && !String(f.why || '').trim()) return { error: 'Say why the fee is waived (one line).' };
    return mvExecute(env, { from: Q.from, to: Q.to, level: Q.level, feeWas: Q.fee, fee, diff: Q.diff, total, cost: Q.lostSales, by: String(f.by || '').slice(0, 30), why: String(f.why || '').slice(0, 120) }, how);
  }
  if (act === 'mvlog') return { ok: true, list: ((await hb.kvGet('mvlog')) || []).slice(0, Math.min(300, +f.n || 100)) };
  if (act === 'mvstats') return await mvStats(env, false);
  if (act === 'mvselftest') {   /* System check: the kv lock really locks (13 Nov: a same-named method had broken it) + every Vale/Atlas booking has its twin block */
    const k = 'selftest:' + crypto.randomUUID().slice(0, 8), a1 = await hb.lock(k, 30e3), a2 = await hb.lock(k, 30e3); await hb.kvSet(k, 0);
    const mir = await mirAdopt(env, false).catch((e) => ({ error: String(e.message || e) }));
    /* a move hold really blocks the slot (and a second mover), and lets go */
    const hd = addDays(sgDay(Date.now()), 300), hh = { ref: 'MVSELFTEST', bid: 'selftest', date: hd, unit: 9, units: [9], s: 900, e: 1080, exp: Date.now() + 60e3, notes: [] };
    const h1 = await hb.mvHoldAdd(hh), h2 = await hb.clash(hd, [9], 960, 1140), h3 = await hb.mvHoldAdd(Object.assign({}, hh, { ref: 'MVSELFTEST2', bid: 'selftest2' }));
    await hb.mvHoldDrop('MVSELFTEST'); await hb.mvHoldDrop('MVSELFTEST2'); const h4 = await hb.clash(hd, [9], 960, 1140);
    return { ok: true, holdWorks: h1.ok === true && h2 === true && h3.ok === false && h4 === false, lockFirst: a1, lockSecond: a2, mirMissing: (mir.missing || []).map((x) => x.room + ' ' + x.when + ' ' + x.name), mirErr: mir.error || '', mirNotes: mir.notes || 0, mirBookings: (mir.already || 0) + (mir.linked || 0) - (mir.notes || 0), pending: (await hb.mvRecent(Date.now() - 48 * 3600e3)).filter((m) => !['done', 'expired', 'released'].includes(m.status) && Date.now() - m.t > 20 * 60e3).map((m) => m.ref + ' ' + m.status) };
  }
  if (act === 'mvfinish') {   /* staff: finish a paid move that got stuck, step by step (owner, 13 Nov 2am) */
    const ref = String(f.ref || '').replace(/[^A-Z0-9]/g, ''), mv = await hb.kvGet('mv:' + ref); if (!mv) return { error: 'Unknown move.' };
    if (mv.status === 'done') return { ok: true, already: true, moved: mv.result };
    const st = await mvPayStatus(env, mv); if (!st.paid) return { error: 'HitPay doesn’t show it paid yet.', st };
    const lk0 = await hb.kvGet('mvlock:' + mv.from.bid);
    await hb.kvSet('mvdone:' + ref, Date.now() + 120e3); await hb.kvSet('mvlock:' + mv.from.bid, 0);
    const lk1 = await hb.kvGet('mvlock:' + mv.from.bid), now0 = Date.now();
    let r; try { r = await mvExecute(env, mv, 'paid ' + (st.via || 'HitPay') + ' (finished by staff)'); } catch (e) { r = { error: 'threw: ' + String(e && e.stack || e).slice(0, 600) }; }
    mv.status = r.ok ? 'done' : 'failed'; mv.result = r.moved || null; mv.err = r.error || ''; await hb.kvSet('mv:' + ref, mv);
    return Object.assign({ step: 'executed', lk0, lk1, now0, bid: mv.from.bid, lk2: await hb.kvGet('mvlock:' + mv.from.bid) }, r);
  }
  if (act === 'mvpaycheck') {   /* what HitPay says about a move's payment (staff diagnosis) */
    const mv = await hb.kvGet('mv:' + String(f.ref || '').replace(/[^A-Z0-9]/g, '')); if (!mv) return { error: 'Unknown move.' };
    const out = []; for (const p of mv.prs || []) { let pr = null, err = ''; try { pr = await hitpay(envFor(env, p.env || 'live'), 'GET', '/payment-requests/' + p.id); } catch (e) { err = String(e.message || e).slice(0, 200); }
      out.push({ id: p.id, env: p.env || 'live', err, status: pr && pr.status, amount: pr && pr.amount, payments: pr && (pr.payments || []).map((x) => ({ status: x.status, amount: x.amount })) }); }
    return { ok: true, total: mv.total, status: mv.status, claim: await hb.kvGet('mvdone:' + mv.ref), prs: out };
  }
  if (act === 'mvrecent') return { ok: true, list: (await hb.mvRecent(Date.now() - (+f.h || 48) * 3600e3)).map((m) => ({ ref: m.ref, t: m.t, status: m.status, guest: !!m.guest, guestRef: m.guestRef || '', total: m.total, fee: m.fee, diff: m.diff, from: m.from, to: m.to, err: m.err || '', prs: (m.prs || []).map((x) => x.kind + ':' + (x.env || 'live')) })) };
  return null;
}
async function gm(env, req) {
  const f = Object.fromEntries(new URLSearchParams(await req.text()));
  const act = String(f.action || ''), who = req.headers.get('cf-connecting-ip') || 'x', hb = book(env); sbWho = 'gm ' + act.slice(0, 16);
  const guest = act === 'get' || act === 'submit';
  /* wrong staff codes are counted for every staff action (overnight review 5 Nov: only some were). The right code is never
     slowed down, so a phone with an old code can't lock anyone else out on the shop wifi. */
  if (!guest && (!env.GM_STAFF || f.staff !== env.GM_STAFF) && !(await hb.gmRate('gmbad:' + who, 60))) return gmJ({ error: 'Too many wrong staff codes from here. Wait 10 minutes.' });
  if (/^mv(day|quote|free|pay|link|status|now|log|stats|recent|paycheck|finish|selftest)$/.test(act)) {   /* staff: Move a booking (control centre › Bookings) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await mvApi(env, hb, f, new URL(req.url).origin)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'fblist') {   /* staff: control centre › Feedback (30 Nov) – this week's Hard / Okay / Easy + comments, newest first */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const L = (await hb.kvGet('fb').catch(() => null)) || [], wk = Date.now() - 7 * 864e5, n = { 1: 0, 2: 0, 3: 0 };
    for (const x of L) if (x.at > wk) n[x.v]++;
    return gmJ({ ok: true, week: n, total: L.length, list: L.slice(0, +f.n || 60) });
  }
  if (/^ps4(list|map|discs|names|clean|update|look|lookres|shot|rel|prof|saves|dns|dnsget|wake|wakekey|reset|resetauto)$|^pkg(send|list|cancel|lap|cat|catset|fold|foldset)$|^memidxset$/.test(act)) {   /* staff: control centre › PS4s (13 Nov; reset + resetauto 17 Nov) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await ps4Gm(env, hb, f)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (/^mem(list|staff|unlock|pin)$/.test(act)) {   /* staff: member accounts (19 Nov) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await memGm(env, hb, f)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'queue') {   /* staff: what the timer will send, and the last send */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (f.sync) await gmList(env, hb);
    return gmJ({ ok: true, queue: await hb.qList(), follow: await hb.lList(), followLog: await hb.fLogGet(), now: Date.now() });
  }
  if (act === 'later') {   /* staff: "Show again at…" – list, set (at) or clear (at=0) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const code = String(f.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), at = +f.at || 0, now = Date.now();
    if (code && f.at !== undefined) {
      if (at && (at < now + 30e3 || at > now + 6 * 3600e3)) return gmJ({ error: 'Pick a time later today.' });
      if (at) await hb.laterSet(code, at); else await hb.laterDel(code);
    }
    return gmJ({ ok: true, later: await hb.laterList() });
  }
  if (act === 'orphans') {   /* staff: wrap-up messages whose session is gone (dry=1: just list them) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(Object.assign({ ok: true }, await msgOrphans(env, 'by hand', !!f.dry), { last: await hb.kvGet('orphanLast') })); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'shadow') {   /* staff: re-check the after-midnight markers for nights from..from+n (max 20) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const from = /^\d{4}-\d\d-\d\d$/.test(f.from || '') ? f.from : sgDay(Date.now()), n = Math.max(1, Math.min(20, +f.n || 1));
    try { return gmJ(Object.assign({ ok: true }, await shadowSync(env, Array.from({ length: n }, (_, i) => addDays(from, i))))); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'noise') {   /* staff / System check: the noise-rule blocks on a day (sync=1: bring them up to date first) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const day = /^\d{4}-\d\d-\d\d$/.test(f.day || '') ? f.day : sgDay(Date.now() - SHADOW_TILL * 60e3);
    try { const sync = f.sync ? await noiseSync(env, [day], 'by hand') : null, D = await sessDay0(env, day); return gmJ({ ok: true, day, sync, notes: D.items.filter((x) => x.k === 'n' && NOISE_RE.test(x.name)).map((x) => ({ id: x.id, unit: x.unit, s: x.s, e: x.e, text: x.name })) }); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'auto') {   /* staff: TV messages › Auto end messages */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await autoApi(env, hb, f)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'insess' || act === 'extend' || act === 'extundo' || act === 'late' || act === 'latelist' || act === 'latecancel' || act === 'latelink') {   /* staff: "In session" tab */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try {
      const r = await (act === 'insess' ? insess : act === 'extend' ? extend : act === 'late' ? late : act === 'latelist' ? latelist : act === 'latecancel' ? latecancel : act === 'latelink' ? latelink : extUndo)(env, hb, f);
      if (act !== 'insess' && act !== 'latelist' && r && !r.error) { const t = sgDay(Date.now() - SHADOW_TILL * 60e3); await noiseSync(env, [t, addDays(t, 1), f.day, f.date].filter(Boolean), act).catch(() => null); }   /* noise rule follows extensions and keyed-in sessions */
      if ((act === 'extend' || act === 'late') && r && !r.error && !f.test) await ps4ResetPoke(env, hb, act === 'extend' ? 'extended in the control centre' : 'late session added').catch(() => null);   /* 17 Nov: stop a PS4 reset countdown at once */
      return gmJ(r);
    } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'msgimport' || act === 'msgmode' || act === 'msgtest') {   /* staff: move the message store off Make (copy records in; switch where messages live) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (f.direct) return gmJ(await hb.msgAct(Object.assign({}, f, { action: f.direct })));   /* test the engine's store while Make is still live */
    if (act === 'msgimport') { let L = []; try { L = JSON.parse(f.records || '[]'); } catch (e) { return gmJ({ error: 'records must be JSON' }); } return gmJ({ ok: true, imported: await hb.msgImport(L) }); }
    const m = await hb.getMode(); if (f.set === 'on' || f.set === 'off') { m.msgLocal = f.set === 'on'; m.msgT = Date.now(); await hb.setMode(m); await hb.gmDrop('__LIST__'); if (m.msgLocal) await gmList(env, hb).catch(() => null); }
    return gmJ({ ok: true, local: !!m.msgLocal, count: await hb.msgCount() });
  }
  if (act === 'mirror') {   /* staff: Vale ↔ Atlas mirror – do=status | adopt (fix=1 blocks the missing) | on | off | run&bid=… */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const m = await hb.getMode(), d = String(f.do || 'status');
    if (d === 'adopt') return gmJ(Object.assign({ ok: true }, await mirAdopt(env, f.fix === '1')));
    if (d === 'run' && f.bid) return gmJ(await mirrorOnSb(env, String(f.bid).replace(/\D/g, ''), String(f.type || 'change')));
    if (d === 'on' || d === 'off') { m.mirror = d === 'on' ? 'engine' : 'make'; m.mirT = Date.now(); await hb.setMode(m); }
    return gmJ({ ok: true, mirror: m.mirror || 'make', since: m.mirT || 0, log: ((await hb.kvGet('mirlog')) || []).slice(0, 20) });
  }
  if (act === 'human') {   /* staff: control centre › "needs a human" list (owner, 3 Nov); sorted=<id> ticks one off */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    let L = (await hb.kvGet('human')) || [];
    if (f.sorted) { L = L.map((x) => x.id === f.sorted ? Object.assign(x, { sorted: Date.now() }) : x); await hb.kvSet('human', L); }
    return gmJ({ ok: true, list: L });   /* sorted ones stay (last 40) – the control centre shows them under History */
  }
  if (act === 'payout') {   /* staff, SANDBOX ONLY (3 Nov, trying HitPay's Payout API for paying Madd Pizza): no real money can move here.
       do=bens (list recipients) · do=ben (make the made-up "Madd Pizza (TEST)" bank recipient) · do=send&ref=<food order> (pay Madd's
       share of that order, min $1) · do=get&path=/… (look at any sandbox page, e.g. /transfers) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const e0 = rawEnv(env);
    if (!isSandbox(e0) || !e0.HITPAY_KEY) return gmJ({ error: 'The HitPay sandbox isn’t set up.' });
    const hp = async (method, path, body) => { const r = await fetch(e0.HITPAY_API + path, { method, headers: { 'X-BUSINESS-API-KEY': e0.HITPAY_KEY, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await r.text(); let j; try { j = JSON.parse(t); } catch (x) { j = { text: t.slice(0, 300) }; } return { status: r.status, body: j }; };
    const dd = String(f.do || '');
    if (dd === 'bens') return gmJ(await hp('GET', '/beneficiaries'));
    if (dd === 'get') return gmJ(await hp('GET', '/' + String(f.path || '').replace(/^\/+/, '').replace(/[^\w\/?=&.-]/g, '')));
    if (dd === 'ben') {
      const r = await hp('POST', '/beneficiaries', { country: 'sg', transfer_method: 'bank_transfer', transfer_type: 'local', currency: 'sgd', holder_type: f.htype || 'individual',
        holder_name: 'Madd Pizza (TEST)', bank_swift_code: f.swift || 'DBSSSGSGXXX', account_number: f.acct || '0123456789', nickname: 'Madd Pizza sandbox test' });
      if (r.body && r.body.id) await hb.kvSet('payBenTest', r.body.id);
      return gmJ(r);
    }
    if (dd === 'send') {
      const rec = await hb.menuGet(String(f.ref || '')); if (!rec) return gmJ({ error: 'No such food order.' });
      if (rec.pay !== 'test') return gmJ({ error: 'Only sandbox test orders here.' });
      const ben = f.ben || (await hb.kvGet('payBenTest')); if (!ben) return gmJ({ error: 'Make the test recipient first (do=ben).' });
      const amt = Math.max(100, rec.mb || 0) / 100;
      const r = await hp('POST', '/transfers', { beneficiary_id: ben, source_currency: 'sgd', source_amount: amt, reference: 'MADD ' + rec.orderNo, remark: 'TEST payout for ' + f.ref,
        remitter: { entity_type: 'company', company_name: 'Round2 (TEST)', full_name: 'Round2 test', contact_number: '+6500000000', email: 'hello@round2.sg', nationality: 'sg',
          address: { street_address: '1 Test Road', city: 'Singapore', state: 'Singapore', postal_code: '000000', country: 'sg' } } });
      return gmJ({ amount: amt, maddShare: (rec.mb || 0) / 100, ...r });
    }
    return gmJ({ error: 'do=bens|ben|send|get' });
  }
  if (act === 'acks') {   /* staff: every OK the TVs reported, per message id ({ id: { t, room } }) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (f.add && /^[A-Za-z0-9_-]{4,40}$/.test(f.add) && +f.t > 0) await hb.ackNote(String(f.room || ''), { id: f.add, t: +f.t });   /* fill in one from a TV's log */
    return gmJ({ ok: true, acks: (await hb.kvGet('acks')) || {} });
  }
  if (act === 'tvlog') {   /* staff (4 Nov): ask an LG for its helper log (ask=1 sends the request; it arrives within ~20 s), then read it */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const room = String(f.room || '').toLowerCase(); if (!['vale', 'kaeden', 'scarlett', 'bella', 'kai', 'atlas', 'max'].includes(room) || !env.TV_KEY) return gmJ({ error: 'Pick a room.' });
    const base = FB_BASE + env.TV_KEY + '/' + room, now = Date.now();
    if (f.test) { const ok = await fetch(base + '/cmd.json', { method: 'PUT', body: JSON.stringify({ id: 't' + now.toString(36), do: 'alerttest', app: String(f.test).replace(/[^a-z0-9.]/g, ''), raise: f.raise === '1' ? '1' : '', at: now }) }).then((r) => r.ok).catch(() => false); return gmJ({ ok, asked: now }); }   /* LG Netflix experiment (4 Nov) */
    if (f.ask === '1') { const ok = await fetch(base + '/cmd.json', { method: 'PUT', body: JSON.stringify({ id: 'l' + now.toString(36), do: 'log', at: now }) }).then((r) => r.ok).catch(() => false); return gmJ({ ok, asked: now }); }
    /* owner 29 Dec: Vale's IR receiver is broken, so its Magic Remote can't pair the normal way. ONE call to the TV's Magic Remote
       service (com.webos.service.mrcu) only – method letters and / only, payload plain JSON written with ' for " – replies come
       back as the TV's log (read it like ask=1). The LG helper (1.0.295+) checks the same rules again. */
    if (f.rcu) {
      const m = String(f.rcu), p = String(f.p || '{}'), n = Math.min(6, Math.max(1, +f.n || 1));
      if (!/^[A-Za-z/]{1,60}$/.test(m) || !/^[A-Za-z0-9:{}',. _-]{2,200}$/.test(p)) return gmJ({ error: 'Bad Magic Remote call.' });
      const ok = await fetch(base + '/cmd.json', { method: 'PUT', body: JSON.stringify({ id: 'r' + now.toString(36), do: 'rcu', m, p, n, at: now }) }).then((r) => r.ok).catch(() => false);
      return gmJ({ ok, asked: now });
    }
    return gmJ({ ok: true, diag: await fetch(base + '/diag.json').then((r) => r.json()).catch(() => null) });
  }
  if (act === 'widgetkey') {   /* staff (20 Nov): the key the iPhone widgets use (reset=1 makes a new one – old widgets stop) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const hb = book(env); let k = await hb.kvGet('wkey');
    if (!k || f.reset === '1') { k = [...crypto.getRandomValues(new Uint8Array(18))].map((x) => 'abcdefghjkmnpqrstuvwxyz23456789'[x % 31]).join(''); await hb.kvSet('wkey', k); }
    return gmJ({ ok: true, key: k, url: WIDGET_URL });
  }
  if (act === 'msglog') {   /* staff, read-only (20 Nov): an Android TV's own message log – the last 40 events (big/small banner, OK, Home,
     cut-off), written by the TV app (1.0.287+) to /r2/<key>/<room>/msgLog. One room, one outside request. */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const room = String(f.room || '').toLowerCase(); if (!['vale', 'kaeden', 'scarlett', 'bella', 'kai', 'atlas', 'max'].includes(room) || !env.TV_KEY) return gmJ({ error: 'Pick a room.' });
    const get = (n) => fetch(FB_BASE + env.TV_KEY + '/' + room + '/' + n + '.json').then((r) => r.json()).catch(() => null);
    const [log, helper] = await Promise.all([get('msgLog'), get('helper')]);   /* + the TV's check-in (version, what's on screen, why the app last stopped) */
    return gmJ({ ok: true, room, log, helper });
  }
  if (act === 'tvmsgs') {   /* staff, read-only (4 Nov): each room's message on the TV, when it first showed, and the last OK */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (!env.TV_KEY) return gmJ({ error: 'no TV key' });
    const out = {};
    for (const r of ['vale', 'kaeden', 'scarlett', 'bella', 'kai', 'atlas', 'max']) {
      const base = FB_BASE + env.TV_KEY + '/' + r, get = (n) => fetch(base + '/' + n + '.json').then((x) => x.json()).catch(() => null);
      const [m, k, sh, h, sd] = await Promise.all([get('msg'), get('msgAck'), get('msgShown'), get('helper'), get('soundDiag')]);
      out[r] = { msg: m && { id: m.id, kind: m.kind, title: m.title, at: m.at, until: m.until, ack: m.ack }, ack: k, shown: sh, tv: h && { tv: h.tv, v: h.v, t: h.t, front: h.front, frontAt: h.frontAt, pw: h.pw }, sound: sd };
    }
    return gmJ({ ok: true, rooms: out, now: Date.now() });
  }
  if (act === 'pushsubs') {   /* staff, read-only (6 Nov): the phones signed up for alerts and how the last send went */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const seen = (await hb.kvGet('pseen')) || {}, al = (await hb.alogList()).slice(0, 40);
    return gmJ({ ok: true, now: Date.now(), alerts: al.map((x) => ({ id: x.id, t: x.t, title: x.title, seen: seen[x.id] || {} })), phones: (await hb.rows(`SELECT id, kinds, label, t, last, sub FROM push`)).map((r) => { let host = ''; try { host = new URL(JSON.parse(r.sub).endpoint).host; } catch (e) {} return { id: String(r.id).slice(0, 6), label: r.label, kinds: JSON.parse(r.kinds || '[]'), since: r.t, last: r.last ? JSON.parse(r.last) : null, host }; }), decl: await declInfo(env).then((D) => ({ all: D.all, ids: D.ids, swv: D.swv })).catch(() => null), shown: (await hb.kvGet('pshown')) || {}, dropDays: 7, dropped: await hb.pushDropped() });
  }
  if (act === 'pushtest') {   /* staff (6 Nov): a test alert to ONE phone (id = its first letters) and when that phone showed it */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (f.a) { const m = (await hb.kvGet('pseen')) || {}; return gmJ({ ok: true, seen: m[String(f.a)] || {} }); }
    const p = String(f.id || '').replace(/[^A-Za-z0-9_-]/g, ''); if (p.length < 4) return gmJ({ error: 'id?' });
    const r = (await hb.rows(`SELECT id, sub FROM push WHERE substr(id, 1, ?) = ?`, p.length, p))[0]; if (!r) return gmJ({ error: 'No such phone.' });
    const a = 't' + Date.now().toString(36), t = Date.now();
    /* alert=<id>: send that logged alert again, as it was, to this one phone (owner, 6 Nov: one his phone never showed) */
    const old = f.alert ? (await hb.alogList()).find((x) => x.id === String(f.alert)) : null; if (f.alert && !old) return gmJ({ error: 'No such alert.' });
    const res = await pushOne(env, JSON.parse(r.sub), old ? { kind: old.kind, title: old.title, body: old.body, tag: 'again' + old.id, url: '/?alert=' + old.id }
      : { kind: 'booking', title: '🧪 Delivery test', body: 'Sent ' + new Date(t + 8 * 3600e3).toISOString().slice(11, 19) + ' – nothing to do', tag: a, url: '/?alert=' + a });
    return gmJ({ ok: true, a, t, res });
  }
  if (act === 'cronnet') {   /* staff, read-only (14 Nov): outside requests per timer run – last, biggest in 24 h, refused ones */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    return gmJ(Object.assign({ ok: true, now: Date.now() }, (await hb.kvGet('cronNet')) || {}));
  }
  if (act === 'paxof') {   /* staff, read-only (10 Nov): the guest count the noise rule reads for one SimplyBook booking */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const b = await (await admin(env))('getBookingDetails', [String(f.bid || '')]).catch((e) => ({ err: String(e.message || e).slice(0, 120) }));
    return gmJ({ ok: true, pax: await soonPax(env, { k: 'b', id: String(f.bid || '') }).catch(() => ''), start: b && b.start_date_time, unit: b && b.unit_id, fields: (b && b.additional_fields) || null, err: b && b.err, cached: await hb.kvGet('npax:b' + f.bid) });
  }
  if (act === 'guestlook') {   /* staff, read-only (6 Nov: "is ruby really a first-timer?"): one guest across our booking page's
       attempts, HitPay's payment requests (newest pages) and the first-visit list. q = phone (last 8 digits) or email */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const q = String(f.q || '').trim().toLowerCase(), p8 = q.replace(/\D/g, '').slice(-8), em = q.includes('@') ? q : '';
    if (!p8 && !em) return gmJ({ error: 'q = phone or email' });
    const own = (await hb.rows(`SELECT ref, date, unit, status, created, phone, email, data FROM holds ORDER BY created DESC LIMIT 3000`)).map((r) => ({ r, d: JSON.parse(r.data || '{}') }))
      .filter(({ r, d }) => (p8 && String(r.phone || d.phone || '').replace(/\D/g, '').endsWith(p8)) || (em && String(r.email || d.email || '').toLowerCase() === em))
      .map(({ r, d }) => ({ ref: r.ref, made: sgStr(r.created).slice(0, 16), status: r.status, date: r.date, room: GM_ROOM[r.unit] || r.unit, total: d.q && d.q.total, pay: d.pay, name: d.name, email: d.email }));
    const hp = [], st = { seen: 0, email: 0, phone: 0, name: 0, first: '', last: '' }; let pages = 0, hpErr = '';
    try {
      /* HitPay lists oldest first (100 a page): read every page, newest first, at most 45 */
      let last = 1;
      for (let pg = 1, n = 0; pg >= 1 && n < 45; n++) {
        const j = await hitpay(envFor(env, 'live'), 'GET', '/payment-requests?page=' + pg + '&per_page=100'); pages++;
        if (n === 0) { last = +(j.meta && j.meta.last_page) || 1; if (last > 1) { pg = last; continue; } }
        const L = Array.isArray(j) ? j : j.data || [];
        for (const x of L) { const ph = String(x.phone || '').replace(/\D/g, ''), xe = String(x.email || '').toLowerCase(), xn = String(x.name || '').toLowerCase();
          st.seen++; if (xe) st.email++; if (ph) st.phone++; if (xn) st.name++; if (!st.first || x.created_at < st.first) st.first = x.created_at; if (x.created_at > st.last) st.last = x.created_at;
          if (f.ref && String(x.reference_number || '') === String(f.ref)) hp.push({ byRef: true, when: x.created_at, name: x.name, email: x.email, phone: x.phone, purpose: x.purpose });
          if ((p8 && ph.endsWith(p8)) || (em && xe === em) || (f.name && xn && xn === String(f.name).toLowerCase())) hp.push({ when: x.created_at, status: x.status, amount: x.amount, ref: x.reference_number, name: x.name, email: x.email, phone: x.phone, purpose: String(x.purpose || '').slice(0, 60) }); }
        pg = pg === 1 ? 0 : pg - 1;
      }
    } catch (e) { hpErr = String(e.message || e).slice(0, 160); }
    const vis = await hb.rows(`SELECT bid, s FROM visits WHERE (? != '' AND p = ?) OR (? != '' AND e = ?) ORDER BY s`, p8, p8, em, em).catch(() => []);
    return gmJ({ ok: true, own, hitpay: hp, hitpayPages: pages, hitpayErr: hpErr, hitpayStats: st, simplybook: vis.map((v) => ({ bid: v.bid, when: sgStr(v.s).slice(0, 16) })) });
  }
  if (act === 'visitsync') {   /* staff (6 Nov): fill the first-visit / returning guest list from SimplyBook, a few months per call */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await visitSync(env, f.from, f.months)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'holdproblems') {   /* staff: online bookings in the last N days (max 60) that were paid but not booked, used a fallback, or got stuck */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const days = Math.max(1, Math.min(60, +f.days || 30));
    return gmJ({ ok: true, list: (await hb.problems(Date.now() - days * 86400e3)).map((r) => ({ ref: r.ref, date: r.date, room: r.data.q && r.data.q.room, time: r.data.q && r.data.q.time, status: r.status, pay: r.data.pay, total: r.data.q && r.data.q.total, name: r.data.name, phone: r.data.phone, done: r.data.done || null })) });
  }
  if (act === 'testbook') {   /* staff, sandbox holds only: run the after-payment steps without paying (fail=addClient,book,note to
                                 force fallbacks), or clean up (do=cleanup: cancel the test booking / delete its notes) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const ref = String(f.ref || '').replace(/[^A-Z0-9]/g, ''), h = await hb.get(ref);
    if (!h || h.data.pay !== 'test') return gmJ({ error: 'Only sandbox test holds.' });
    if (f.do === 'cleanup') {
      const dn = h.data.done || {}, out = {};
      if (dn.bookingId) out.cancel = await (await admin(env))('cancelBooking', [dn.bookingId]).then(() => 'ok').catch((e) => String(e.message || e).slice(0, 100));
      if (dn.noteIds) { const s2 = await sb2(env); out.notes = []; for (const id of dn.noteIds) out.notes.push(await s2('DELETE', '/admin/calendar-notes/' + id).then(() => 'deleted ' + id).catch((e) => String(e.message || e).slice(0, 80))); }
      return gmJ({ ok: true, ...out });
    }
    if (f.do === 'length') {   /* test: set the test booking's SimplyBook length (hours=3 to cut it short, or the paid hours), then run the check */
      const dn = h.data.done || {}, q = h.data.q; if (!dn.bookingId) return gmJ({ error: 'Not booked.' });
      const a = await admin(env), hrs = Math.max(1, Math.min(8, +f.hours || q.hours)), eB = mins(q.time) + hrs * 60 + BUF;
      const ed = await a('editBook', [dn.bookingId, q.eventId, q.unit, h.data.cid, q.date, q.time + ':00', eB >= 1440 ? addDays(q.date, 1) : q.date, hhmm(eB) + ':00', 0, { [PAX_FIELD]: String(h.data.pax || 2) }]).then(() => 'ok').catch((e) => String(e.message || e).slice(0, 140));
      return gmJ({ ok: true, edit: ed, check: await paidLengthCheck(env, dn.bookingId, 'change') });
    }
    const e2 = Object.assign(Object.create(env), env, { __fail: String(f.fail || '').split(',').filter(Boolean) });
    const r = await finalize(e2, ref, 'testbench');
    return gmJ({ ok: r.ok, err: r.err || null, pending: !!r.pending, done: r.h && r.h.done });
  }
  if (act === 'alerts') {   /* staff: the alert log (owner, 5 Nov) – list, or one alert with what's known about it now (id=) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const L = await hb.alogList(), H = (await hb.kvGet('human')) || [];
    const sortedOf = (x) => { const h = x.ctx && x.ctx.hid ? H.find((y) => y.id === x.ctx.hid) : null; return h ? (h.sorted || 0) : null; };
    if (f.id) {
      const x = L.find((y) => y.id === f.id); if (!x) return gmJ({ error: 'That alert is more than 3 days old, so its page has been cleared. The booking itself is in In session / the calendar.' });
      const c = x.ctx || {}; let hold = null;
      const ref = c.ref || (c.bid ? ((await hb.holdByBid(c.bid).catch(() => null)) || {}).ref : '');
      if (ref) { const h = await hb.get(ref).catch(() => null); if (h) hold = { ref, status: h.status, name: h.data.name, phone: h.data.phone, email: h.data.email, total: h.data.q && h.data.q.total, done: h.data.done || null, made: h.created, pay: h.data.pay, msg: h.data.msg ? { kind: h.data.msg.kind, title: h.data.msg.title } : null }; }
      return gmJ({ ok: true, alert: Object.assign({}, x, { sorted: sortedOf(x) }), hold, now: Date.now() });
    }
    return gmJ({ ok: true, list: L.map((x) => ({ id: x.id, t: x.t, kind: x.kind, title: x.title, body: x.body, late: x.late, type: x.ctx && x.ctx.type, s: x.ctx && x.ctx.s, room: x.ctx && x.ctx.room, preview: !!(x.ctx && x.ctx.preview), sorted: sortedOf(x) })), now: Date.now() });
  }
  if (act === 'alogseed' || act === 'alogclear') {   /* staff (5 Nov): PREVIEW entries in the alert history for one shop night, to see the format (nothing is sent to phones); alogclear removes them */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (act === 'alogclear') { const L = (await hb.alogList()).filter((x) => !(x.ctx && x.ctx.preview)); await hb.kvSet('alog', L); return gmJ({ ok: true, left: L.length }); }
    const day = /^\d{4}-\d\d-\d\d$/.test(f.day || '') ? f.day : sgDay(Date.now() - SHADOW_TILL * 60e3), now = Date.now(), made = [];
    const all = (await sessDay(env, day)).sessions.filter((S) => !S.sys && !S.orphanExt && ROOMS[S.unit]);
    for (const S of all) {
      if (S.k === 'b') { const r = await bookingAlert(env, S.id || String(S.key).slice(1), 'new', null).catch(() => null); if (r && r.msg) { r.msg.ctx.preview = true; await logAlert(env, 'booking', r.msg, r.msg.ctx); made.push('booking ' + S.key); } }
      const m = soonMsg(S, S.s - 60 * 60e3, await soonPax(env, S).catch(() => ''), await soonExtra(env, S, all, S.s - 60 * 60e3).catch(() => [])); m.ctx.preview = true;
      await logAlert(env, 'soon', m, m.ctx); made.push('soon ' + S.key);
    }
    return gmJ({ ok: true, day, made });
  }
  if (act === 'paytimes') {   /* staff, read-only (5 Nov): how long real guests took from pressing Pay to the booking, and how many walked away */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const days = Math.max(1, Math.min(90, +f.days || 60));
    const rows = await hb.rows(`SELECT status, created, data FROM holds WHERE created > ? ORDER BY created DESC LIMIT 3000`, Date.now() - days * 86400e3);
    const paid = [], other = {}, list = [];
    for (const r of rows) { const d = JSON.parse(r.data || '{}'); if (d.pay !== 'live') continue;
      const q = d.q || {}, secs = r.status === 'paid' && d.done && d.done.at && !d.forcedAt ? Math.round((d.done.at - r.created) / 1000) : null;
      if (secs !== null) paid.push(secs); else other[d.forcedAt ? 'forced' : r.status] = (other[d.forcedAt ? 'forced' : r.status] || 0) + 1;
      list.push({ t: r.created, st: d.forcedAt ? 'forced' : r.status, why: r.status === 'released' ? d.relWhy || '' : '', secs, room: q.room || '', date: q.date || '', time: q.time || '', hours: q.hours || 0, total: q.total || 0, eb: !!q.earlyBird }); }
    paid.sort((x, y) => x - y);
    return gmJ({ ok: true, days, holdSec: HOLD_SEC, paidSecs: paid, others: other, list: list.slice(0, 400) });
  }
  if (act === 'forcebook') {   /* OWNER only, after checking HitPay himself: book a paid online hold whose payment page is gone (Malia, 5 Nov) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const ref = String(f.ref || '').replace(/[^A-Z0-9]/g, ''), h = await hb.get(ref); if (!h) return gmJ({ error: 'No such ref.' });
    if (h.status === 'paid' || h.status === 'booking') return gmJ({ error: 'Already ' + h.status + '.' });
    await hb.patch(ref, { forcedBy: String(f.by || 'staff').slice(0, 40), forcedAt: Date.now() });
    const r = await finalize(env, ref, 'staff-confirmed');
    return gmJ({ ok: !!r.ok, err: r.err || null, done: r.h && r.h.done });
  }
  if (act === 'prinfo') {   /* staff, read-only: what HitPay says about an online hold's payment */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const h = await hb.get(String(f.ref || '').replace(/[^A-Z0-9]/g, '')); if (!h) return gmJ({ error: 'No such ref.' });
    return gmJ({ ok: true, status: h.status, hp: await hpPaid(env, h), sweep: await hb.kvGet('paidSweepLast') });
  }
  if (act === 'holdsday') {   /* staff, read-only (5 Nov): every online hold for one date or made in the last N hours, any status */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const since = Date.now() - Math.min(72, +f.hours || 12) * 3600e3, rows = /^\d{4}-\d\d-\d\d$/.test(f.date || '') ? await hb.rows(`SELECT ref, date, unit, s, status, created, data FROM holds WHERE date = ? ORDER BY created DESC LIMIT 30`, f.date) : await hb.rows(`SELECT ref, date, unit, s, status, created, data FROM holds WHERE created > ? ORDER BY created DESC LIMIT 30`, since);
    return gmJ({ ok: true, list: rows.map((r) => { const d = JSON.parse(r.data || '{}'); return { ref: r.ref, date: r.date, unit: r.unit, s: r.s, status: r.status, why: d.relWhy || '', made: sgStr(r.created).slice(0, 16), pay: d.pay, name: d.name, room: d.q && d.q.room, time: d.q && d.q.time, hours: d.q && d.q.hours, total: d.q && d.q.total, done: d.done || null, pr: d.pr || r.pr || null }; }) });
  }
  if (act === 'bookstats') {   /* staff, read-only (owner, 11 Nov: reschedule maths): bookings in a date range with when each was made, compact */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const from = /^\d{4}-\d\d-\d\d$/.test(f.from || '') ? f.from : addDays(sgDay(Date.now()), -60), to = /^\d{4}-\d\d-\d\d$/.test(f.to || '') ? f.to : addDays(from, 30);
    const a = await admin(env), L = Object.values((await a('getBookings', [{ booking_type: f.type === 'cancelled' ? 'cancelled' : 'non_cancelled', date_from: from, date_to: to }])) || {});
    return gmJ({ ok: true, from, to, n: L.length, keys: L[0] ? Object.keys(L[0]) : [], rows: L.map((x) => [x.id, +x.unit_id, String(x.start_date || x.start_date_time || ''), String(x.end_date || x.end_date_time || ''), String(x.record_date || x.created || ''), SYS_CLIENTS.includes(String(x.client_id)) ? 1 : 0, +x.event_id]) });
  }
  if (act === 'sbdiag') {   /* staff: why SimplyBook refused a contact (3 Nov, Denzel) – recent online bookings, and (try=1) a real retry */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const recent = (await hb.rows(`SELECT ref, date, status, created, data FROM holds WHERE status IN ('paid','booking') ORDER BY created DESC LIMIT 20`)).map((r) => {
      const d = JSON.parse(r.data || '{}'), dn = d.done || {};
      return { ref: r.ref, made: sgStr(r.created).slice(0, 16), date: r.date, pay: d.pay, emailDomain: String(d.email || '').split('@')[1], phone: String(d.phone || '').replace(/\d(?=\d{3})/g, '•'), cid: d.cid || null,
        contactWithoutEmail: 'email' in dn, emailStep: dn.email, booked: !!dn.bookingId, problem: dn.problem || null, fallback: dn.fallback || null };
    });
    const out = { recent };
    if (f.try === '1' && f.ref) {
      const h = await hb.get(String(f.ref).replace(/[^A-Z0-9]/g, '')); if (!h) return gmJ({ error: 'No such ref.' });
      const d = h.data, a = await admin(env), t = async (label, c) => { try { const id = await a('addClient', [c]); return { label, ok: true, id }; } catch (e) { return { label, ok: false, err: String(e.message || e).slice(0, 200) }; } };
      out.tries = [await t('name + phone (no email)', { name: d.name, phone: d.phone })];
      if (!out.tries[0].ok) out.tries.push(await t('name + email + phone (as typed)', { name: d.name, email: d.email, phone: d.phone }));
      if (!out.tries.some((x) => x.ok) && mailFix(d.email)) out.tries.push(await t('name + fixed email + phone', { name: d.name, email: mailFix(d.email), phone: d.phone }));
      if (!out.tries.some((x) => x.ok)) out.tries.push(await t('name + phone without +65', { name: d.name, phone: String(d.phone).replace(/^\+65/, '') }));
    }
    return gmJ({ ok: true, ...out });
  }
  if (act === 'holdinfo') {   /* staff: what happened to an online booking (ref from the guest's confirmation) – read only */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    const h = await hb.get(String(f.ref || '').replace(/[^A-Z0-9]/g, '')); if (!h) return gmJ({ error: 'No such ref.' });
    const d = h.data || {}, out = { status: h.status, date: h.date, unit: h.unit, s: h.s, e: h.e, exp: h.exp, q: d.q, pay: d.pay, pr: h.pr, done: d.done || null, name: d.name, agreed: d.agreed, holdNotes: d.holdNotes || null, holdNotesDone: d.holdNotesDone || null };
    const bid = d.done && d.done.bookingId;
    if (bid) out.sb = await (await admin(env))('getBookingDetails', [bid]).then((b) => ({ id: b.id, code: b.code, start: b.start_date_time || b.start_date, end: b.end_date_time || b.end_date, unit: b.unit_id, event: b.event_id, confirm: b.is_confirm, status: b.status, record: b.record_date, client: b.client_name })).catch((e) => ({ err: String(e.message || e).slice(0, 120) }));
    if (f.clients === '1') {   /* which SimplyBook contacts match this guest's phone / email (why a contact couldn't be made) */
      const a = await admin(env), p8 = String(d.phone || '').replace(/\D/g, '').slice(-8), em = String(d.email || '');
      const pick = (r) => Object.values(r || {}).slice(0, 5).map((c) => ({ id: c.id, name: c.name, phone: c.phone, email: c.email }));
      out.byPhone = await a('getClientList', [p8, 5]).then(pick).catch((e) => String(e.message || e).slice(0, 120));
      out.byEmail = await a('getClientList', [em.split('@')[0], 5]).then(pick).catch((e) => String(e.message || e).slice(0, 120));
      out.typed = { phone: d.phone, email: em };
    }
    return gmJ({ ok: true, hold: out });
  }
  if (act === 'tvupdate') {   /* staff: Round2 messages › On the TVs now › Update now */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await tvUpdate(env, f)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'keyexp') {   /* staff: Keys › expiry dates */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await keyApi(env, f)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'extclear') {   /* staff: In session › Clear finished */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    return gmJ({ ok: true, cleared: await hb.extClear(String(f.ids || '').split(',').filter(Boolean).slice(0, 50)) });
  }
  if (act === 'pairs' || act === 'slotday' || act === 'pair') {   /* staff: Guest messages › tied / waiting, and Pair */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(act === 'pairs' ? { ok: true, links: (await hb.lList()).map((r) => ({ code: r.code, bid: r.bid, nid: r.nid, pin: r.pin, warn: r.warn })) } : act === 'slotday' ? await gmDay(env, f.day) : await linkPairTo(env, hb, f)); }
    catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'slot') {   /* staff: Make a guest link › who's in that slot */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    try { return gmJ(await gmSlot(env, f.room, +f.start)); } catch (e) { return gmJ({ error: String(e.message || e).slice(0, 200) }); }
  }
  if (act === 'follow') {   /* staff: run the "messages follow their booking" check now (dry=1: only show what it would do) */
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    if (!f.dry) await gmList(env, hb).catch(() => null);
    return gmJ(Object.assign({ ok: true }, await hb.follow(!!f.dry)));
  }
  if (!guest && !GM_STAFF_ACTIONS.includes(act)) return gmJ({ error: 'Unknown action.' });
  if (!(await hb.gmRate(who + (guest ? ':g' : ':s'), guest ? 30 : 200))) return gmJ({ error: 'Too many tries. Wait a few minutes and try again.' });
  const code = String(f.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  /* staff: check the staff code here, so wrong guesses never reach Make; then pass straight through */
  if (!guest) {
    if (!env.GM_STAFF || f.staff !== env.GM_STAFF) return gmJ({ error: 'Wrong staff code.' });
    /* list: the staff page and the control centre ask for it every minute or so. Answer from memory (15 min), and
       ask Make again only after something changed through here. Saves thousands of Make operations a month. */
    if (act === 'list') {
      const L = (await hb.getMode()).msgLocal ? null : await hb.gmGet('__LIST__');   /* messages kept here: always fresh, nothing to save */
      if (L && L.exp > Date.now() && L.link && L.link.raw) return new Response(L.link.raw, { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
      return new Response(await gmList(env, hb), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
    }
    const t = await gmFwd(env, f);
    if (act === 'create') {   /* paired now, before the list sync could learn it as an unpaired link */
      let j = null; try { j = JSON.parse(t); } catch (e) {}
      if (j && j.code && !j.error) { const pd = await linkPair(env, hb, j.code, f.room, +f.start, f.pair).catch(() => null); if (pd) { j.paired = pd; await hb.gmDrop('__LIST__'); await gmList(env, hb).catch(() => null); return gmJ(j); } }
    }
    await hb.gmDrop('__LIST__');
    if (act !== 'push') await gmList(env, hb).catch(() => null);         // something moved: the timer's queue follows
    if (code) await hb.gmDrop(code);                                   // staff moved/cancelled it: guests see the change
    return new Response(t, { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
  }
  if (!/^[A-Z0-9]{6,12}$/.test(code)) return gmJ({ error: 'That link isn’t right. Check the code with Round2.' });
  /* the link, from the 1-minute cache or Make */
  const fresh = async () => {
    const t = await gmFwd(env, { action: 'get', code });
    let j; try { j = JSON.parse(t); } catch (e) { throw new Error('Round2’s server didn’t answer properly. Try again in a minute.'); }
    if (j.error) await hb.gmPut(code, null, j.error, 300e3); else if (j.link) await hb.gmPut(code, j.link, null, 60e3);
    return j;
  };
  let c = await hb.gmGet(code);
  if (act === 'get') {
    if (c && c.exp > Date.now()) return gmJ(c.err ? { error: c.err } : { link: c.link });
    return gmJ(await fresh());
  }
  /* submit: check it the way Make does, drop unchanged saves, cap the number of changes */
  if (!c || c.exp <= Date.now() || c.err) { const j = await fresh(); if (j.error) return gmJ({ error: j.error }); c = await hb.gmGet(code); }
  const L = c.link || {}, at = L.retimed && +L.at ? +L.at : +f.at, start = +L.start;   /* staff set the pop-up time (Change pop-up time): a guest edit keeps it */
  const t = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const m = { kind: String(f.kind || ''), to: t(f.to, 40), from: t(f.from, 40), title: t(f.title, 120), text: String(f.text || '').trim() };
  if (L.status === 'cancelled') return gmJ({ error: 'This link was cancelled. Message Round2 if that’s wrong.' });
  if (!GM_KINDS.includes(m.kind)) return gmJ({ error: 'Pick an occasion.' });
  if (!m.title) return gmJ({ error: 'Add a headline.' });
  if (m.text.length > 600) return gmJ({ error: 'Keep the message under 600 characters.' });
  if (!L.retimed && !(at >= start && at <= start + 3600e3 && (at - start) % 900e3 === 0)) return gmJ({ error: 'Pick when it pops up: at the start or up to an hour after.' });
  if (L.status === 'approved' && L.at && Date.now() >= L.at) return gmJ({ error: 'It’s already on the TV. To change it now, message Round2.' });
  const same = L.status === 'approved' && L.kind === m.kind && (L.to || '') === m.to && (L.from || '') === m.from && (L.title || '') === m.title && (L.text || '') === m.text && +L.at === at;
  if (same) return gmJ({ ok: true, unchanged: true });
  if ((c.edits || 0) >= GM_GUEST_EDITS) return gmJ({ error: 'This message has been changed a lot already. Message Round2 if it still needs a change.' });
  const out = await gmFwd(env, { action: 'submit', code, kind: m.kind, to: m.to, from: m.from, title: m.title, text: m.text, at });
  let j; try { j = JSON.parse(out); } catch (e) { return gmJ({ error: 'Round2’s server didn’t answer properly. Try again in a minute.' }); }
  if (!j.error) { await hb.gmEdit(code); await hb.gmPut(code, { ...L, ...m, at, status: 'approved' }, null, 60e3); await hb.gmDrop('__LIST__'); await hb.qSet(code, L.room, at, +L.end || at + 3 * 3600e3); }
  return gmJ(j);
}

/* ---------- food menu (room QR menu, round2sg-home menu/) ----------
   Payments: guests pay LIVE once the live key is in Cloudflare; the control centre's test tools (TEST_CODE) always use the
   HitPay sandbox – see envFor below. Same rule for the booking page and the menu.
   POST /menu/checkout (form field "order"): re-prices from the published menu.json exactly like Make's old ROOM MENU
     CHECKOUT, keeps the order here, makes the HitPay payment (webhook → /menu/hitpay, back to the menu page).
   POST /menu/hitpay (HitPay) and POST /menu/return (the menu page when the guest comes back): ask HitPay itself whether it's
     paid (never trust the caller), then – once – send the TV alert and the kitchen Telegram slip from here, and hand the order
     to Make's [BACKEND] ROOM MENU PAID ORDER for the accounting sheet and the Drive slip that the kitchen phone prints
     (fields order, details, k = secret MENU_MAKE_K, tv/tg = "sent" when done here so Make skips them).
   Test payments (sandbox) go out with base 0, which Make already prints as "*** TEST PAYMENT - DO NOT MAKE ***" and
   files as TEST in the sheet. */
/* Guest-facing addresses on round2.sg (repos round2-book / round2-menu, GitHub Pages; DNS in Wix). Guests never see workers.dev:
   HitPay sends them back to these, and the engine's own pages run inside book.round2.sg. Webhooks stay on workers.dev. */
const PUBLIC_BOOK = 'https://book.round2.sg';
const PUBLIC_MENU = 'https://menu.round2.sg/';
const MAPS_URL = 'https://maps.app.goo.gl/FzoA4QdF45th5iMu7';   // Round2 on Google Maps (same link as the homepage's Find us)
const MENU_JSON = 'https://donttelldadyet-prog.github.io/round2sg-home/menu/menu.json';
const MENU_PAID_HOOK = 'https://hook.eu1.make.com/55nh6wniq1wftco8af9486noj4xugasl';
const MENU_RETURN = PUBLIC_MENU;
const MENU_ROOMS = ['Kai', 'Bella', 'Atlas', 'Max', 'Scarlett', 'Vale', 'Kaeden'];
const isSandbox = (env) => /sandbox/i.test(env.HITPAY_API || '');
/* TWO HitPay accounts in Cloudflare (no switch): real guests always pay on LIVE (HITPAY_LIVE_KEY / HITPAY_LIVE_SALT,
   api.hit-pay.com) once those are pasted in; test runs always use the SANDBOX (HITPAY_KEY / HITPAY_SALT / HITPAY_API).
   A test run = the booking page or menu sends the secret TEST_CODE (the control centre's test tools do this).
   Until the live key is in Cloudflare, everything uses the sandbox (pre-launch). Each hold / order remembers which one
   it used (data.pay = 'test' | 'live'), so its payment is always checked and cancelled with the right keys. */
const HITPAY_LIVE_API = 'https://api.hit-pay.com/v1';
const liveReady = (env) => !!env.HITPAY_LIVE_KEY && !!env.HITPAY_LIVE_SALT && !/paste/.test(env.HITPAY_LIVE_KEY + env.HITPAY_LIVE_SALT);
function rawEnv(env) { return env.RAW || env; }
function envFor(env, pay) {
  const e0 = rawEnv(env);
  if (pay === 'test' || !liveReady(e0)) return e0;
  const e = Object.assign(Object.create(e0), e0, { HITPAY_KEY: e0.HITPAY_LIVE_KEY, HITPAY_SALT: e0.HITPAY_LIVE_SALT, HITPAY_API: HITPAY_LIVE_API });
  e.RAW = e0; return e;
}
const payOf = (env) => (isSandbox(env) ? 'test' : 'live');
const isTestRun = (env, code) => !!rawEnv(env).TEST_CODE && !!code && String(code) === rawEnv(env).TEST_CODE;
/* a HitPay link whose account isn't known (an older unpaid hold): try both */
const cancelAny = async (env, pr) => { if (!pr) return; await cancelLink(envFor(env, 'live'), pr); if (liveReady(rawEnv(env))) await cancelLink(envFor(env, 'test'), pr); };
async function menuCheckout(env0, req, origin) {
  const no = (msg, s = 409) => J({ error: msg }, s);
  const form = new URLSearchParams(await req.text()), env = envFor(env0, isTestRun(env0, form.get('test')) ? 'test' : 'live'), pay = payOf(env);
  if (!env.HITPAY_KEY || !env.HITPAY_API || !env.MENU_MAKE_K) return no('Payment isn’t set up yet. Please WhatsApp us to order.', 503);
  const hb = book(env), who = req.headers.get('cf-connecting-ip') || 'x';
  if (!(await hb.gmRate(who + ':menu', 20))) return no('Too many tries. Wait a few minutes, or WhatsApp us.', 429);
  let o; try { o = JSON.parse(form.get('order') || ''); } catch (e) { return no('Something in your order couldn’t be read. Refresh the page and try again.', 400); }
  let menu; try { const r = await fetch(MENU_JSON + '?v=' + Date.now(), { cf: { cacheTtl: 30 } }); menu = await r.json(); } catch (e) { return no('The menu couldn’t be checked just now. Try again in a minute.', 503); }
  const P = menu.prices || {}, pc = P.pc || {}, pm = P.pm || {}, pn = P.pn || {}, g = +((menu.settings || {}).gst) || 0;
  const items = Array.isArray(o.items) ? o.items : [];
  const L = items.map((x) => { const k = String(x.k || ''), q = Math.round(+x.q || 0), c = k in pc ? +pc[k] : -1, m = k in pm ? +pm[k] : 0;
    return { k, q, c, t: c * q, mt: m * q, l: q + ' x ' + (pn[k] || 'UNKNOWN ITEM') }; });
  const sub = L.reduce((a, x) => a + x.t, 0), base = L.reduce((a, x) => a + x.mt, 0), gst = Math.round(base * g), total = sub + gst;
  const room = String(o.room || '');
  if (!MENU_ROOMS.includes(room)) return no('Please choose your room first.');
  if (!L.length || L.length > 30 || L.some((x) => x.q < 1 || x.q > 20)) return no('Your order couldn’t be checked. Refresh the page and try again.');
  if (L.some((x) => x.c < 0)) return no('Something in your order is sold out or no longer on the menu. Refresh the page and check your order.');
  /* test-only items (the 50-cent payment test) can only be ordered from the control centre's test mode */
  const testIds = new Set(); (menu.sections || []).forEach((sec) => (sec.items || []).forEach((it) => { if (it.test) testIds.add(it.id); }));
  if (pay !== 'test' && L.some((x) => testIds.has(String(x.k).split('--')[0]))) return no('Something in your order is sold out or no longer on the menu. Refresh the page and check your order.');
  if (total <= 0 || total !== Math.round(+o.shown_total * 100)) return no('The menu prices changed. Refresh the page and check your order.');
  const sg = new Date(Date.now() + 8 * 3600e3).toISOString(), ymd = sg.slice(2, 10).replace(/-/g, ''), hms = sg.slice(11, 19).replace(/:/g, '');
  const ref = 'R2-' + ymd + '-' + hms + '-' + room.toUpperCase(), orderNo = hms;
  const lines = L.map((x) => x.l), summary = lines.join(', ');
  let pr;
  try {
    pr = await hitpay(env, 'POST', '/payment-requests', { amount: (total / 100).toFixed(2), currency: 'SGD', reference_number: ref, send_email: 'false', allow_repeated_payments: 'false',
      purpose: (pay === 'test' ? 'TEST · ' : '') + 'Round2 food order #' + orderNo + ' (' + room + '): ' + (summary.length > 190 ? summary.slice(0, 187) + '...' : summary),
      webhook: origin + '/menu/hitpay', redirect_url: MENU_RETURN + '?room=' + room.toLowerCase() });
  } catch (e) { return no('The payment page couldn’t be opened. Try again, or WhatsApp us.', 502); }
  await hb.menuPut(ref, { pay, gst, sub, base: pay === 'test' ? 0 : base, mb: base, note: String(o.note || '').slice(0, 500), room, lines: lines.join('\n'), total, status: 'pending', orderNo, createdAt: new Date().toISOString(), requestId: pr.id });
  const prev = String(o.prev || '');
  if (prev && prev !== pr.id) await cancelLink(env, prev);
  return J({ url: pr.url, order: ref, no: orderNo, request_id: pr.id, test: pay === 'test' || undefined });
}
const KITCHEN_CHAT = '-5417846512';
function kitchenSlip(rec) {
  return '================================\n          ROUND2 FOOD\n================================\n' + (rec.base === 0 ? '*** TEST PAYMENT - DO NOT MAKE ***' : '') +
    '\nROOM: ' + String(rec.room).toUpperCase() + '\nORDER: #' + rec.orderNo + '\n\n--------------------------------\n' + rec.lines +
    '\n--------------------------------\n\nREMARKS: ' + (rec.note || '-') + '\nSTATUS: PAID\n\nPrepared in collaboration with\nMadd Pizza <3\n================================';
}
/* the TV in the room: same record Make used to write (secret TV_KEY = the TV messages key) */
async function menuTv(env, rec, ref) {
  if (!env.TV_KEY) return '';
  const r = await fetch('https://round2-tv-default-rtdb.asia-southeast1.firebasedatabase.app/r2/' + env.TV_KEY + '/' + String(rec.room).toLowerCase() + '/last.json', { method: 'PUT',
    body: JSON.stringify({ type: 'received', no: rec.orderNo, items: String(rec.lines).split('\n').join(' · '), ref, t: { '.sv': 'timestamp' } }) }).catch(() => null);
  return r && r.ok ? 'sent' : '';
}
/* the kitchen's Telegram group (secret TG_BOT_TOKEN = the bot Make uses; without it Make still sends the slip) */
async function menuTelegram(env, rec, ref) {
  if (!env.TG_BOT_TOKEN) return '';
  const r = await fetch('https://api.telegram.org/bot' + env.TG_BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: KITCHEN_CHAT, text: kitchenSlip(rec), reply_markup: { inline_keyboard: [[{ text: '✅ Food is at the pickup point', callback_data: 'pickup:' + ref }]] } }) }).catch(() => null);
  return r && r.ok ? 'sent' : '';
}
/* paid? ask HitPay, then hand it to Make exactly once */
async function menuPaid(env0, ref) {
  const hb = book(env0), rec = await hb.menuGet(ref);
  if (!rec) return { ok: false, err: 'unknown order' };
  const env = envFor(env0, rec.pay || (rec.base === 0 ? 'test' : 'live'));
  if (rec.status !== 'pending') return { ok: true, already: rec.status };
  const d = await hitpay(env, 'GET', '/payment-requests/' + rec.requestId).catch(() => null);
  if (!d || d.status !== 'completed' || Math.round(+d.amount * 100) !== rec.total) return { ok: false, err: 'not paid yet' };
  if (!(await hb.menuClaim(ref))) return { ok: true, already: 'paid' };
  const pay = (d.payments || [])[0] || {};
  const details = { status: d.status, amount: d.amount, id: d.id, reference_number: d.reference_number || ref,
    payments: [{ id: pay.id || '', amount: pay.amount || d.amount, fees: pay.fees || 0, payment_type: pay.payment_type || '', status: pay.status || 'succeeded', updated_at: pay.updated_at || new Date().toISOString() }] };
  /* straight away, from here: the room's TV ("order locked in") and the kitchen's Telegram slip with the pickup button
     (button presses still go to Make's [CONTROL] MADD PAYOUT TELEGRAM). Make is told what's done so it doesn't repeat it. */
  const tv = await menuTv(env, rec, ref), tg = await menuTelegram(env, rec, ref);
  const r = await fetch(MENU_PAID_HOOK, { method: 'POST', body: new URLSearchParams({ reference_number: ref, k: env.MENU_MAKE_K, order: JSON.stringify(rec), details: JSON.stringify(details), tv, tg }) }).catch(() => null);
  if (!r || !r.ok) { await hb.menuSet(ref, 'pending'); return { ok: false, err: 'Make didn’t answer – will retry on the next HitPay call' }; }
  return { ok: true, sent: true };
}

/* ---------- the guest's confirmation page (after paying; the same link shows it again later) ---------- */
const ROOM_LOOK = { 5: ['#E8436A', '#0b0914', 'Netflix room'], 7: ['#4DB848', '#0b0914', 'Netflix room'], 8: ['#F2C21B', '#0b0914', 'Netflix room'],
  9: ['#24B49A', '#0b0914', 'Deluxe room'], 10: ['#7A5BE0', '#ffffff', 'Deluxe room'], 12: ['#E9E7EF', '#0b0914', 'Deluxe room'], 11: ['#E0402F', '#ffffff', 'VIP room'] };
function bookedPage(env, ref, d, origin) {
  const q = d.q, done = d.done || {}, look = ROOM_LOOK[q.unit] || ['#f4f1fb', '#0b0914', ''], room = q.unit === 11 ? 'Maximillion' : q.room;
  const dt = new Date(q.date + 'T12:00:00Z'), dayTxt = dt.toLocaleDateString('en-SG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const clock = (t) => { const [h, m] = t.split(':').map(Number); return ((h + 11) % 12 + 1) + (m ? ':' + String(m).padStart(2, '0') : '') + (h % 24 < 12 ? 'am' : 'pm'); };
  const msg = d.msg, tv = done.tv && done.tv.code ? done.tv : null, test = !!done.dryRun || d.pay === 'test';
  /* add-to-calendar file (session time only – the 15 min cleaning isn't the guest's) */
  const z = (t) => q.date.replace(/-/g, '') + 'T' + t.replace(':', '') + '00', endDay = q.endDate.replace(/-/g, '');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Round2//Booking//EN', 'BEGIN:VEVENT', 'UID:' + ref + '@round2.sg', 'DTSTAMP:' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z',
    'DTSTART;TZID=Asia/Singapore:' + z(q.time), 'DTEND;TZID=Asia/Singapore:' + endDay + 'T' + q.end.replace(':', '') + '00', 'SUMMARY:Round2 · ' + room, 'LOCATION:Round2\\, 20 Haji Lane #02-00\\, Singapore 189213', 'DESCRIPTION:Booking ref ' + ref + '. Your booking and TV message: ' + (d.notePage ? PUBLIC_BOOK + '/c/' + ref : PUBLIC_BOOK + '/done?ref=' + ref) + ' · Questions? WhatsApp +65 9162 5767.', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const msgBox = tv
    ? `<div class="card msg"><div class="k">TV MESSAGE</div><p>${msg ? `<b>${esc(msg.title)}</b> pops up on the TV ${msg.after ? msg.after + ' minutes after you start' : 'when you start'}.` : 'Your message link is ready.'}</p><a class="btn ghost" href="https://cue.round2.sg/${esc(tv.code)}">${msg ? 'Change the message' : 'Write the message'}</a><p class="fine">You can change it until it pops up: cue.round2.sg/${esc(tv.code)}</p></div>`
    : `<div class="card msg"><div class="k">CELEBRATING?</div><p>We’ll put your birthday, anniversary or any message on the big screen in your Round2 room. It pops up during your session.</p><a class="btn ghost" href="${d.notePage ? origin + '/c/' + esc(ref) + '/tv' : origin + '/done/message?ref=' + esc(ref)}">Add a message for the TV</a></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>You're booked · Round2</title>
<link href="https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&family=Press+Start+2P&display=swap" rel="stylesheet">
<style>:root{--rc:${look[0]};--ri:${look[1]}}*{box-sizing:border-box}body{margin:0;background:#06050a;color:#f4f1fb;font:16px/1.5 'Chakra Petch',system-ui,sans-serif}
main{max-width:520px;margin:0 auto;padding:28px 16px 40px}.px{font-family:'Press Start 2P',monospace;letter-spacing:.08em}
.kick{font-size:9px;color:#a79fbd}h1{font-family:'Press Start 2P',monospace;font-size:18px;line-height:1.5;margin:10px 0 18px}
.ticket{border:1px solid rgba(244,241,251,.14);border-top:4px solid var(--rc);background:#0b0914;padding:18px 18px 14px}
.room{font-size:26px;font-weight:700;color:var(--rc);margin:0}.type{font-size:12px;color:#a79fbd;text-transform:uppercase;letter-spacing:.1em}
dl{display:grid;grid-template-columns:72px 1fr;gap:10px 16px;align-items:baseline;margin:16px 0 4px}dt{color:#a79fbd;font-size:13px;line-height:1.4}dd{margin:0;font-weight:600;line-height:1.4}
.big{font-size:20px}.ref{font-family:'Press Start 2P',monospace;font-size:10px;letter-spacing:.08em;line-height:1.4}
.card{margin-top:14px;border:1px solid rgba(244,241,251,.14);background:#0b0914;padding:16px 18px}.k{font:9px 'Press Start 2P',monospace;letter-spacing:.1em;color:var(--rc);margin-bottom:8px}
.card p{margin:0 0 12px}.fine{font-size:12px;color:#a79fbd;margin:10px 0 0!important}ul{margin:0;padding-left:18px}li{margin:4px 0}
.btn{display:block;text-align:center;padding:13px 14px;font:10px 'Press Start 2P',monospace;letter-spacing:.08em;text-decoration:none;background:var(--rc);color:var(--ri);border:0;margin-top:10px}
.btn.ghost{background:transparent;color:#f4f1fb;border:1px solid var(--rc)}.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.loc{display:grid;grid-template-columns:44px 1fr auto;gap:14px;align-items:center;text-decoration:none;color:inherit}.loc .pin{width:44px;height:44px;display:grid;place-items:center;color:var(--rc);border:1px solid var(--rc);background:rgba(244,241,251,.04)}.loc .ad{font-weight:600;font-size:17px;line-height:1.3}.loc .sg{color:#a79fbd;font-size:14px}.loc .go{font:9px 'Press Start 2P',monospace;color:var(--rc);white-space:nowrap}.mrt{display:inline-flex;align-items:center;gap:8px;margin-top:12px;padding:5px 10px;border:1px solid rgba(244,241,251,.2);font-size:13px;color:#d6d0e3}.mrt b{background:#009645;color:#fff;font-size:10px;padding:1px 5px;font-weight:700;letter-spacing:.02em}.test{background:#F2C21B;color:#0b0914;padding:8px 12px;font-weight:700;margin-bottom:14px}</style></head><body><main>
${test ? '<div class="test">TEST BOOKING · nothing was really charged</div>' : ''}
<div class="px kick">SAVE FILE CREATED</div><h1>YOU’RE BOOKED!</h1>
<div class="ticket"><p class="room">${esc(room)}</p><div class="type">${esc(look[2])}${q.earlyBird ? ' · Early bird' : ''}</div>
<dl><dt>Date</dt><dd>${esc(dayTxt)}</dd><dt>Time</dt><dd class="big">${esc(clock(q.time))} – ${esc(clock(q.end))}</dd><dt>Length</dt><dd>${q.hours} hours</dd>
<dt>Name</dt><dd>${esc(d.name)}</dd><dt>Guests</dt><dd>${esc(d.pax)}</dd>${q.total != null ? `<dt>Paid</dt><dd>$${q.total.toFixed(2)}</dd>` : ''}<dt>Ref</dt><dd class="ref">${esc(ref)}</dd></dl></div>
${msgBox}
<div class="card"><div class="k">WHEN YOU ARRIVE</div><ul><li>Come in and take a seat in our lobby. We’ll know you’ve arrived and come to show you to ${esc(room)}.</li><li>Your booking is under <b>${esc(d.name)}</b>.</li><li>Please be on time: your session ends at ${esc(clock(q.end))}.</li><li>${d.notePage ? 'Need to change something? WhatsApp us – we’re happy to help.' : done.note || !done.bookingId || (done.fallback || []).some((x) => /shared/.test(x)) || (done.email && done.email !== 'ok') ? `We’ll WhatsApp you on ${esc(d.phone)} to confirm the details.` : `A confirmation email is on its way to ${esc(d.email)}.`}</li></ul></div>
<div class="card"><div class="k">ADDRESS</div><a class="loc" href="${MAPS_URL}" target="_blank" rel="noopener"><span class="pin"><svg width="20" height="24" viewBox="0 0 10 12" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="M3 0h4v1h1v1h1v4H8v2H7v2H6v2H4v-2H3V8H2V6H1V2h1V1h1zm1 3v2h2V3z"/></svg></span><span><span class="ad">20 Haji Lane, #02-00</span><br><span class="sg">Singapore 189213</span></span><span class="go">MAP ›</span></a><span class="mrt"><b>EW12</b>Bugis MRT · Exit B · 6 min walk</span></div>
<div class="row"><a class="btn ghost" download="Round2-${esc(ref)}.ics" href="data:text/calendar;charset=utf-8,${encodeURIComponent(ics)}">Add to calendar</a><a class="btn ghost" href="https://wa.me/6591625767?text=${encodeURIComponent('Hi Round2, about my booking ' + ref + (d.name ? ' under ' + d.name : '') + ' (' + room + ', ' + dt.toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) + ', ' + clock(q.time) + ')')}">WhatsApp us</a></div>
${done.bookingId && !test ? `<a class="btn ghost" target="_top" href="${PUBLIC_BOOK}/receipt?ref=${esc(ref)}">Payment receipt</a>` : ''}
${d.ret ? `<a class="btn" href="${esc(d.ret)}">Back to Round2</a>` : '<a class="btn" href="https://www.round2.sg">Back to Round2</a>'}
<p class="fine">${d.notePage ? 'Closed this page? The link we sent you on WhatsApp brings you back here, and so does your calendar entry.' : 'Closed this page? The link in your confirmation email brings you back here, and so does your calendar entry.'}</p>
<script>try{sessionStorage.clear()}catch(e){}</script><script>/* inside book.round2.sg: keep its address bar in step; links that leave these pages open outside the frame */(function(){if(window.top===window)return;try{parent.postMessage({r2:'page',path:location.pathname+location.search,title:document.title},'${PUBLIC_BOOK}')}catch(e){}document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href]');if(!a||a.hasAttribute('download'))return;var u=new URL(a.href,location.href);if(u.origin===location.origin&&!/^\\/(done\\/message|c\\/[A-Z0-9]+\\/tv)/.test(u.pathname))return;a.target=/(^|\\.)round2\\.sg$/.test(u.hostname)||u.origin===location.origin?'_top':'_blank';a.rel='noopener'},true)})()</script></main></body></html>`;
}

/* ---------- payment receipt (/receipt?ref=…) ---------- */
const PAY_NAME = { paynow_online: 'PayNow', card: 'Card', grabpay_direct: 'GrabPay', grabpay: 'GrabPay', shopee_pay: 'ShopeePay', atome: 'Atome', apple_pay: 'Apple Pay', google_pay: 'Google Pay', wechat: 'WeChat Pay', alipay: 'Alipay' };
async function receiptPage(env, ref, h) {
  const d = h.data, q = d.q, room = q.unit === 11 ? 'Maximillion' : q.room, look = ROOM_LOOK[q.unit] || ['#f4f1fb', '#0b0914', ''];
  const pr = await hitpay(envFor(env, d.pay), 'GET', '/payment-requests/' + h.pr).catch(() => ({})), p = (pr.payments || [])[0] || {};
  const paidAt = Date.parse(String(p.created_at || p.updated_at || pr.updated_at || '').replace(' ', 'T')) || (d.done && d.done.t) || h.created || Date.now();
  const fmt = (ms) => new Date(ms + 8 * 3600e3).toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(/,/g, '') + ', ' + clock12(ms);
  const day = new Date(q.date + 'T12:00:00Z').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(/,/g, '');
  const clock = (t) => { const [hh, m] = t.split(':').map(Number); return ((hh + 11) % 12 + 1) + (m ? ':' + String(m).padStart(2, '0') : '') + (hh % 24 < 12 ? 'am' : 'pm'); };
  const method = PAY_NAME[String(p.payment_type || '').toLowerCase()] || (p.payment_type ? String(p.payment_type).replace(/_/g, ' ') : 'HitPay');
  const line = (k, v, cls) => `<tr${cls ? ` class="${cls}"` : ''}><td>${k}</td><td>${v}</td></tr>`;
  const paid = pr.status === 'completed' || h.status === 'paid', amt = (+(pr.amount || q.total)).toFixed(2);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt ${esc(ref)} · Round2</title>
<link href="https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&family=Press+Start+2P&display=swap" rel="stylesheet">
<style>:root{--rc:${look[0]}}*{box-sizing:border-box}body{margin:0;background:#06050a;color:#f4f1fb;font:16px/1.5 'Chakra Petch',system-ui,sans-serif}
main{max-width:520px;margin:0 auto;padding:28px 16px 40px}.px{font-family:'Press Start 2P',monospace;letter-spacing:.08em}.kick{font-size:9px;color:#a79fbd}
h1{font-family:'Press Start 2P',monospace;font-size:18px;margin:10px 0 18px}.rc{border:1px solid rgba(244,241,251,.14);border-top:4px solid var(--rc);background:#0b0914;padding:18px}
.biz{font-weight:700;font-size:18px}.ad{color:#a79fbd;font-size:13px;margin-bottom:14px}table{width:100%;border-collapse:collapse}td{padding:7px 0;border-bottom:1px dashed rgba(244,241,251,.14);vertical-align:top}td:last-child{text-align:right;font-weight:600}
tr.tot td{border-bottom:0;font-size:20px;font-weight:700;padding-top:12px}tr.tot td:last-child{color:var(--rc)}.st{display:inline-block;font:9px 'Press Start 2P',monospace;padding:6px 8px;background:var(--rc);color:#0b0914;margin-top:14px}
.btn{display:block;text-align:center;padding:13px 14px;font:10px 'Press Start 2P',monospace;letter-spacing:.08em;text-decoration:none;color:#f4f1fb;border:1px solid var(--rc);background:transparent;margin-top:12px;width:100%;cursor:pointer}.fine{font-size:12px;color:#a79fbd}
@media print{body{background:#fff;color:#000}.rc{background:#fff;border-color:#999}.ad,.fine,.kick{color:#555}.btn,.noprint{display:none}td{border-color:#ccc}}</style></head><body><main>
<div class="px kick noprint">ROUND2 · SAVE MENU</div><h1>RECEIPT</h1>
<div class="rc"><div class="biz">Round2</div><div class="ad">20 Haji Lane, #02-00, Singapore 189213 · hello@round2.sg · +65 9162 5767</div>
<table>${line('Receipt for', esc(d.name))}${line('Booking ref', esc(ref))}${line('Paid on', esc(fmt(paidAt)))}${line('Paid with', esc(method) + ' (HitPay)')}${p.id ? line('Payment ID', `<span style="font-size:12px">${esc(String(p.id))}</span>`) : ''}
${line(`${esc(room)} · ${esc(look[2] || 'Private room')}${q.earlyBird ? ' · Early bird' : ''}<br><span class="fine">${esc(day)}, ${esc(clock(q.time))} – ${esc(clock(q.end))} · ${q.hours} hours · ${esc(String(d.pax || ''))} guests</span>`, '$' + (+q.total).toFixed(2))}
${line('Total paid (SGD)', '$' + amt, 'tot')}</table>${paid ? '<span class="st">PAID</span>' : '<span class="st">PAYMENT PENDING</span>'}</div>
<button class="btn" onclick="print()">Save as PDF / print</button><a class="btn" target="_top" href="${PUBLIC_BOOK}/move?ref=${esc(ref)}">Back to your booking</a>
<p class="fine">Bookings are non-cancellable and non-refundable. Questions about this payment? WhatsApp +65 9162 5767 with your booking ref.</p>
</main></body></html>`;
}

/* ---------- pages ---------- */
/* small engine pages (View your booking, not found, errors, the old test form): same look as the booking page */
const PAGE = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Round2 · Booking</title>
<link href="https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&family=Press+Start+2P&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}body{margin:0;background:#06050a;color:#f4f1fb;font:16px/1.5 'Chakra Petch',system-ui,sans-serif}
main{max-width:520px;margin:0 auto;padding:28px 16px 40px}
main::before{content:'ROUND2 · SAVE MENU';display:block;font:9px 'Press Start 2P',monospace;letter-spacing:.14em;color:#a79fbd;margin-bottom:10px}
h1{font-family:'Press Start 2P',monospace;font-size:18px;line-height:1.5;letter-spacing:.04em;margin:0 0 14px;text-transform:uppercase}
p{color:#c9c2dc}a{color:#f4f1fb}
form,.card{margin-top:16px;border:1px solid rgba(244,241,251,.14);background:#0b0914;padding:16px 18px}
label{display:block;margin:12px 0 4px;color:#a79fbd;font-size:12px;text-transform:uppercase;letter-spacing:.08em}
select,input{display:block;width:100%;padding:12px;border:1px solid rgba(244,241,251,.2);background:#06050a;color:#f4f1fb;font:16px 'Chakra Petch',sans-serif}
input:focus,select:focus{outline:none;border-color:#f4f1fb}
button,.btn{display:block;width:100%;text-align:center;margin-top:18px;padding:14px;border:0;background:#f4f1fb;color:#0b0914;font:10px 'Press Start 2P',monospace;letter-spacing:.1em;text-transform:uppercase;text-decoration:none;cursor:pointer}
.ghost{background:transparent;border:1px solid rgba(244,241,251,.3);color:#f4f1fb}
.q{margin-top:14px;padding:12px;background:#0b0914;border:1px solid rgba(244,241,251,.14)}.err{color:#ff8a8a}
.tag{display:inline-block;background:#F2C21B;color:#111;padding:0 6px;font-size:12px;margin-left:6px}
.hold{display:none;margin-top:18px;padding:16px;border:1px solid #f4f1fb}.big{font-size:28px;font-weight:700}</style></head><body><main>${body}</main><script>/* inside book.round2.sg: keep its address bar in step; links that leave these pages open outside the frame */(function(){if(window.top===window)return;try{parent.postMessage({r2:'page',path:location.pathname+location.search,title:document.title},'${PUBLIC_BOOK}')}catch(e){}document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href]');if(!a||a.hasAttribute('download'))return;var u=new URL(a.href,location.href);if(u.origin===location.origin&&!/^\\/done\\/message/.test(u.pathname))return;a.target=/(^|\\.)round2\\.sg$/.test(u.hostname)||u.origin===location.origin?'_top':'_blank';a.rel='noopener'},true)})()</script></body></html>`;

function testForm() {
  const opts = Object.entries(ROOMS).map(([u, [n, t]]) => `<option value="${u}">${n} (${t})</option>`).join('');
  let times = ''; for (let m = 660; m <= 1395; m += 15) times += `<option>${hhmm(m)}</option>`;
  return PAGE(`<h1>Round2 booking <span class="tag">TEST · sandbox</span></h1>
<p class="q" id="note" style="display:none"></p>
<div id="form">
<label>Room</label><select id="unit">${opts}</select>
<label>Date</label><input id="date" type="date">
<label>Start</label><select id="time">${times}</select>
<label>Length</label><select id="hours"><option value="3">3 hours</option><option value="4">4 hours</option><option value="5">5 hours</option><option value="6">6 hours</option></select>
<div class="q" id="q">Pick a date</div>
<label>Name</label><input id="name"><label>Email</label><input id="email" type="email"><label>Mobile</label><input id="phone" type="tel"><label>Guests</label><input id="pax" type="number" min="1" max="6" value="2">
<button id="go">Continue</button><p class="err" id="err"></p>
</div>
<div class="hold" id="hold"><div id="hwhat"></div><p>We're holding this for you for</p><div class="big" id="cd">10:00</div>
<a class="btn" id="pay">Pay</a><button class="ghost" id="cancel">Change booking</button></div>
<script>
const $=id=>document.getElementById(id);const ss={get:k=>{try{return sessionStorage.getItem(k)}catch(e){}},set:(k,v)=>{try{v==null?sessionStorage.removeItem(k):sessionStorage.setItem(k,v)}catch(e){}}};
$('date').value=new Date(Date.now()+8*36e5+864e5).toISOString().slice(0,10);
const body=()=>({unit:$('unit').value,date:$('date').value,time:$('time').value,hours:$('hours').value});
async function q(){const r=await fetch('/quote',{method:'POST',body:JSON.stringify(body())});const j=await r.json();
$('q').textContent=j.error?j.error:(j.earlyBird?'Early Bird · ':'')+(j.peak?'Peak':'Off-peak')+(j.ph?' (public holiday)':'')+' · '+j.time+'–'+j.end+' · $'+j.total.toFixed(2)+(j.free===false?' · NOT FREE':'');}
['unit','date','time','hours'].forEach(i=>$(i).onchange=q);q();
let timer;
function note(t){$('note').style.display=t?'block':'none';$('note').textContent=t||'';}
async function release(why){const ref=ss.get('r2ref');ss.set('r2ref',null);ss.set('r2went',null);clearInterval(timer);$('hold').style.display='none';$('form').style.display='block';$('go').disabled=false;
 if(ref)await fetch('/release',{method:'POST',body:JSON.stringify({ref}),keepalive:true});if(why)note(why);q();}
function showHold(j){$('form').style.display='none';$('hold').style.display='block';note('');
 $('hwhat').innerHTML='<b>'+j.room+'</b> · '+j.date+' · '+j.time+'–'+j.end+'<br>$'+j.total.toFixed(2);$('pay').href=j.url;$('pay').textContent='Pay $'+j.total.toFixed(2);
 clearInterval(timer);timer=setInterval(()=>{const s=Math.max(0,Math.round((j.holdUntil-Date.now())/1000));$('cd').textContent=Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
 if(!s)release('Your 10 minutes ran out, so the slot was released. Pick a time again.');},500);}
$('go').onclick=async()=>{$('err').textContent='';$('go').disabled=true;const b={...body(),name:$('name').value,email:$('email').value,phone:$('phone').value,pax:$('pax').value};
 const r=await fetch('/checkout',{method:'POST',body:JSON.stringify(b)});const j=await r.json();
 if(j.url){ss.set('r2ref',j.ref);ss.set('r2hold',JSON.stringify(j));showHold(j);}else{$('err').textContent=j.error;$('go').disabled=false;}};
$('cancel').onclick=()=>release('Slot released – pick again.');
/* came back from HitPay with the back button (page restored or reloaded) → free the slot */
addEventListener('pageshow',()=>{if(ss.get('r2ref')&&ss.get('r2went'))release('You left the payment page, so we released the slot. Pick a time again.');});
$('pay').onclick=()=>ss.set('r2went','1');
const back=new URLSearchParams(location.search).get('released');if(back)note('Payment not completed – the slot was released. Pick a time again.');
</script>`);
}

/* ---------- push alerts to staff phones (control centre at staff.round2.sg, saved to the home screen) ----------
   Web Push, sent by the engine itself: RFC 8291 encryption (aes128gcm) + RFC 8292 VAPID signature, all WebCrypto.
   Secret VAPID_JWK = the engine's private signing key (P-256 JWK); the public half is served at GET /push/key.
   Phones sign up with the staff code (POST /push/sub); each phone picks its alert types. A phone the push service
   says is gone (404/410) is dropped. docs: round2-tv-launcher docs/staff-alerts.md */
const PUSH_KINDS = ['booking', 'soon'];
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const cat = (...a) => { const n = a.reduce((m, x) => m + x.length, 0), o = new Uint8Array(n); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const utf8 = (s) => new TextEncoder().encode(s);
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
function vapidPublic(env) { const j = JSON.parse(env.VAPID_JWK); return b64u(cat(new Uint8Array([4]), unb64u(j.x), unb64u(j.y))); }
/* Apple (Sending web push notifications): "Don't refresh your JWT more frequently than once per hour." Until 14 Nov every
   single alert to every phone carried a freshly signed one. Now one per push service, reused for 2 hours (valid 12): kept in
   memory and in KV (HOLDS › vapid:<service>) so every copy of the engine uses the same one. */
const VAPID_MEM = {};
async function vapidAuth(env, endpoint) {
  const j = JSON.parse(env.VAPID_JWK), aud = new URL(endpoint).origin, now = Date.now(), pk = vapidPublic(env), fresh = (c) => c && c.jwt && c.pk === pk && now - c.t < 2 * 3600e3;
  let c = VAPID_MEM[aud];
  if (!fresh(c) && env.HOLDS) c = await env.HOLDS.get('vapid:' + aud, 'json').catch(() => null);
  if (!fresh(c)) {
    const head = b64u(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const body = b64u(utf8(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: 'mailto:hello@round2.sg' })));
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, d: j.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(head + '.' + body));   /* raw r||s, as JWT wants */
    c = { t: now, pk, jwt: head + '.' + body + '.' + b64u(sig) };
    if (env.HOLDS) await env.HOLDS.put('vapid:' + aud, JSON.stringify(c), { expirationTtl: 6 * 3600 }).catch(() => null);
  }
  VAPID_MEM[aud] = c;
  return 'vapid t=' + c.jwt + ', k=' + pk;
}
async function pushEncrypt(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const ua = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ua }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(utf8('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, cat(utf8(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);   /* record size 4096 */
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
/* DECLARATIVE WEB PUSH – a trial on chosen phones (14 Nov, 3:30pm: the owner's iPhone again showed 3 copies of one reminder,
   original + 2 re-sends, all released at +115 s). What we learnt: iPhones ignore the alert's tag (WebKit bug 258922, still
   open), won't close an alert in its first 30 s, and hand a burst of pushes to the background worker with a stale list – so
   "close the older copy" can't work for copies that arrive together. The lateness itself looks like the iPhone putting off
   STARTING the control centre's background worker while it lies locked. Declarative Web Push (iOS 18.4+) removes the worker
   from the road: the alert itself says what to show ({web_push: 8030, notification: {title, body, navigate…}}) and the phone
   shows it like a normal app's alert. With "mutable" the worker is still asked first (so it can report "shown", as before)
   and the phone shows the alert by itself if the worker doesn't answer. No "silent push" penalty either.
   Which phones: KV HOLDS › push:decl = {"ids": ["GGAmdj"]} (first 6 letters, as in "Did the alerts arrive?") or {"all": true};
   delete the key = everything as before, no deploy needed. Only phones whose background worker has reported version 2+
   (KV push:swv, from /push/seen) get it – an older worker would show an empty alert. Such a phone gets ONE re-send at most. */
let DECL_C = null;
const CC_ORIGIN = 'https://staff.round2.sg';
async function declInfo(env) {
  if (DECL_C && Date.now() - DECL_C.t < 60e3) return DECL_C;
  let d = null, v = null;
  try { [d, v] = await Promise.all([env.HOLDS.get('push:decl', 'json'), env.HOLDS.get('push:swv', 'json')]); } catch (e) {}
  return (DECL_C = { t: Date.now(), all: !!(d && d.all), ids: (d && Array.isArray(d.ids) && d.ids) || [], swv: v || {} });
}
async function declOn(env, endpoint) {
  try {
    if (!env.HOLDS) return false;
    const D = await declInfo(env); if (!D.all && !D.ids.length) return false;
    const sid = (await pushId(endpoint)).slice(0, 6);
    return (D.all || D.ids.includes(sid)) && +D.swv[sid] >= 2;
  } catch (e) { return false; }
}
function declBody(msg) {
  const url = /^\/(?!\/)/.test(String(msg.url || '')) ? String(msg.url) : '/';
  return JSON.stringify({ web_push: 8030, notification: { title: String(msg.title || 'Round2'), body: String(msg.body || ''), navigate: CC_ORIGIN + url, tag: msg.tag ? String(msg.tag) : undefined, silent: false, data: { url, kind: String(msg.kind || '') } }, mutable: true });
}
/* one phone → 'ok' | 'gone' (drop it) | 'failed …' */
const TOPIC_NO = {};   /* push services that refused the Topic header – remembered while this copy of the engine lives */
async function pushOne(env, sub, msg) {
  try {
    const svc = new URL(sub.endpoint).origin;
    /* Topic (14 Nov): while a phone hasn't taken an alert yet, a newer one for the same booking (our own re-send, or a change)
       REPLACES it at Apple/Google instead of queueing behind it – the owner got 2–3 copies at once when his phone woke up */
    const topic = TOPIC_NO[svc] ? '' : String(msg.tag || '').replace(/[^A-Za-z0-9_-]/g, '').slice(-32);
    const text = (await declOn(env, sub.endpoint)) ? declBody(msg) : JSON.stringify(msg);
    const send = async (withTopic) => fetch(sub.endpoint, { method: 'POST', body: await pushEncrypt(sub, text),
      headers: Object.assign({ Authorization: await vapidAuth(env, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' }, withTopic ? { Topic: topic } : {}) });
    let r = await send(!!topic), note = '';
    if (r.status === 400 && topic) { TOPIC_NO[svc] = 1; note = ' (topic refused)'; r = await send(false); }   /* a push service that won't take the Topic: the alert still goes, and later ones skip it */
    if (r.status === 404 || r.status === 410) return 'gone';
    return r.ok ? 'ok' + note : 'failed ' + r.status + ' ' + (await r.text()).slice(0, 80);
  } catch (e) { return 'failed ' + String(e.message || e).slice(0, 80); }
}
/* every phone that wants this kind of alert. msg = { title, body, tag, url } */
/* late session (owner, 5 Nov: highlight them): starts 11pm–7am, or runs past 11:15pm (the WhatsApp-only hours) */
function lateSess(s, e) { const m = (t) => { const d = new Date(+t + 8 * 3600e3); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
  if (!s) return false; const a = m(s); if (a >= 23 * 60 || a < 7 * 60) return true; if (!e) return false; const b = m(e); return b > 23 * 60 + 15 || (b < 7 * 60 && e > s); }
/* log the alert and point its tap at its own page (/?alert=<id>) */
async function logAlert(env, kind, msg, ctx, hb0) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6), c = ctx || {};
  const late = c.late != null ? !!c.late : lateSess(c.s, c.e);   /* by the times only (owner, 5 Nov: sessions keyed in with the control centre's tool say "late till 7pm" but aren't late) */
  try { await (hb0 || book(env)).alogAdd({ id, t: Date.now(), kind, tag: String(msg.tag || '').slice(0, 60), title: String(msg.title || '').slice(0, 160), body: String(msg.body || '').slice(0, 900), ctx: c, late }); } catch (e) {}
  return Object.assign({}, msg, { url: '/?alert=' + id, ctx: undefined });
}
/* a copy of "which phone showed which alert, how fast" in the engine's KV (HOLDS › diag:push), readable from the Cloudflare
   dashboard/API without the staff code (owner, 6 Nov: reminders late on his phone while the browser link was down).
   Written only when something changed. */
/* A phone that reports back but hasn't shown an alert gets it again: about 50 s after it was sent, then about every minute
   (see PUSH_RETRY_GAPS; same tag and Topic, so there is never more than one on the screen).
   Owner, 6 Nov: Apple held his phone's alerts for 15–50 minutes, and a held alert came through the moment another one was
   sent. 14 Nov: the delivery log showed nearly every late alert appearing within 2 s of a re-send – so the first re-send now
   comes after ~50 s (the hold timer's alarm, `pushchk`) instead of waiting for the 5-minute timer, which stays as a backstop.
   Phones that haven't reported anything for 3 days (an old sign-up left behind) are not re-sent to. */
/* 14 Nov 1:15pm, first real alerts with the quick re-send: one phone took it at +57 s (the first re-send), another only at
   +235 s (the second) – so the tries now come about every minute at first: ~50 s, ~2, ~3, ~4½ and ~9 min (5 at most). */
const PUSH_RETRY_GAPS = [45e3, 60e3, 60e3, 90e3, 240e3];
async function pushRetry(env, hb0) {
  const hb = hb0 || book(env), seen = (await hb.kvGet('pseen')) || {}, now = Date.now();
  const reports = new Set(); for (const a in seen) for (const k in seen[a]) if (+seen[a][k] > now - 3 * 86400e3) reports.add(k);   /* phones on the new background worker */
  const L = (await hb.alogList()).filter((x) => x.t < now - 45e3 && x.t > now - 20 * 60e3 && !x.preview);
  if (!L.length || !reports.size) return { out: [], more: false };
  const T = (await hb.kvGet('pretry')) || {}, subs = await hb.pushList(), out = []; let more = false;
  for (const x of L) for (const sb of subs) {
    const sid = String(sb.id).slice(0, 6); if (!reports.has(sid) || (seen[x.id] || {})[sid] || !sb.kinds.includes(x.kind === 'human' ? sb.kinds[0] : x.kind)) continue;
    const k = x.id + ':' + sid, r = typeof T[k] === 'number' ? { n: 99, t: 0 } : T[k] || { n: 0, t: x.t };
    if (r.n >= PUSH_RETRY_GAPS.length || (r.n >= 1 && await declOn(env, sb.sub.endpoint))) continue;   /* a phone on the declarative trial: one re-send at most */
    if (now - r.t < PUSH_RETRY_GAPS[r.n]) { more = true; continue; }
    T[k] = { n: r.n + 1, t: now }; if (r.n + 1 < PUSH_RETRY_GAPS.length) more = true;
    out.push(sid + ' ' + x.id + ' ' + (await pushOne(env, sb.sub, { kind: x.kind, title: x.title, body: x.body, tag: x.tag || 'r' + x.id, url: '/?alert=' + x.id })));
  }
  for (const k in T) if (!L.some((x) => k.startsWith(x.id + ':'))) delete T[k];
  await hb.kvSet('pretry', T); if (out.length) await hb.kvSet('pretryLast', { t: now, out });
  return { out, more };
}
/* a read-only staff question left in the engine's KV (HOLDS › diag:req, JSON form fields) is answered within 5 minutes into
   diag:res – for when the browser link to the owner's computer is down (6 Nov). Only reading actions; only someone with
   Cloudflare access to this account can write the KV. */
const DIAG_OK = ['mirror', 'cronnet', 'noise', 'paxof', 'tvmsgs', 'alerts', 'pushsubs', 'tvlog', 'guestlook', 'list', 'auto', 'insess', 'holdsday', 'acks', 'latelist', 'paytimes', 'prinfo', 'queue', 'links', 'ps4list', 'widget', 'msglog'];   /* ps4list (16 Nov): each PS4's last check-in, read only · widget (20 Nov): what the phone widgets get */
async function diagReq(env) {
  if (!env.HOLDS) return;
  const q = await env.HOLDS.get('diag:req', 'json').catch(() => null); if (!q) return;
  await env.HOLDS.delete('diag:req');
  const reqs = Array.isArray(q) ? q.slice(0, 5) : [q], out = [];
  for (const f of reqs) {
    if (!DIAG_OK.includes(String(f.action))) { out.push({ q: f, error: 'not a reading action' }); continue; }
    if (f.action === 'widget') { const k = await book(env).kvGet('wkey'); const r = k ? await widgetApi(env, new URL(WIDGET_URL + '?k=' + k)) : null; out.push({ q: f, r: r ? await r.json() : { error: 'no widget key yet' } }); continue; }
    if (f.action === 'mirror') { if (f.do !== 'adopt') f.do = 'status'; delete f.fix; delete f.bid; }   /* the twin-block log, or the check the System check runs – never on/off/run/fix */
    if (f.action !== 'noise') delete f.sync;   /* read only – except bringing the noise blocks up to date, which the timer does anyway */
    const r = await gm(env, new Request('https://engine/gm', { method: 'POST', body: new URLSearchParams(Object.assign({}, f, { staff: env.GM_STAFF })) }));
    out.push({ q: f, r: await r.json().catch(() => null) });
  }
  await env.HOLDS.put('diag:res', JSON.stringify({ t: sgStr(Date.now()), out }));
}
async function pushDiag(env) {
  if (!env.HOLDS) return;
  const hb = book(env), seen = (await hb.kvGet('pseen')) || {}, al = (await hb.alogList()).slice(0, 25);
  const phones = (await hb.rows(`SELECT id, label, t, last FROM push`)).map((r) => ({ id: String(r.id).slice(0, 6), label: r.label, since: sgStr(r.t).slice(0, 16), last: r.last ? JSON.parse(r.last) : null }));
  const out = { at: sgStr(Date.now()), phones, alerts: al.map((x) => ({ sent: sgStr(x.t).slice(5, 19), title: String(x.title).slice(0, 60), shown: Object.fromEntries(Object.entries(seen[x.id] || {}).map(([k, v]) => [k, '+' + Math.round((v - x.t) / 1000) + 's'])) })) };
  const sig = JSON.stringify([out.phones.map((p) => p.last && p.last.t), out.alerts.map((a) => a.shown)]);
  if ((await hb.kvGet('pushDiagSig')) === sig) return;
  await hb.kvSet('pushDiagSig', sig); await env.HOLDS.put('diag:push', JSON.stringify(out, null, 1));
}
/* 14 Nov, 10am: two of four 1-hour reminders failed for every phone with "Too many subrequests by single Worker invocation" –
   the 5-minute timer's run does a lot of SimplyBook work, and a free-plan run may make only 50 outside requests in all, the
   alerts to Apple included (the ~50 s re-send, which runs in the store, got them out a minute or two late). So the sending
   now happens INSIDE the store (the Durable Object, `pushRun`): each alert gets its own allowance, whatever else the caller
   is doing. If that call itself fails, it is sent from here as before. */
async function pushAll(env, kind, msg) {
  if (!env.VAPID_JWK) return { sent: 0, why: 'no VAPID_JWK' };
  try { return await book(env).pushRun(kind, JSON.parse(JSON.stringify(msg))); } catch (e) { console.log('[push] in-store send failed, sending here: ' + String(e.message || e).slice(0, 120)); }
  return pushAllHere(env, kind, msg, book(env));
}
async function pushAllHere(env, kind, msg, hb) {
  const subs = await hb.pushList(kind); let sent = 0;
  msg = await logAlert(env, kind, msg, msg.ctx, hb);
  await Promise.all(subs.map(async (s) => {
    const r = await pushOne(env, s.sub, Object.assign({ kind }, msg));
    if (/^ok/.test(r)) sent++;
    await hb.pushResult(s.id, r);
  }));
  if (sent) { try { await hb.pushChk(Date.now() + 50e3); } catch (e) {} }   /* look again in ~50 s: re-send to any phone that hasn't shown it */
  return { sent, phones: subs.length };
}
async function pushId(endpoint) { return b64u(await crypto.subtle.digest('SHA-256', utf8(String(endpoint)))).slice(0, 22); }
/* /push/* – the control centre's "Alerts on this phone". Body is JSON sent as text (no CORS preflight). */
async function pushApi(env, req, path) {
  if (path === '/push/key') return J(env.VAPID_JWK ? { key: vapidPublic(env), kinds: PUSH_KINDS } : { error: 'Alerts aren’t set up in Cloudflare yet' });
  if (req.method !== 'POST') return J({ error: 'POST' }, 405);
  const f = await req.json().catch(() => ({})), hb = book(env);
  /* a phone saying it really showed an alert (6 Nov: Apple accepted the 4:41am alert for every phone, but it never appeared
     on the owner's). No staff code: it only records "this phone showed alert X" for a phone that is signed up. */
  if (path === '/push/seen') {
    const a = String(f.a || '').replace(/[^a-z0-9]/g, '').slice(0, 20), e = String(f.e || '').slice(-40);
    if (!a || e.length < 20 || !(await hb.gmRate('pushseen:' + (req.headers.get('cf-connecting-ip') || '?'), 300))) return J({ ok: false });
    const sub = (await hb.rows(`SELECT id FROM push WHERE instr(sub, ?) > 0`, e))[0]; if (!sub) return J({ ok: false });
    const m = (await hb.kvGet('pseen')) || {}; (m[a] = m[a] || {})[String(sub.id).slice(0, 6)] = Date.now();
    const keys = Object.keys(m); if (keys.length > 300) keys.slice(0, keys.length - 300).forEach((k) => delete m[k]);
    await hb.kvSet('pseen', m);
    /* the phone's background worker says which version it is (2+ understands declarative alerts) */
    if (+f.v && env.HOLDS) { try { const sid = String(sub.id).slice(0, 6), V = (await env.HOLDS.get('push:swv', 'json')) || {}; if (V[sid] !== +f.v) { V[sid] = +f.v; await env.HOLDS.put('push:swv', JSON.stringify(V)); DECL_C = null; } } catch (e) {} }
    return J({ ok: true });
  }
  if (!env.GM_STAFF || f.staff !== env.GM_STAFF) {
    await hb.gmRate('pushbad:' + (req.headers.get('cf-connecting-ip') || '?'), 1000);
    return J({ error: 'Wrong staff code.' }, 403);
  }
  if (path === '/push/seed') {   /* staff: remember every upcoming booking's room + times now, so a later move can say "was … now …" */
    const a2 = await admin(env), day = sgDay(Date.now()); let n = 0;
    const l = Object.values((await a2('getBookings', [{ booking_type: 'non_cancelled', date_from: day, date_to: addDays(day, 180) }])) || {});
    for (const x of l) { const st = sgMs0(x.start_date || x.start_date_time), en = sgMs0(x.end_date || x.end_date_time); if (!st || !ROOMS[+x.unit_id]) continue; await hb.bkPut(String(x.id), { unit: +x.unit_id, s: st, e: en - (+(x.event_buffertime_after ?? BUF) || 0) * 60e3 }); n++; }
    return J({ ok: true, remembered: n });
  }
  if (path === '/push/preview') {   /* staff: what the booking alert would say (latest upcoming booking, or bid) – sends nothing */
    let bid = String(f.bid || '').replace(/\D/g, '');
    if (f.kind === 'soon' && f.key && /^\d{4}-\d\d-\d\d$/.test(f.day || '')) {   /* System check: the 1-hour reminder for one session, as it would read 1 h before */
      const all = (await sessDay(env, f.day)).sessions.filter((S) => !S.sys && !S.orphanExt && ROOMS[S.unit]), S = all.find((x) => x.key === String(f.key));
      return J(S ? { msg: soonMsg(S, S.s - 60 * 60e3, await soonPax(env, S), await soonExtra(env, S, all, S.s - 60 * 60e3)) } : { error: 'No such session' });
    }
    if (f.kind === 'soon' || f.kind === 'soonnote') return J({ msg: await soonSample(env, f.kind === 'soonnote' ? 'n' : 'b') });
    if (!bid) { const a = await admin(env), day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); const l = Object.values((await a('getBookings', [{ booking_type: 'non_cancelled', date_from: day, date_to: addDays(day, 14) }])) || {}); bid = String((l.find((x) => !SYS_CLIENTS.includes(String(x.client_id))) || {}).id || ''); }
    const r = bid ? await bookingAlert(env, bid, f.type || 'create') : null;
    return J(r ? { bid, msg: r.msg, skipped: r.skipped, fields: f.fields ? r.b : Object.keys(r.b || {}) } : { error: 'No booking found' });
  }
  if (!env.VAPID_JWK) return J({ error: 'Alerts aren’t set up in Cloudflare yet' });
  const sub = f.sub || {}, endpoint = String(sub.endpoint || f.endpoint || '');
  if (!/^https:\/\/[a-z0-9.-]+\//i.test(endpoint)) return J({ error: 'No phone subscription sent' }, 400);
  const id = await pushId(endpoint);
  if (path === '/push/sub') {
    if (!sub.keys || !sub.keys.p256dh || !sub.keys.auth) return J({ error: 'Incomplete phone subscription' }, 400);
    const kinds = (Array.isArray(f.kinds) ? f.kinds : PUSH_KINDS).filter((k) => PUSH_KINDS.includes(k));
    await hb.pushSet(id, JSON.stringify({ endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }), JSON.stringify(kinds), String(f.label || '').slice(0, 40));
    return J({ ok: true, id, kinds });
  }
  if (path === '/push/state') { const s = await hb.pushGet(id); if (s) return J({ ok: true, on: true, kinds: s.kinds, label: s.label, last: s.last }); const d = await hb.pushDropped(id); return J(d ? { ok: true, on: false, dropped: d.t, kinds: d.kinds } : { ok: true, on: false }); }
  if (path === '/push/unsub') { await hb.pushDel(id); return J({ ok: true }); }
  if (path === '/push/test') {
    const s = await hb.pushGet(id); if (!s) return J({ error: 'This phone isn’t signed up for alerts' });
    let m = { kind: 'test', title: 'Round2 alerts work ✓', body: 'This phone will get the alerts you switched on.', tag: 'test', url: '/' };
    if (f.kind === 'booking') { const p = await bookingSample(env); if (!p) return J({ error: 'No upcoming booking to show as a sample' }); m = Object.assign(p, { title: 'TEST · ' + p.title, tag: 'test-bk' }); }
    if (f.kind === 'soon' || f.kind === 'soonnote') { const p = await soonSample(env, f.kind === 'soonnote' ? 'n' : 'b'); if (!p) return J({ error: f.kind === 'soonnote' ? 'No calendar note in the next 7 days to show as a sample' : 'No booking in the next 7 days to show as a sample' }); m = Object.assign(p, { title: 'TEST · ' + p.title, tag: 'test-' + f.kind }); }
    const r = await pushOne(env, s.sub, m);
    await hb.pushResult(id, r);
    return J(/^ok/.test(r) ? { ok: true } : { error: r === 'gone' ? 'The phone’s subscription expired. Turn alerts off and on again.' : r });
  }
  return J({ error: 'unknown' }, 404);
}
/* SimplyBook callback → "New booking / Booking changed / Booking cancelled" on staff phones (owner's layout, 1 Nov):
     🩷 VALE · New booking
     Amanda Tan · Sat 2 Nov, 4–7pm (3h)
     Peak · S$69 paid online · 3 pax · Vale
   iPhone always shows the app icon, so the room colour is the heart at the start. Money: our own booking page's record
   ("paid online"), else SimplyBook's invoice ("paid" / "NOT PAID"), else the room's price for that day and length ("price"). Skips the Make mirror's
   SYSTEM BLOCK bookings (the twin room) so one booking gives one alert. */
async function bookingSample(env) {
  const a = await admin(env), day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const l = Object.values((await a('getBookings', [{ booking_type: 'non_cancelled', date_from: day, date_to: addDays(day, 14) }])) || {});
  const b = l.find((x) => !SYS_CLIENTS.includes(String(x.client_id)) && !SYS_RE.test(String(x.client || x.client_name || '')));
  const r = b ? await bookingAlert(env, String(b.id), 'create') : null;
  return r && r.msg;
}
/* "In 1 hour" – every 10 minutes (cron, 9:45am–2am) the engine reads today's sessions the same way In session does: SimplyBook
   bookings AND calendar notes that block time (WhatsApp / walk-in sessions). Skipped: the twin room's SYSTEM BLOCKs and
   EXT notes (an extension isn't a new arrival). Each session is sent once, exactly 1 hour before (5-min tick, owner 2 Nov). Anything
   added later than that gets no reminder: a note was keyed in by staff themselves, and a booking's "New booking"
   alert already says "starts in N min" (owner, 1 Nov). */
/* owner's layout (1 Nov): what staff need to set up the room – who, when they arrive, how long, how many (pax decides
   the room set-up and how many controllers). Bold = icon ROOM · name · in 1 hour; below = arrives · length · pax. */
/* compact (owner, 2 Nov: little space in the banner): line 1 "7pm–10pm · 3h · 2 pax"; line 2, only when there's something
   to do: "🧹 Last group leaves 6:45pm" (room not free yet), "🎂 Message 7:15pm" / "🔗 Message not written yet" */
/* the 1-hour reminder says first visit / returning too (owner, 6 Nov): this booking's guest from the visit list (its own row
   holds the phone/email it was booked with), else the phone on the session */
async function soonVisit(env, S) {
  if (S.k !== 'b') return '';
  try {
    const hb = book(env), bid = String(S.key).slice(1); if (!(await hb.kvGet('visitSync'))) return '';
    const me = (await hb.rows(`SELECT p, e FROM visits WHERE bid = ?`, bid))[0] || { p: vPhone(S.phone), e: '' };
    if (!me.p && !me.e) return '';
    const v = await hb.vBefore(bid, S.s, me.p, me.e);
    return v.n === 0 ? '🆕 1st visit' : '🔁 ' + ordinal(v.n + 1) + ' visit';
  } catch (e) { return ''; }
}
function soonMsg(S, now, pax, extra, visit) {
  const mins = Math.round((S.s - now) / 60e3), unit = S.unit, inT = ' · in ' + (mins >= 55 && mins <= 65 ? '1 hour' : mins + ' min');
  const len = Math.round((S.guestEnd - S.s) / 360e3) / 10, when = [clock12(S.s) + '–' + clock12(S.guestEnd), len + 'h', (pax || '?') + ' pax'].join(' · ') + (extra && extra.length ? '\n' + extra.join(' · ') : '');
  const ctx = { type: 'soon', key: S.key, k: S.k, unit, room: ROOMS[unit] ? (unit === 11 ? 'Maximillion' : ROOMS[unit][0]) : '', s: S.s, e: S.guestEnd, name: S.name || '', pax: pax || '', phone: S.phone || '', extra: extra || [] };
  if (S.k === 'b') return { title: roomTitle(unit) + ' · ' + (S.name || 'No name') + inT, body: when.replace(/^([^\n]*)/, (l) => l + (visit ? ' · ' + visit : '')), tag: 'soon' + S.key, url: '/?tab=insession', ctx };
  /* a calendar note: the whole note under the times, so nothing staff wrote is lost (owner, 1 Nov) */
  const note = String(S.name || '').replace(/\s+/g, ' ').trim();
  return { title: roomTitle(unit) + ' · Note' + inT, body: when + '\n' + (note ? '“' + note.slice(0, 200) + '”' : '(empty note)'), tag: 'soon' + S.key, url: '/?tab=insession', ctx };
}
/* what staff need to do before this group arrives (owner, 2 Nov): previous group still in (this room or its twin), and the
   guest's own TV message (a link made for this room + start) */
const KIND_ICON = { birthday: '🎂', anniversary: '💞', celebrate: '🎉', note: '💬' };
async function soonExtra(env, S, all, now) {
  const out = [], tw = MIRROR[S.unit];
  const prev = all.filter((x) => x.key !== S.key && (x.unit === S.unit || x.unit === tw) && x.s < S.s && x.guestEnd > now).sort((a, b) => b.guestEnd - a.guestEnd)[0];
  if (prev) out.push('🧹 Last group leaves ' + clock12(prev.guestEnd));
  try {
    const L = (JSON.parse(await gmFwd(env, { action: 'list', staff: env.GM_STAFF }) || '{}').links || [])
      .filter((x) => !/^R2/.test(x.key) && x.data && x.data.status !== 'cancelled' && x.data.room === GM_ROOM[S.unit] && +x.data.start === S.s);
    const done = L.find((x) => x.data.status === 'approved' && +x.data.at);
    if (done) out.push((KIND_ICON[done.data.kind] || '💬') + ' Message ' + clock12(+done.data.at)); else if (L.length) out.push('🔗 Message not written yet');
  } catch (e) {}
  return out;
}
/* pax: a booking's own field; a note's text ("4 pax") */
async function soonPax(env, S) {
  if (S.k !== 'b') return notePax(S.name);
  /* a session has key 'b<id>', not id (10 Nov: so the noise rule and the 1-hour reminder never got a booking's guest count) */
  const b = await (await admin(env))('getBookingDetails', [S.id || String(S.key || '').slice(1)]).catch(() => null); let pax = '';
  for (const x of [].concat((b && b.additional_fields) || [])) if (x && (x.field_name === PAX_FIELD || /pax|guest|people/i.test(String(x.field_title || x.title || '')))) pax = String(x.value || '').replace(/\D/g, '');
  return pax;
}
async function soonSessions(env, days) {
  const now = Date.now(), out = [];
  for (let i = 0; i < days; i++) {
    const day = addDays(new Date(now + 8 * 3600e3).toISOString().slice(0, 10), i);
    for (const S of (await sessDay(env, day)).sessions) if (!S.sys && !S.orphanExt && ROOMS[S.unit] && !out.some((x) => x.key === S.key)) out.push(S);
  }
  return out.sort((a, b) => a.s - b.s);
}
/* sample for the Alerts page: the next booking (k='b') or the next calendar note (k='n') in the coming week */
async function soonSample(env, k) { const now = Date.now(), all = await soonSessions(env, 7), S = all.find((x) => x.s > now && (!k || x.k === k)); return S ? soonMsg(S, S.s - 60 * 60e3, await soonPax(env, S), await soonExtra(env, S, all, S.s - 60 * 60e3)) : null; }
async function soonRun(env) {
  if (!env.VAPID_JWK) return null;
  /* lean (owner, 1 Nov): cron every 10 min, but SimplyBook isn't asked between 7am (the shop night ends) and 9:45am –
     until 7am late guests (up to a 6:45am arrival) still get their 1-hour reminder (owner, 2 Nov) */
  const now = Date.now(), sg = new Date(now + 8 * 3600e3), hm = sg.getUTCHours() * 60 + sg.getUTCMinutes();
  if (hm >= SHADOW_TILL && hm < 9 * 60 + 45) return { asleep: true };
  const hb = book(env); if (!(await hb.pushList('soon')).length) return { phones: 0 };
  const sent = [], sgDay = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
  /* only the day the 55–61 min window falls on (today; tomorrow only around midnight) – one SimplyBook read each */
  const days = sgDay(now + 61 * 60e3) === sgDay(now) ? 1 : 2;   /* window 50–61 min: a quarter-hour start is hit on its exact tick; an odd-time note at most 5 min late */
  let all; try { all = await soonSessions(env, days); } catch (e) { await hb.kvSet('soonAgain', now).catch(() => null); throw e; }   /* tried again on the next 5-minute tick */
  for (const S of all) {
    const m = S.s - now; if (m <= 50 * 60e3 || m > 61 * 60e3) continue;   /* exactly 1 h before on the 5-min tick (owner, 2 Nov); keyed in within the hour → none */
    if (!(await hb.soonMark(S.key + ':' + S.s))) continue;
    sent.push(Object.assign({ key: S.key }, await pushAll(env, 'soon', soonMsg(S, now, await soonPax(env, S), await soonExtra(env, S, all, now), await soonVisit(env, S)))));
  }
  return { sent };
}
const SB_ALERT = { create: 'New booking', change: 'Booking changed', cancel: 'Booking cancelled' };
/* each character's icon, like the booking page (cat, leaf, Saturn, mountain, book, sailboat, car), in the room's colour
   where an emoji in that colour exists (owner, 1 Nov) */
const ROOM_DOT = { 5: '🎀', 7: '🍃', 8: '🪐', 9: '🏔️', 10: '🔮', 12: '⛵', 11: '🏎️' };
const roomTitle = (unit) => (ROOM_DOT[unit] ? ROOM_DOT[unit] + ' ' : '') + (unit === 11 ? 'MAX' : ROOMS[unit] ? ROOMS[unit][0].toUpperCase() : 'ROOM');
/* pax from a note's text: "4 pax", "4pax", "4 ppl", "4 people", "4 guests", "4p" (not "4pm"/"4 p.m."), "pax: 4", "pax 4" */
const notePax = (t) => { t = String(t || ''); const m = t.match(/(\d{1,2})\s*(pax|ppl|people|persons?|guests?|pp|p(?![.\s]*m\b))\b/i) || t.match(/\b(?:pax|ppl|people|guests?)\s*[:=-]?\s*(\d{1,2})\b/i); return m ? m[1] : ''; };
/* who a guest is, for "first visit / returning": the last 8 digits of the phone and a real email (not our own) */
const vPhone = (x) => { const d = String(x || '').replace(/\D/g, ''); return d.length >= 8 && !/91625767$/.test(d) ? d.slice(-8) : ''; };
const vMail = (x) => { const m = String(x || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m) && !/round2|example\.com|noemail|no-?reply|test@/.test(m) ? m : ''; };
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
/* fill the guest list from SimplyBook's bookings (staff, once; gm visitsync from=YYYY-MM-DD months=N, 1 request per month) */
async function visitSync(env, from, months) {
  const a = await admin(env), hb = book(env); let d = /^\d{4}-\d\d-\d\d$/.test(from || '') ? from : '2024-01-01', n = 0, seen = 0;
  for (let i = 0; i < Math.max(1, Math.min(12, +months || 6)); i++) {
    const to = addDays(d, 30);
    const L = Object.values((await a('getBookings', [{ date_from: d, date_to: to, booking_type: 'non_cancelled' }])) || {});
    const rows = [];
    for (const b of L) {
      const cid = String(b.client_id || ''), name = String(b.client || b.client_name || '');
      if (SYS_CLIENTS.includes(cid) || SYS_RE.test(name) || !ROOMS[+b.unit_id]) continue;
      const p = vPhone(b.client_phone), e = vMail(b.client_email); seen++;
      if (p || e) rows.push({ bid: String(b.id), s: sgMs0(b.start_date || b.start_date_time), p, e });
    }
    n += await hb.vPut(rows); d = addDays(to, 1);
  }
  await hb.kvSet('visitSync', { t: Date.now(), upTo: d });
  return { ok: true, bookings: seen, saved: n, next: d };
}
async function bookingAlert(env, bid, type, prev) {
  const a = await admin(env), b = await a('getBookingDetails', [bid]).catch(() => null);
  if (!b) return null;
  const cid = String(b.client_id || ''), name = String(b.client_name || b.client || '').trim();
  if (SYS_CLIENTS.includes(cid) || SYS_RE.test(name)) return { skipped: 'mirror', b };
  const unit = +b.unit_id, room = ROOMS[unit] ? (unit === 11 ? 'Maximillion' : ROOMS[unit][0]) : String(b.unit_name || 'Room');
  const s = sgMs0(b.start_date_time || b.start_date), buf = +(b.event_buffertime_after ?? BUF) || 0, e = sgMs0(b.end_date_time || b.end_date) - buf * 60e3;
  const date = new Date(s + 8 * 3600e3).toISOString().slice(0, 10), hours = Math.round((e - s) / 360e3) / 10;
  const day = new Date(s + 8 * 3600e3).toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  let pax = '';
  for (const x of [].concat(b.additional_fields || [])) if (x && (x.field_name === PAX_FIELD || /pax|guest|people/i.test(String(x.field_title || x.title || '')))) pax = String(x.value || '').replace(/\D/g, '');
  /* peak / off-peak / Early Bird from the service; Early Bird is its own service */
  const type2 = ROOMS[unit] && ROOMS[unit][1], ids = SVC[type2] || {}, ev = +b.event_id;
  const dow = new Date(date + 'T00:00:00Z').getUTCDay(), peakDay = dow === 0 || dow === 5 || dow === 6 || (await holidays().catch(() => new Set())).has(date);
  let rate = ev === ids.eb ? 'Early Bird (' + (peakDay ? 'peak' : 'off-peak') + ' day)' : ev === ids.peak ? 'Peak' : ev === ids.off ? 'Off-peak' : '';
  if (!rate && type2) rate = peakDay ? 'Peak' : 'Off-peak';
  /* money: what was paid on our own booking page, else the price for this room/day/length */
  let money = '';
  const own = await book(env).holdByBid(String(bid)).catch(() => null);
  const inv = b.invoice && typeof b.invoice === 'object' ? b.invoice : null, sgd = (v) => 'S$' + r2(+v).toFixed(2).replace(/\.00$/, '');
  if (own && own.total) money = sgd(own.total) + ' paid' + (own.pay === 'test' ? ' (TEST)' : '');
  else if (inv && +inv.amount > 0) money = sgd(inv.amount) + (inv.status === 'paid' || inv.payment_received === '1' ? ' paid' : ' NOT PAID');   /* SimplyBook's own page (HitPay invoice) */
  else if (type2 && hours >= 3 && hours <= 6 && hours % 1 === 0) {
    const P = PRICES[type2], dt = peakDay ? 'peak' : 'off', x = hours - 3;
    const v = ev === ids.eb ? P.eb.base + (x ? P.eb.ext[dt][x - 1] : 0) : P[dt].base + (x ? P[dt].ext[x - 1] : 0);
    money = 'S$' + r2(v).toFixed(2).replace(/\.00$/, '') + ' price';
  }
  /* owner's layout (1 Nov): bold = room icon, ROOM, guest name (+ CHANGED / CANCELLED / in N min);
     below = date and time · length · amount (EB / Peak / Off-peak / EB+peak) · pax */
  const short = ev === ids.eb ? (peakDay ? 'EB+peak' : 'EB') : rate;
  /* the status goes on its own line under the name (owner, 1 Nov: beside the name it got cut off) */
  const soonMin = Math.round((s - Date.now()) / 60e3), soonTxt = type !== 'cancel' && soonMin > 0 && soonMin <= 60 ? '⏰ Starts in ' + soonMin + ' min' : '';
  const span = (u, a, b2) => (u !== unit ? (ROOMS[u] ? (u === 11 ? 'Max' : ROOMS[u][0]) + ' ' : '') : '') + new Date(a + 8 * 3600e3).toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(/,/g, '') + ', ' + clock12(a) + '–' + clock12(b2);
  const details = [day.replace(/,/g, '') + ', ' + clock12(s) + '–' + clock12(e), hours + 'h', (money || '') + (short ? (money ? ' (' + short + ')' : short) : ''), (pax || '?') + ' pax'].filter(Boolean).join(' · ');
  let body;
  if (type === 'cancel') body = '❌ CANCELLED\n' + day.replace(/,/g, '') + ', ' + clock12(s) + '–' + clock12(e);   /* just what was freed up */
  else if (type === 'change') {
    const moved = prev && (prev.s !== s || prev.e !== e || prev.unit !== unit);
    body = moved ? '🔁 MOVED\nwas ' + span(prev.unit, prev.s, prev.e) + '\nnow ' + span(unit, s, e).replace(/^/, prev.unit !== unit ? (unit === 11 ? 'Max' : ROOMS[unit] ? ROOMS[unit][0] : '') + ' ' : '') + ' · ' + hours + 'h · ' + (pax || '?') + ' pax'
      : '✏️ CHANGED\n' + details;   /* times the same (or not known from before): new details */
  } else {
    /* how far ahead (owner, 2 Nov), compact at the end: "⚡ in 3h" same day, "9d ahead" otherwise */
    const lead = s - Date.now(), lt = soonTxt || lead <= 0 ? '' : lead < 24 * 3600e3 ? '⚡ in ' + (lead < 3600e3 ? Math.round(lead / 60e3) + 'm' : Math.round(lead / 3600e3) + 'h') : Math.round(lead / 86400e3) + 'd ahead';
    body = (soonTxt ? soonTxt + '\n' : '') + details + (lt ? ' · ' + lt : '');
  }
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10) === date;
  /* first visit or returning (owner, 6 Nov) – only once the guest list has been filled (gm visitsync) */
  let visit = null;
  if (type !== 'cancel') {
    const vp = vPhone(b.client_phone), ve = vMail(b.client_email), hbv = book(env);
    if ((vp || ve) && (await hbv.kvGet('visitSync').catch(() => null))) {
      const v = await hbv.vBefore(String(bid), s, vp, ve).catch(() => null);
      if (v) visit = { n: v.n + 1, last: v.last };
      await hbv.vPut([{ bid: String(bid), s, p: vp, e: ve }]).catch(() => null);
    }
  }
  const vTag = visit ? (visit.n === 1 ? ' · 🆕 1st visit' : ' · 🔁 ' + ordinal(visit.n) + ' visit') : '';   /* at the end of the details, not the bold line – it got cut off there (owner, 6 Nov) */
  const ctx = { type: 'booking', change: type || 'new', bid: String(bid), unit, room, s, e, hours, name, pax, money, rate: short || rate, phone: String(b.client_phone || ''), email: String(b.client_email || ''), visit,
    ref: own && own.ref || '', tvmsg: own && own.msg || null, prev: prev && type === 'change' ? { unit: prev.unit, s: prev.s, e: prev.e } : null };
  return { msg: { title: roomTitle(unit) + ' · ' + (name || 'No name'), body: body + vTag, tag: 'bk' + bid, url: today ? '/?tab=insession' : '/', ctx }, b, now: { unit, s, e } };
}
/* An online booking cut short in SimplyBook (owner, 3 Nov: Andrew L paid 5 h for Vale; his start was moved in SimplyBook,
   SimplyBook reset him to its standard 3 h, Auto wrap-up followed and the room looked free after 3 h). The engine knows what
   was paid: shorter than that → every phone + a red card on Home. Put right → the card ticks itself off. */
async function paidLengthCheck(env, bid, type) {
  if (type === 'cancel') return null;
  const hb = book(env), h = await hb.holdOfBid(bid); if (!h || !h.data.q) return null;
  const b = await (await admin(env))('getBookingDetails', [bid]).catch(() => null); if (!b) return null;
  const q = h.data.q, s = sgMs0(b.start_date_time || b.start_date), e = sgMs0(b.end_date_time || b.end_date), have = Math.round((e - s) / 60e3), paid = q.hours * 60 + BUF;
  const title = '⚠️ Online booking cut short in SimplyBook', room = q.unit === 11 ? 'Maximillion' : q.room;
  if (have >= paid - 1) {   /* fine (again): tick off an open card for it */
    const L = (await hb.kvGet('human')) || []; let ch = false;
    for (const x of L) if (x.ref === h.ref && x.title === title && !x.sorted) { x.sorted = Date.now(); x.body += '\n✓ Put right in SimplyBook ' + clock12(Date.now()); ch = true; }
    if (ch) await hb.kvSet('human', L);
    return { ok: true, have, paid };
  }
  const want = s + paid * 60e3;
  await humanAlert(env, h.ref, title, `${h.data.name} paid for ${q.hours}h in ${room}, but SimplyBook now shows ${Math.round((have - BUF) / 6) / 10}h (${clock12(s)}–${clock12(e - BUF * 60e3)}).` +
    `\nSet the SimplyBook end to ${clock12(want)} (guest leaves ${clock12(want - BUF * 60e3)}) – until then those hours look free to other guests.\nRef ${h.ref} · ${h.data.phone}`);
  return { short: true, have, paid };
}
async function bookingPush(env, bid, type) {
  if (!SB_ALERT[type] || !env.VAPID_JWK) return null;
  const hb = book(env), prev = await hb.bkGet(String(bid)).catch(() => null);
  const mvp = type === 'change' ? await hb.kvGet('mvpush:' + bid).catch(() => null) : null;
  if (mvp && mvp > Date.now()) { const r0 = await bookingAlert(env, bid, type, prev); if (r0 && r0.now) await hb.bkPut(String(bid), r0.now).catch(() => null); return { skipped: 'moved through Round2 – its own alert was sent' }; }
  /* a booking Round2 itself turned into a note (one-off below): no "cancelled" alert to the phones */
  const quiet = type === 'cancel' ? await hb.kvGet('quietcancel:' + bid).catch(() => null) : null;
  if (quiet && quiet > Date.now()) { await hb.bkDel(String(bid)).catch(() => null); await hb.vDel(String(bid)).catch(() => null); return { skipped: 'turned into a note by Round2' }; }
  const r = await bookingAlert(env, bid, type, prev);
  if (r && r.now) await (type === 'cancel' ? hb.bkDel(String(bid)) : hb.bkPut(String(bid), r.now)).catch(() => null);
  if (type === 'cancel') await hb.vDel(String(bid)).catch(() => null);   /* a cancelled booking isn't a visit */
  return r && r.msg ? pushAll(env, 'booking', r.msg) : r;
}

/* ===== Noise rule (owner, 8 Nov) =====
   A booking for 4 or more guests in Max or Atlas blocks Bella; 4 or more in Bella blocks Atlas (noise between the rooms).
   Max is never blocked by this rule. The block is a SimplyBook time-blocked note "SYSTEM BLOCK · NOISE …" over the same time
   as the session, including its cleaning time and any extensions, so the booking page, SimplyBook and staff all see the room
   as taken; screens skip it like every other SYSTEM BLOCK. Everywhere: online bookings, bookings made in SimplyBook (guest
   count field) and control-centre sessions (guest count in the note text, e.g. "5 pax").
   If the other room is already booked at that time, the booking still stands (owner's choice) and staff are alerted
   (phone alert + the control centre's list – never Telegram), once per clash. Runs on every SimplyBook change, after In session / Late session
   actions, every 10 minutes for tonight and tomorrow, and hourly for the week ahead. */
const NOISE = { 11: 10, 12: 10, 10: 12 }, NOISE_PAX = 4, NOISE_RE = /SYSTEM\s*BLOCK\s*·\s*NOISE/i;
const noiseRoom = (u) => (u === 11 ? 'Max' : ROOMS[u] ? ROOMS[u][0] : 'Room');
const noiseWho = (S) => String(S.name || '').split('·')[0].trim().slice(0, 30) || 'session';
const noiseText = (S, pax) => `SYSTEM BLOCK · NOISE · ${noiseRoom(S.unit)}: ${pax} guests (${noiseWho(S)}) · removed automatically · src ${S.key}`;
async function noisePax(env, hb, S) {
  if (S.k !== 'b') return +notePax(S.name) || 0;
  const k = 'npax:' + S.key, c = await hb.kvGet(k);
  if (c && Date.now() - c.t < (c.p ? 6 * 3600e3 : 120e3)) return c.p;   /* "no count" only for 2 min: SimplyBook tells us about a new booking a moment before its guest count is saved (Anisah, 10 Nov – read as 0 and kept for 6 h) */
  const p = +(await soonPax(env, S).catch(() => '')) || 0;
  await hb.kvSet(k, { p, t: Date.now() });
  return p;
}
async function noiseSync(env, days, why) {
  const hb = book(env), s2 = await sb2(env), out = { made: 0, removed: 0, warned: 0 };
  for (const day of [...new Set(days)].filter((d) => /^\d{4}-\d\d-\d\d$/.test(d))) {
    const D = await sessDay(env, day), d0 = sgMs0(day + ' 00:00'), d1 = d0 + 86400e3, inDay = (x) => x.s >= d0 && x.s < d1;
    const want = [];
    for (const S of D.sessions) {
      if (S.sys || S.orphanExt || !NOISE[S.unit] || !inDay(S)) continue;
      const pax = await noisePax(env, hb, S);
      if (pax >= NOISE_PAX) want.push({ S, pax, unit: NOISE[S.unit], s: S.s, e: S.end });
    }
    const have = D.items.filter((x) => x.k === 'n' && NOISE_RE.test(x.name) && inDay(x)).map((x) => Object.assign({ src: (x.name.match(/src ([bn]\d+)/) || [])[1] || '' }, x));
    const keep = new Set();
    for (const w of want) {
      const same = have.find((x) => x.src === w.S.key && x.unit === w.unit && Math.abs(x.s - w.s) < 60e3 && Math.abs(x.e - w.e) < 60e3);
      if (same) { keep.add(same.id); continue; }
      /* already taken in the other room? the booking stands; tell staff (once for this exact clash) */
      const clash = D.items.filter((x) => x.unit === w.unit && !x.blk && (!x.sys || HOLD_RE.test(x.name)) && x.s < w.e - BUF * 60e3 && x.e - BUF * 60e3 > w.s);   /* real guests (and guests paying) in the room at the same time – cleaning time doesn't count; not mirror/noise blocks */
      const r = await s2('POST', '/admin/calendar-notes', { provider_id: w.unit, service_id: null, start_date_time: sgStr(w.s), end_date_time: sgStr(w.e), note_type_id: 1, note: noiseText(w.S, w.pax), mode: 'provider', time_blocked: true }).catch((e) => ({ err: String(e.message || e).slice(0, 120) }));
      if (r && r.id) { out.made++; keep.add(String(r.id)); }
      if (clash.length && !/^ZZTEST/.test(w.S.name)) {   /* the System check's test sessions never alert */
        const wk = 'nwarn:' + w.S.key + ':' + w.unit + ':' + w.s + ':' + w.e;
        if (!(await hb.kvGet(wk))) {
          await hb.kvSet(wk, Date.now()); out.warned++;
          const who = clash.map((x) => (x.k === 'b' ? (x.sys ? 'a system block' : x.name || 'a booking') : HOLD_RE.test(x.name) ? 'an online guest paying' : 'a note') + ' ' + clock12(x.s) + '–' + clock12(x.e)).slice(0, 3).join(', ');
          const span = sgDayName(w.s).replace(/,/g, '') + ', ' + clock12(w.s) + '–' + clock12(w.e - BUF * 60e3);
          const title = '🔊 NOISE RULE · ' + noiseRoom(w.unit).toUpperCase() + ' ALREADY BOOKED';
          const body = noiseRoom(w.S.unit) + ' has ' + w.pax + ' guests (' + noiseWho(w.S) + ') ' + span + ', but ' + noiseRoom(w.unit) + ' is already taken then: ' + who + '. Check the noise between the rooms.';
          await pushAll(env, 'booking', { title, body, tag: 'noise' + w.S.key, url: '/', ctx: { type: 'noise', unit: w.S.unit, room: noiseRoom(w.S.unit), s: w.s, e: w.e - BUF * 60e3, pax: String(w.pax), name: w.S.name || '', late: false } }).catch(() => null);
          await staffAlert(env, title + '\n' + body).catch(() => null);
        }
      }
    }
    for (const x of have) if (!keep.has(x.id)) { await s2('DELETE', '/admin/calendar-notes/' + x.id).catch((e) => { if (!/ 404:/.test(String(e.message || e))) throw e; }); out.removed++; }
  }
  if (out.made || out.removed || out.warned) console.log('[noise] ' + (why || '') + ' ' + JSON.stringify(out));
  return out;
}
/* a SimplyBook change: that booking's day (and the day it was on before, if it moved) */
async function noiseOnSb(env, bid, type) {
  const hb = book(env), b = await (await admin(env))('getBookingDetails', [bid]).catch(() => null);
  await hb.kvSet('npax:b' + bid, null);
  const days = [], prev = await hb.kvGet('nday:b' + bid);
  if (prev) days.push(prev);
  const s = b ? sgMs0(b.start_date_time || b.start_date) : 0;
  if (s) { days.push(sgDay(s)); await hb.kvSet('nday:b' + bid, type === 'cancel' ? null : sgDay(s)); }
  if (days.length) { const ag = (await hb.kvGet('noiseAgain')) || { days: [] }; await hb.kvSet('noiseAgain', { at: Date.now() + 3 * 60e3, days: [...new Set(ag.days.concat(days))].slice(-10) }); }   /* again in ~3–5 min: a brand-new booking can be missing from SimplyBook's list for a moment (10 Nov) */
  return days.length ? noiseSync(env, days, 'simplybook ' + type) : null;
}

/* ===== Vale ↔ Atlas mirror (owner, 11 Nov: moved here from Make [BACKEND] SYSTEM BLOCKS MIRROR ROOMS 6990225) =====
   Same as Make did: a guest booking in Vale makes a SYSTEM BLOCK booking in Atlas (client 2472) and the other way round
   (client 2476), with the booking's exact SimplyBook start and end (cleaning included). The block moves when the booking
   moves (and goes if it leaves Vale/Atlas), and is cancelled with it. Better than Make: any service (same kind – off-peak /
   peak / early bird – in the twin, else its off-peak service), and a failed block alerts the staff phones.
   kv mir:<booking> = { blk } (adopted from Make's blocks at switch-over: same room twin, same start and end).
   14 Nov (owner: "switch to notes … make them consistent … just use the time blocked notes from now onwards"): a NEW twin
   block is a time-blocked note in the twin – "SYSTEM BLOCK · TWIN · Vale is booked (Amanda) · removed automatically · src
   b<booking>" – like the noise rule, the hold while paying and the +h copies already are. kv mir:<booking> = { note }.
   Blocks that exist as bookings stay bookings until their guest booking is cancelled or moved by Round2 (a move re-makes
   the block, as a note). A note never fails for "room taken", so after making or moving one the twin is looked at: real
   guests there at the same time → a "needs a human" alert (what SimplyBook's refusal used to tell us). SimplyBook doesn't
   call us about notes: one deleted by hand is noticed by the System check (mirAdopt), not at once. */
const MIR_CLIENT = { 12: '2472', 5: '2476' };
function mirText(room, b, bid) {
  const who = String(b.client_name || b.client || '').replace(/[^\p{L}\p{N} .'-]/gu, ' ').replace(/\s+/g, ' ').trim().split(' ')[0].slice(0, 20);
  const t = (w) => 'SYSTEM BLOCK · TWIN · ' + room + ' is booked' + (w ? ' (' + w + ')' : '') + ' · removed automatically · src b' + bid;
  const full = t(who), odd = (x) => EXT_RE.test(x) || LATE_RE.test(x) || HOLD_RE.test(x) || NOISE_RE.test(x);   /* a name that reads like one of our own tags is left out */
  return odd(full) ? t('') : full;
}
const mirBody = (unit, st, en, text) => ({ provider_id: unit, service_id: null, start_date_time: st.slice(0, 19), end_date_time: en.slice(0, 19), note_type_id: 1, note: text, mode: 'provider', time_blocked: true });
/* real guests in the twin at the same time? (bookings and session notes; not system blocks, not day-long blocks) */
async function mirClash(env, bid, tw, st, en, room, twin, who) {
  try {
    const s = sgMs0(st), e = sgMs0(en), D = await sessDay0(env, sgDay(s));
    const hit = D.items.filter((x) => x.unit === tw && !x.blk && !x.sys && !(x.k === 'n' && x.ext) && !(x.k === 'b' && x.id === String(bid)) && x.s < e && x.e > s);   /* not the booking itself (SimplyBook's list can lag a moment after a room change) */
    if (!hit.length) return null;
    const what = hit.slice(0, 3).map((x) => (x.k === 'b' ? (x.name || 'a booking') : 'note: ' + String(x.name || '').slice(0, 30)) + ' ' + clock12(x.s) + '–' + clock12(x.e)).join(', ');
    await humanAlert(env, 'mirror-clash-' + bid, `${twin} is already taken – check`, `${room} is booked ${st.slice(0, 10)} ${clock12(s)}–${clock12(e)} (#${bid}, ${who || 'guest'}), but ${twin} already has guests then: ${what}. Vale and Atlas can't both be used – move one of them.`).catch(() => null);
    return what;
  } catch (e) { return null; }
}
function mirSvc(ev, from, to) {
  const A = SVC[ROOMS[from][1]] || {}, B = SVC[ROOMS[to][1]] || {}, kind = Object.keys(A).find((k) => A[k] === +ev);
  return B[kind || 'off'];
}
async function mirrorOnSb(env, bid, type, tries = 0) {
  const hb = book(env), rec = await hb.kvGet('mir:' + bid), a = await admin(env);
  if (!(await hb.lock('mirlock:' + bid, 60e3))) { if (tries < 3) { await new Promise((r) => setTimeout(r, 5000)); return mirrorOnSb(env, bid, type, tries + 1); } await humanAlert(env, 'mirror-' + bid, 'Vale/Atlas block not checked – look', `Booking #${bid} changed (${type}) but the twin block couldn’t be checked (busy 3 times). Check its twin room in SimplyBook, or System check › Moves and Vale/Atlas blocks.`).catch(() => null); return { busy: true }; }
  try {
    const drop = async (why) => {
      if (rec && rec.note) {   /* the twin block is a note: delete it (already gone = fine) */
        const ok = await (await sb2(env))('DELETE', '/admin/calendar-notes/' + rec.note).then(() => true).catch((e) => (/ 404:/.test(String(e.message || e)) ? true : String(e.message || e).slice(0, 120)));
        await hb.kvSet('mir:' + bid, null);
        if (ok !== true) await humanAlert(env, 'mirror-' + bid, 'Vale/Atlas block not removed', `Booking #${bid} ${why}, but its SYSTEM BLOCK note in the other room couldn't be deleted. Delete it by hand in SimplyBook. (${ok})`).catch(() => null);
        await mirLog(env, { bid, do: 'cancel', why, note: rec.note, ok: ok === true });
        return { cancelled: 'n' + rec.note, why };
      }
      if (!rec || !rec.blk) return { none: why };
      const ok = await a('cancelBooking', [rec.blk]).then(() => true).catch((e) => String(e.message || e).slice(0, 120));
      await hb.kvSet('mir:' + bid, null); await hb.kvSet('mirb:' + rec.blk, null);
      if (ok !== true && !/cancel/i.test(ok)) await humanAlert(env, 'mirror-' + bid, 'Vale/Atlas block not removed', `Booking #${bid} ${why}, but its SYSTEM BLOCK #${rec.blk} in the other room couldn't be cancelled. Cancel it by hand in SimplyBook. (${ok})`).catch(() => null);
      await mirLog(env, { bid, do: 'cancel', why, blk: rec.blk, ok: ok === true });
      return { cancelled: rec.blk, why };
    };
    if (type === 'cancel') {
      const owner = await hb.kvGet('mirb:' + bid);   /* someone cancelled a block itself: forget it (Make did the same, no re-block) */
      if (owner) { await hb.kvSet('mir:' + owner, null); await hb.kvSet('mirb:' + bid, null); await mirLog(env, { bid: owner, do: 'block cancelled by hand', blk: bid }); return { forgot: bid }; }
      return drop('was cancelled');
    }
    const b = await a('getBookingDetails', [bid]).catch(() => null);
    if (!b || !b.unit_id) return { noBooking: true };
    if (SYS_CLIENTS.includes(String(b.client_id)) || SYS_RE.test(String(b.client_name || ''))) return { skipped: 'block' };
    if (String(b.is_confirm) === '0' && /cancel/i.test(String(b.status || ''))) return drop('was cancelled');
    const unit = +b.unit_id, tw = MIRROR[unit];
    if (!tw) return drop('left Vale/Atlas');
    const st = String(b.start_date_time || ''), en = String(b.end_date_time || '');
    if (!/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(st) || !/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(en)) return { badTimes: true };
    const fields = {}; for (const x of [].concat(b.additional_fields || [])) if (x && x.field_name) fields[x.field_name] = '1';
    const args = [mirSvc(b.event_id, unit, tw), tw, MIR_CLIENT[tw], st.slice(0, 10), st.slice(11, 19), en.slice(0, 10), en.slice(11, 19), 0, fields];
    const room = ROOMS[unit][0], twin = ROOMS[tw][0], when = `${st.slice(0, 10)} ${st.slice(11, 16)}–${en.slice(11, 16)}`;
    if (rec && rec.note) {   /* a note block follows its booking: same note, new room / time (deleted by hand meanwhile → a new one) */
      if (rec.s === st && rec.e === en && rec.u === tw) return { same: 'n' + rec.note };
      const s2 = await sb2(env), text = mirText(room, b, bid);
      let nid = rec.note, ok = await s2('PUT', '/admin/calendar-notes/' + rec.note, mirBody(tw, st, en, text)).then(() => true).catch((e) => String(e.message || e).slice(0, 120));
      if (ok !== true && / 404:/.test(ok)) { const r = await s2('POST', '/admin/calendar-notes', mirBody(tw, st, en, text)).catch((e) => ({ err: String(e.message || e).slice(0, 120) })); if (r && r.id) { nid = String(r.id); ok = true; } else ok = (r && r.err) || 'no answer'; }
      if (ok === true) { await hb.kvSet('mir:' + bid, { note: nid, s: st, e: en, u: tw }); const clash = await mirClash(env, bid, tw, st, en, room, twin, b.client_name); await mirLog(env, { bid, do: 'move', note: nid, room, when, ok: true, clash: clash || undefined }); return { moved: 'n' + nid, clash: clash || undefined }; }
      await mirLog(env, { bid, do: 'move', note: rec.note, room, when, ok: false, err: ok });
      await humanAlert(env, 'mirror-' + bid, `${twin} not blocked – check`, `${room} booking #${bid} (${b.client_name || 'guest'}) moved to ${when}, but its SYSTEM BLOCK note in ${twin} couldn't follow. Move or add the block in ${twin} by hand. (${ok})`).catch(() => null);
      return { error: ok };
    }
    if (rec && rec.blk) {
      if (rec.s === st && rec.e === en && rec.u === tw) return { same: rec.blk };
      const ok = await a('editBook', [rec.blk, ...args]).then(() => true).catch((e) => String(e.message || e).slice(0, 120));
      if (ok === true) { await hb.kvSet('mir:' + bid, { blk: rec.blk, s: st, e: en, u: tw }); await mirLog(env, { bid, do: 'move', blk: rec.blk, room, when, ok: true }); return { moved: rec.blk }; }
      await mirLog(env, { bid, do: 'move', blk: rec.blk, room, when, ok: false, err: ok });
      await humanAlert(env, 'mirror-' + bid, `${twin} not blocked – check`, `${room} booking #${bid} (${b.client_name || 'guest'}) moved to ${when}, but its SYSTEM BLOCK in ${twin} (#${rec.blk}) couldn't follow. Move or add the block in ${twin} by hand. (${ok})`).catch(() => null);
      return { error: ok };
    }
    /* a new twin block = a time-blocked note (14 Nov); `args` (the booking way) is only used for blocks that already are bookings */
    const r = await (await sb2(env))('POST', '/admin/calendar-notes', mirBody(tw, st, en, mirText(room, b, bid))).catch((e) => ({ err: String(e.message || e).slice(0, 120) }));
    if (r && r.id) { await hb.kvSet('mir:' + bid, { note: String(r.id), s: st, e: en, u: tw }); const clash = await mirClash(env, bid, tw, st, en, room, twin, b.client_name); await mirLog(env, { bid, do: 'block', note: String(r.id), room, when, ok: true, clash: clash || undefined }); return { blocked: 'n' + r.id, clash: clash || undefined }; }
    await mirLog(env, { bid, do: 'block', room, when, ok: false, err: r && r.err });
    await humanAlert(env, 'mirror-' + bid, `${twin} not blocked – check`, `${room} was booked for ${when} (#${bid}, ${b.client_name || 'guest'}), but ${twin} couldn't be blocked at the same time – someone could book ${twin} then. Block ${twin} by hand in SimplyBook. (${(r && r.err) || 'no answer'})`).catch(() => null);
    return { error: r && r.err };
  } finally { await hb.kvSet('mirlock:' + bid, 0); }
}
async function mirLog(env, x) { const hb = book(env), L = (await hb.kvGet('mirlog')) || []; L.unshift(Object.assign({ t: Date.now() }, x)); await hb.kvSet('mirlog', L.slice(0, 60)); }
/* switch-over: link every upcoming Vale/Atlas guest booking to the SYSTEM BLOCK Make made for it (twin room, same start and
   end). Nothing in SimplyBook changes. Bookings with no block are listed (and, with fix=1, blocked now). */
async function mirAdopt(env, fix) {
  const a = await admin(env), hb = book(env), from = sgDay(Date.now() - 86400e3), to = addDays(from, 120);
  const L = Object.values((await a('getBookings', [{ booking_type: 'non_cancelled', date_from: from, date_to: to }])) || {});
  const blocks = L.filter((x) => SYS_CLIENTS.includes(String(x.client_id)) && MIRROR[+x.unit_id]), used = new Set(), out = { linked: 0, already: 0, notes: 0, missing: [], fixed: [], spareBlocks: [] };
  /* twin blocks that are notes (since 14 Nov): the note must still be there, in the twin, at the booking's times – SimplyBook
     doesn't tell us when someone deletes a note by hand. If the notes can't be read, they are taken on trust. */
  let NT = null; try { NT = await notesRange(await sb2(env), from, to); } catch (e) {}
  for (const x of L) {
    if (SYS_CLIENTS.includes(String(x.client_id)) || !MIRROR[+x.unit_id]) continue;
    const st = String(x.start_date || x.start_date_time || ''), en = String(x.end_date || x.end_date_time || ''), tw = MIRROR[+x.unit_id];
    const have = await hb.kvGet('mir:' + x.id); if (have && have.blk) { used.add(String(have.blk)); out.already++; continue; }
    if (have && have.note) {
      const n = NT && NT.find((y) => String(y.id) === String(have.note));
      if (!NT || (n && n.time_blocked && +n.provider_id === tw && sgMs0(n.start_date_time) === sgMs0(st) && sgMs0(n.end_date_time) === sgMs0(en))) { out.already++; out.notes++; continue; }
      if (fix) await hb.kvSet('mir:' + x.id, null);   /* gone or out of place: forgotten, so the fix below makes a fresh one */
    }
    const m = blocks.find((y) => +y.unit_id === tw && !used.has(String(y.id)) && String(y.start_date || y.start_date_time) === st && String(y.end_date || y.end_date_time) === en);
    if (m) { used.add(String(m.id)); await hb.kvSet('mir:' + x.id, { blk: String(m.id), s: st, e: en, u: tw }); await hb.kvSet('mirb:' + m.id, String(x.id)); out.linked++; continue; }
    out.missing.push({ bid: x.id, room: ROOMS[+x.unit_id][0], when: st.slice(0, 16), name: x.client || x.client_name || '' });
    if (fix) out.fixed.push(Object.assign({ bid: x.id }, await mirrorOnSb(env, String(x.id), 'create').catch((e) => ({ error: String(e.message || e).slice(0, 80) }))));
  }
  for (const y of blocks) if (!used.has(String(y.id)) && !(await hb.kvGet('mirb:' + y.id))) out.spareBlocks.push({ blk: y.id, room: ROOMS[+y.unit_id][0], when: String(y.start_date || y.start_date_time).slice(0, 16) });
  return out;
}

/* ===== GitHub through the engine (owner, 2 Nov) =====
   TV setup (Events, Rooms, Sounds, TV settings) and the menu editor used a personal GitHub key on each phone. Now they
   send the staff code here and the engine uses ONE GitHub key kept in Cloudflare (secret GH_TOKEN: fine-grained, only
   round2-tv-launcher + round2sg-home, Contents read & write). Locked down: staff code, rate limit, only these two
   projects, only files (contents), releases and build runs, only GET / PUT / DELETE. */
const GH_OK = /^\/repos\/donttelldadyet-prog\/(round2-tv-launcher|round2sg-home)(\/(contents(\/[^?#]*)?|releases(\/[^?#]*)?|actions\/runs))?(\?[^#]*)?$/;
async function ghProxy(env, req) {
  let b = null; try { b = await req.json(); } catch (e) {}
  if (!b) return J({ message: 'Bad request.' }, 400);
  const who = req.headers.get('cf-connecting-ip') || 'x';
  if (!(await book(env).gmRate(who + ':gh', 300))) return J({ message: 'Too many tries. Wait a few minutes and try again.' }, 429);
  if (!env.GM_STAFF || b.staff !== env.GM_STAFF) return J({ message: 'Wrong staff code.' }, 401);
  if (!env.GH_TOKEN) return J({ message: 'The GitHub key isn’t in Cloudflare yet (GH_TOKEN).', noKey: true }, 503);
  const m = String(b.method || 'GET').toUpperCase(), path = String(b.path || '');
  if (!['GET', 'PUT', 'DELETE'].includes(m) || !GH_OK.test(path) || /\.\./.test(path)) return J({ message: 'Not allowed.' }, 403);
  if (m !== 'GET' && !/\/contents\//.test(path)) return J({ message: 'Not allowed.' }, 403);   /* only files can be changed; releases and runs are read-only */
  const h = { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'round2-book' };
  if (b.body) h['Content-Type'] = 'application/json';
  const r = await fetch('https://api.github.com' + path, { method: m, headers: h, body: b.body ? JSON.stringify(b.body) : undefined });
  await ghSeen(env, r).catch(() => null);
  return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
}

/* ===== Room PS4s (13 Nov 2026) – check-ins from the Round2 PS4 helper (round2-tv-launcher ps4/, branch ps4-helper) =====
   Each PS4 POSTs /ps4/in every ~15 min with header x-r2-ps4 = secret PS4_KEY (the PS4 keeps it in /data/round2/key.txt).
   A PS4 is known by its console ID; the room is set once by staff (gm ps4map) because profile names are characters
   (Valentine = Vale). The engine keeps each PS4's latest report (kv ps4:<id>), adds the minutes each game was played to the
   shop night's tally (kv ps4play:<night>, engine clock – the PS4 clocks have been wrong for long stretches) and answers
   with the engine time. Nothing on a PS4 is changed from here yet. /ps4/games = the games list for the website: what the
   PS4s report per room type + the lobby disc games (kv ps4discs) + display names (kv ps4names). */
const PS4_TIER = { vale: 'n', kaeden: 'n', scarlett: 'n', kai: 'd', bella: 'd', atlas: 'd', max: 'v' };
const ps4Id = (x) => String(x || '').toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 32);
async function ps4In(env, req) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r = {}; try { r = JSON.parse(await req.text()); } catch (e) { return J({ error: 'bad json' }, 400); }
  const id = ps4Id(r.id); if (id.length < 16) return J({ error: 'no console id' }, 400);
  const now = Date.now(), { h: hb } = await hbSnap(book(env), ['ps4map', 'ps4:' + id, 'ps4cmd:' + id, 'ps4ids', 'ps4play:' + sgDay(now - SHADOW_TILL * 60e3)]);
  const map = (await hb.kvGet('ps4map')) || {}, room = map[id] || null;
  const prev = await hb.kvGet('ps4:' + id);
  r.games = Array.isArray(r.games) ? r.games.slice(0, 400) : prev && prev.games || [];   /* the helper sends games only when they change */
  const rep = Object.assign({}, r, { id, room, t: now, ip: req.headers.get('cf-connecting-ip') || '' });
  await hb.kvSet('ps4:' + id, rep);
  /* 27 Nov 3:34am (owner: "is it normal that ready aliff bozz + karen bozz shows up at the first tile in the ps4 tile after a clean
     slate"): a room reset that STARTS while a crew is loaded wipes their profiles, so it ends that crew's room session – the tile goes
     back to the plain QR screen and the phone asks them to load again. One extra storage call, only when a reset starts. */
  { const pc = (prev && prev.clean) || {}, nc = r.clean || {}, RK = ['reset', 'clean', 'purge'];
    if (RK.includes(nc.kind) && (pc.kind !== nc.kind || (pc.state === 'done' && nc.state !== 'done'))) {
      const K3 = await hb.kvMany(['memplay:' + id, 'tiletok:' + id], []), mp = K3['memplay:' + id], tk3 = K3['tiletok:' + id], w3 = [];
      if (mp && !mp.out && now - mp.at > 120e3) { mp.out = now; mp.outWhy = 'room reset (' + nc.kind + ')'; w3.push(['memplay:' + id, mp]); }   /* a Load pressed in the last 2 min is newer than this reset */
      if (tk3 && tk3.scan && now - tk3.scan.at > 120e3) { tk3.scan = null; w3.push(['tiletok:' + id, tk3]); }
      if (w3.length) { await hb.kvMany([], w3); TILE_MEMO.delete(id); } } }
  const uc = await hb.kvGet('ps4cmd:' + id);   /* an update: did the new version arrive, or was it rolled back? */
  if (uc && uc.do === 'update' && (uc.state === 'taken' || uc.state === 'done')) {
    if (r.v === uc.v) { uc.state = 'updated'; uc.doneAt = now; await hb.kvSet('ps4cmd:' + id, uc); }
    else if (r.rolled && String(r.rolled).includes(' ' + uc.v + ':')) { uc.state = 'rolledback'; uc.doneAt = now; uc.res = { why: String(r.rolled).slice(0, 120) }; await hb.kvSet('ps4cmd:' + id, uc); }
  }
  const ids = (await hb.kvGet('ps4ids')) || []; if (!ids.includes(id)) { ids.push(id); await hb.kvSet('ps4ids', ids.slice(-40)); }
  /* 17 Nov (helper 1.1.56): a reset countdown kept waiting because buttons are still being pressed 10+ min past the reset time
     → one staff alert per countdown (phones, never Telegram) */
  if (room && r.countdown && +r.countdown.play >= 600) {
    const ak = 'ps4playAlert:' + id;
    if ((await hb.kvGet(ak)) !== String(r.countdown.lab)) { await hb.kvSet(ak, String(r.countdown.lab));
      await humanAlert(env, 'ps4play-' + room + '-' + r.countdown.lab, 'Guests still playing after their session', `${room}: the PS4 reset is waiting – buttons still being pressed ${Math.round(+r.countdown.play / 60)} min after the reset time. Extension? Add it in the control centre (the reset then stops by itself), or ask them to wrap up. PS4s › Stop reset also works.`).catch(() => null); }
  }
  /* play time: the helper counts minutes per title since its last check-in (it looks every minute) */
  if (room && r.played && typeof r.played === 'object') {
    const night = sgDay(now - SHADOW_TILL * 60e3), k = 'ps4play:' + night, P = (await hb.kvGet(k)) || {};
    for (const tid in r.played) { const m = Math.max(0, Math.min(30, +r.played[tid] || 0)); if (!m || !/^[A-Z]{4}\d{5}$/.test(tid)) continue; P[room] = P[room] || {}; P[room][tid] = (P[room][tid] || 0) + m; }
    await hb.kvSet(k, P);
  }
  return J({ ok: true, now, room });
}
async function ps4Games(env) {
  const hb = book(env), ids = (await hb.kvGet('ps4ids')) || [], names = (await hb.kvGet('ps4names')) || {}, discs = (await hb.kvGet('ps4discs')) || [];
  const map = (await hb.kvGet('ps4map')) || {};   /* the room comes from the map (a link set by staff works at once, not at the next check-in) */
  const out = {};   /* title id → { t: name, tiers: 'ndv', rooms: [...] } */
  for (const id of ids) {
    const rep = await hb.kvGet('ps4:' + id); if (!rep) continue;
    rep.room = map[id] || null; if (!rep.room) continue;
    for (const g of rep.games || []) {
      if (!g || !/^CUSA\d{5}$/.test(g.id) || g.cat === 'gde' || names[g.id] === '-') continue;   /* gde = apps like PS Vue; '-' = hidden by staff */
      const o = out[g.id] || (out[g.id] = { id: g.id, t: names[g.id] || g.t || g.id, tiers: '', rooms: [] });
      const tier = PS4_TIER[rep.room] || ''; if (tier && !o.tiers.includes(tier)) o.tiers += tier;
      if (!o.rooms.includes(rep.room)) o.rooms.push(rep.room);
    }
  }
  for (const d of discs) if (d && d.t) out['disc:' + d.t] = { t: d.t, tiers: d.tiers || 'ndv', rooms: [], disc: true, p: d.p || '' };
  const list = Object.values(out).sort((a, b) => a.t.localeCompare(b.t));
  return new Response(JSON.stringify({ ok: true, at: Date.now(), games: list }), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } });
}
/* Staff commands for a PS4 (13 Nov, owner: "one-tap clean-up"). The helper asks /ps4/cmd every minute; one command waits per
   PS4 in kv ps4cmd:<id> { cid, do, at, by, state: sent → taken → done | failed | refused | expired, res }. Clean-up deletes the
   stuck update downloads (never PS Vue's) and guests' screenshots/clips – only when the room has no guest session now (its own guests – not
   the twin's SYSTEM BLOCK) or within 15 minutes, checked when staff press the button AND again when the PS4 picks it up; the PS4 itself also refuses
   while a game is open. */
const PS4_GAP = 15;
/* a real guest session in this room (13 Nov, owner): only the room's OWN guests count. Vale and Atlas are separate rooms (Atlas
   is upstairs) – their twin SYSTEM BLOCK *bookings* (the mirror blocks the other room's sale) are not guests, nor noise blocks /
   other SYSTEM BLOCK notes, nor long "room blocked" notes (Kaeden renovation). Used by PS4 jobs and the TVs' Update now. */
const realGuests = (S, unit) => S.unit === unit && !S.sys && !(S.e0 - S.s > 12 * 3600e3);
async function roomBusy(env, unit, gap) {
  const now = Date.now(), night = sgDay(now - SHADOW_TILL * 60e3);
  for (const d of [night, addDays(night, 1)]) for (const S of (await sessDay(env, d)).sessions)
    if (realGuests(S, unit) && S.s - gap * 60e3 <= now && now < S.guestEnd) return S;
  return null;
}
/* ===== PS4 SESSION RESET (owner 17 Nov 10:15pm: "tomorrow's clean slate after each session" + a log in the PS4 tab;
   10:48pm: not while guests are still playing / waiting for an extension – reset at a set time after the guest end, and
   double-check with SimplyBook that the room is really clear right before it runs).
   - The 10-minute "now" tick (it shares the one read of tonight's calendar with Auto wrap-up – no extra SimplyBook requests)
     writes the PLAN: for each REAL guest session (twin/noise/online-hold SYSTEM BLOCKs and long "room blocked" notes don't
     count) tonight, reset time = guest end + N min (kv ps4resetAuto.after, default 10). It also logs rooms whose PS4 is
     asleep/off/too old, and marks a reset that never went as "missed".
   - The PS4 itself asks every minute (ps4Cmd). Once its room's reset time has come: a LIVE look at SimplyBook (≈4 requests,
     at most every 2 min per PS4) – any real guest in the room now (an extension added since, the next guest already in)
     = not yet; else it gets "/_reset.<room>-<hhmm>" (close the game, sign out spares, internal-first clean, profiles back to
     main + Player 1-4 – see the helper). Tried until 35 min after the reset time, then "missed".
   Switch: kv ps4resetAuto = { on, from, after } (control centre). Log: kv ps4resetLog (last 40), shown in the PS4 tab. */
const PS4_RESET_MIN = '1.1.55', PS4_RESET_STAFF = '1.1.53';   /* automatic = countdown + final check (1.1.55); staff button = 1.1.53+ */
const ps4ResetOn = (A, now) => !!(A && A.on && !(A.from && now < A.from));
async function ps4ResetRun(env) {
  const hb = book(env), now = Date.now(), A = await hb.kvGet('ps4resetAuto');
  /* Booking keep-awake v2 (owner 19 Nov 2:10pm): a PS4 that is on stays awake from 2 h before a real guest session until 15 min
     after its guest end (auto reset at +7 min has time to finish). Next booking > 2 h away or none left → the PS4's own
     power-save rules (cap, so a 6-hour gap isn't spent awake). Back-to-back sessions < 2 h apart overlap, so it stays on.
     Written here every 10 min from the same calendar read (no extra SimplyBook requests); each check-in reads it in its one kvMany. */
  try {
    const n0 = sgDay(now - SHADOW_TILL * 60e3), aw = {}, BEFORE = 120 * 60e3, AFTER = 15 * 60e3;
    for (const d of [n0, addDays(n0, 1)]) for (const S of (await sessDay(env, d)).sessions) {
      const room = GM_ROOM[S.unit];
      if (room && realGuests(S, S.unit) && !S.orphanExt && S.guestEnd + AFTER > now && S.s - BEFORE < now + 18 * 3600e3) (aw[room] = aw[room] || []).push([S.s - BEFORE, S.guestEnd + AFTER]);
    }
    if (JSON.stringify((await hb.kvGet('ps4awake')) || {}) !== JSON.stringify(aw)) await hb.kvSet('ps4awake', aw);
  } catch (e) {}
  if (!ps4ResetOn(A, now)) return { off: true };
  const after = Math.min(30, Math.max(2, +A.after || 10)), night = sgDay(now - SHADOW_TILL * 60e3), plan = [];
  for (const d of [night, addDays(night, 1)]) for (const S of (await sessDay(env, d)).sessions)
    if (realGuests(S, S.unit) && !S.orphanExt && S.guestEnd > now - 60 * 60e3 && S.guestEnd < now + 18 * 3600e3
      && (A.only !== 'eb' || ((S.s + 8 * 3600e3) % 86400e3) / 60e3 === EB_START)
      && (!Array.isArray(A.rooms) || !A.rooms.length || A.rooms.includes(GM_ROOM[S.unit]))) plan.push(   /* owner 18 Nov 7:51pm: rooms = only these rooms (empty = all) */   /* owner 11:38pm: test run on the early-bird (11:00) sessions only */{ room: GM_ROOM[S.unit], unit: S.unit, end: S.guestEnd, at: S.guestEnd + after * 60e3 });
  plan.sort((a, b) => a.at - b.at);
  const K = await hb.kvMany(['ps4resetPlan', 'ps4resetLog', 'ps4map'], []), map0 = K.ps4map || {}, byRoom = {};
  for (const id in map0) byRoom[map0[id]] = id;
  if (JSON.stringify(K.ps4resetPlan || []) !== JSON.stringify(plan)) await hb.kvSet('ps4resetPlan', plan);
  const log = K.ps4resetLog || [], due = plan.filter((x) => x.at <= now && byRoom[x.room] && !log.some((l) => l.room === x.room && l.end === x.end && l.state !== 'waiting'));
  if (!due.length) return { plan: plan.length };
  const R = await hb.kvMany(due.flatMap((x) => ['ps4:' + byRoom[x.room], 'ps4poll:' + byRoom[x.room]]), []);
  let ch = 0;
  for (const x of due) {
    const id = byRoom[x.room], rep = R['ps4:' + id], poll = R['ps4poll:' + id] || 0;
    const why = !rep || now - poll > 10 * 60e3 ? 'PS4 not answering (off / rest mode / not jailbroken)' : ps4Newer(PS4_RESET_MIN, rep.v) ? 'helper ' + rep.v + ' too old (needs ' + PS4_RESET_MIN + ')' : '';
    const late = now >= x.at + 35 * 60e3;
    if (!why && !late) continue;   /* the PS4 asks for it itself within a minute */
    ch += ps4ResetNote(log, x, late ? 'missed' : 'waiting', why || 'the PS4 never picked it up', '', now);
  }
  if (ch) await hb.kvSet('ps4resetLog', log.slice(0, 40));
  return { plan: plan.length, due: due.length };
}
function ps4ResetNote(log, x, state, why, cid, now) {
  const e = { t: now, room: x.room, end: x.end, state, why: String(why || '').slice(0, 140), cid: cid || '' };
  const i = log.findIndex((l) => l.room === x.room && l.end === x.end);
  if (i >= 0) { if (log[i].state === state && log[i].why === e.why) return 0; log[i] = e; } else log.unshift(e);
  return 1;
}
async function ps4ResetDue(env, hb, id, room, now) {   /* the PS4's own minute: is its room's reset due? (ps4Cmd, hbSnap keys) */
  const A = await hb.kvGet('ps4resetAuto'); if (!ps4ResetOn(A, now)) return null;
  const plan = (await hb.kvGet('ps4resetPlan')) || [], log = (await hb.kvGet('ps4resetLog')) || [];
  /* 11:16pm: a countdown is running on the PS4 (sent up to 5 min before the reset time) – an extension added since stops it */
  const cd = plan.find((x) => x.room === room && now < x.at + 65 * 60e3 && log.some((l) => l.room === room && l.end === x.end && l.state === 'sent' && l.t > x.at - 6 * 60e3));   /* 1.1.56: guests still pressing buttons keep it waiting up to 60 min */
  const due = plan.filter((x) => x.room === room && now >= Math.max(x.end, x.at - 5 * 60e3) && now < x.at + 35 * 60e3 && !log.some((l) => l.room === room && l.end === x.end && l.state !== 'waiting'));
  if (!cd && !due.length) return null;
  const rep = await hb.kvGet('ps4:' + id);
  if (!rep || ps4Newer(PS4_RESET_MIN, rep.v)) return null;   /* the 10-minute tick logs why */
  /* dynamic (owner 11:31pm "don't make it a rudimentary check system"): every 2 min in the first 6 min of a countdown (the
     usual 5-min run), every 10 min after that – by then guests pressing buttons are what holds the reset, and an extension
     made in the control centre stops it at once (ps4ResetPoke) */
  const sentL = cd && log.find((l) => l.room === room && l.end === cd.end && l.state === 'sent');
  if (now - ((await hb.kvGet('ps4resetChk:' + id)) || 0) < (sentL && now - sentL.t > 6 * 60e3 ? 10 : 2) * 60e3) return null;
  await hb.kvSet('ps4resetChk:' + id, now);
  const x = cd || due[due.length - 1];
  /* double check, live from SimplyBook: a real guest in the room right now (extended, or the next guest already in)? */
  const busy = await roomBusy(env, x.unit, 0);
  const inUse = busy ? 'room still in use until ' + clock12(busy.guestEnd) + (busy.guestEnd > x.end ? ' (extended)' : ' (next guest)') + ' – live SimplyBook check' : '';
  if (cd) {
    if (!busy) return null;   /* countdown carries on; the PS4 asks once more 20 s before the end (/ps4/resetok) */
    const c = { cid: 'r' + now.toString(36), do: 'look', p: '/_reset.cancel', at: now, takenAt: now, by: 'auto: ' + inUse.slice(0, 30), state: 'taken' };
    await hb.kvSet('ps4cmd:' + id, c); ps4ResetNote(log, x, 'held', 'countdown stopped – ' + inUse, c.cid, now); await hb.kvSet('ps4resetLog', log.slice(0, 40));
    return c;
  }
  if (busy) { if (ps4ResetNote(log, x, 'waiting', inUse, '', now)) await hb.kvSet('ps4resetLog', log.slice(0, 40)); return null; }
  const hm = new Date(x.end + 8 * 3600e3).toISOString().slice(11, 16).replace(':', ''), w = Math.max(0, Math.min(300, Math.round((x.at - now) / 1000)));
  const c = { cid: 'r' + now.toString(36), do: 'look', p: '/_reset.' + room + '-' + hm + (w >= 15 ? '.w' + w : ''), at: now, takenAt: now, by: 'auto: session ended ' + clock12(x.end), state: 'taken' };
  await hb.kvSet('ps4cmd:' + id, c);
  ps4ResetNote(log, x, 'sent', (w >= 15 ? 'countdown started (' + Math.round(w / 60) + ' min, pop-ups on the PS4)' : 'reset sent') + ' ' + Math.round((now - x.end) / 60e3) + ' min after the guest end – room confirmed clear (live SimplyBook check)', c.cid, now);
  await hb.kvSet('ps4resetLog', log.slice(0, 40));
  return c;
}
/* an extension / late session made in the control centre: a reset countdown running in that room stops at once
   (one live look per room with a countdown – usually none) */
async function ps4ResetPoke(env, hb, why) {
  const now = Date.now(), K = await hb.kvMany(['ps4resetLog', 'ps4resetPlan', 'ps4map'], []), log = K.ps4resetLog || [], plan = K.ps4resetPlan || [];
  const live = plan.filter((x) => log.some((l) => l.room === x.room && l.end === x.end && l.state === 'sent' && now - l.t < 70 * 60e3));
  if (!live.length) return 0;
  const byRoom = {}; for (const id in (K.ps4map || {})) byRoom[K.ps4map[id]] = id;
  let ch = 0;
  for (const x of live) {
    const id = byRoom[x.room]; if (!id) continue;
    const busy = await roomBusy(env, x.unit, 0).catch(() => null); if (!busy) continue;
    const c = { cid: 'r' + now.toString(36) + ch, do: 'look', p: '/_reset.cancel', at: now, by: 'auto: ' + why, state: 'sent', nobusy: true };
    await hb.kvSet('ps4cmd:' + id, c); ch += ps4ResetNote(log, x, 'held', 'countdown stopped – ' + why + ' (room in use until ' + clock12(busy.guestEnd) + ')', c.cid, now);
  }
  if (ch) await hb.kvSet('ps4resetLog', log.slice(0, 40));
  return ch;
}
/* 11:16pm: the PS4 asks 20 s before its countdown ends – LIVE SimplyBook: still in use / switched off / can't tell = hold */
async function ps4ResetOk(env, req) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r = {}; try { r = JSON.parse(await req.text()); } catch (e) {}
  const id = ps4Id(r.id), hb = book(env), now = Date.now();
  const K = await hb.kvMany(['ps4map', 'ps4resetAuto', 'ps4resetLog', 'ps4resetPlan'], []), room = (K.ps4map || {})[id];
  const unit = +(Object.keys(GM_ROOM).find((u) => GM_ROOM[u] === room) || 0);
  if (!room || !unit) return J({ hold: 'this PS4 is not linked to a room' });
  const log = K.ps4resetLog || [], x = (K.ps4resetPlan || []).filter((p) => p.room === room && p.at - 6 * 60e3 <= now && now < p.at + 5 * 60e3).pop();
  const hold = async (why) => { if (x && ps4ResetNote(log, x, 'held', 'countdown stopped at the last check – ' + why, '', now)) await hb.kvSet('ps4resetLog', log.slice(0, 40)); return J({ hold: why }); };
  const test = /^[a-z]+-test$/.test(String(r.lab || ''));   /* owner 18 Nov 7:24pm: a staff-sent TEST countdown (/_reset.<room>-test.w…) may reset with the switch off – still only if SimplyBook says the room is free */
  if (!test && !ps4ResetOn(K.ps4resetAuto, now)) return hold('automatic reset is switched off');
  const RA = K.ps4resetAuto || {};
  if (!test && Array.isArray(RA.rooms) && RA.rooms.length && !RA.rooms.includes(room)) return hold('automatic reset is on for ' + RA.rooms.join(', ') + ' only');
  let busy; try { busy = await roomBusy(env, unit, 0); } catch (e) { return hold('could not check SimplyBook'); }
  if (busy) return hold('room in use until ' + clock12(busy.guestEnd) + (x && busy.guestEnd > x.end ? ' (extended)' : ''));
  return J({ ok: true });
}
/* ===== PKG INSTALLS (owner 20 Nov 10:38pm: games / patches / DLC from a folder or the external HD on his laptop, to single rooms
   or tiers, uninstall, same version everywhere). The laptop runs "Round2 PKG server" (round2-tv-launcher tools/pkg-server); the
   control centre (PS4 games page, on that laptop) reads its list and queues jobs here: kv pkgq:<ps4 id> = [{ jid, op install|rm,
   spec (the helper's look path), title, name, cat gd|gp|ac, tid, ver, mb, state queued|sent|running|done|failed, at, by, rest }].
   The PS4's own minute poll (ps4Cmd) hands out ONE job at a time – only with the room free for the next 60 min (ps4Busy) and at
   most every 3 min per PS4 (that check reads the calendar). No extra Durable Object call per poll: pkgq + ps4look are in the
   poll's one snapshot. When a PS4's queue is through: /_pkgdone (the add-on logs the main profile out), then /_rest if asked. */
const PKG_GAP = 60;
async function ps4PkgNext(env, hb, id, room, now) {
  const q = (await hb.kvGet('pkgq:' + id)) || []; if (!q.length) return null;
  const rep = (await hb.kvGet('ps4:' + id)) || {}, lk = await hb.kvGet('ps4look:' + id), last = String((rep.pkg && rep.pkg.last) || '');
  let changed = false;
  for (const j of q) {
    if (j.state !== 'sent' && j.state !== 'running') continue;
    const res = lk && lk.at >= (j.sentAt || 0) - 5e3 && lk.list ? lk.list : null;
    if (res && (res['pkgjob/refused'] || res['pkgjob/error'] || res['pkgrm/refused'] || res['pkgrm/error'])) {
      const why = String(res['pkgjob/refused'] || res['pkgjob/error'] || res['pkgrm/refused'] || res['pkgrm/error']).replace(/^- /, '');
      if (/not safe now|another download/.test(why) && (j.tries || 0) < 500) {   /* a game open / busy: keep waiting (tried again every 3 min) */ j.state = 'queued'; j.tries = (j.tries || 0) + 1; j.why = why; }
      else { j.state = 'failed'; j.why = why; j.end = now; }
      changed = true; continue; }
    if (j.op === 'rm' && res && res['pkgrm/result']) { j.state = 'done'; j.why = String(res['pkgrm/result']); j.end = now; changed = true; continue; }
    if (last.startsWith(j.jid + ' finished')) { j.state = 'done'; j.why = last; j.end = now; changed = true; }
    else if (last.startsWith(j.jid + ' FAILED')) { j.state = 'failed'; j.why = last; j.end = now; changed = true; }
    else if (last.startsWith(j.jid) && j.state === 'sent') { j.state = 'running'; changed = true; }
    else if (j.state === 'sent' && now - (j.sentAt || 0) > 15 * 60e3) { j.state = 'failed'; j.why = 'the PS4 never started it'; j.end = now; changed = true; }
    else if (j.state === 'running' && !last && !(rep.pkg && rep.pkg.on) && now - (j.sentAt || 0) > 10 * 60e3) { j.state = 'failed'; j.why = 'the PS4 restarted during it – check the PS4 or send it again'; j.end = now; changed = true; }   /* 21 Nov 2:35am: a restart left a finished job 'running' and blocked the queue */
    else if (j.state === 'running' && last && !last.startsWith(j.jid)) { j.state = 'failed'; j.why = 'stopped (the PS4 is on another download now)'; j.end = now; changed = true; }   /* the helper runs one download at a time */
    if (j.state === 'running' && last.startsWith(j.jid)) j.prog = last;
  }
  const keep = q.filter((j) => !(j.end && now - j.end > 2 * 86400e3));
  const save = async () => { if (changed || keep.length !== q.length) await hb.kvSet('pkgq:' + id, keep); };
  if (keep.some((j) => j.state === 'sent' || j.state === 'running')) { await save(); return null; }
  const next = keep.find((j) => j.state === 'queued');
  const mk = (p, by) => { const c = { cid: 'k' + now.toString(36), do: 'look', p, at: now, takenAt: now, by, state: 'taken' }; return c; };
  if (!next) {   /* queue through: log the main profile out (if the helper signed it in), then rest if asked */
    const fin = keep.filter((j) => j.end && !j.closed);
    if (!fin.length) { await save(); return null; }
    const rest = fin.some((j) => j.rest) && !keep.some((j) => j.restSent);
    let c;
    if (!keep.some((j) => j.doneSent)) { c = mk('/_pkgdone', 'auto: PKG queue finished'); keep.forEach((j) => { if (j.end) j.doneSent = 1; }); }
    else if (rest) { c = mk('/_rest', 'auto: PKG queue finished - rest'); keep.forEach((j) => { if (j.end) j.restSent = 1; }); }
    else { keep.forEach((j) => { if (j.end) j.closed = 1; }); }
    changed = true; await save(); if (c) await hb.kvSet('ps4cmd:' + id, c); return c;
  }
  if (Math.floor(now / 60e3) % 3) { await save(); return null; }
  const busy = await ps4Busy(env, room, PKG_GAP); if (busy) { if (next.why !== busy) { next.why = 'waiting: ' + busy; changed = true; } await save(); return null; }
  next.state = 'sent'; next.sentAt = now; next.why = ''; keep.forEach((j) => { delete j.doneSent; delete j.restSent; delete j.closed; }); changed = true; await save();
  const c = mk(next.spec, 'auto: PKG ' + (next.op === 'rm' ? 'uninstall ' : '') + String(next.title || next.name || '').slice(0, 30)); await hb.kvSet('ps4cmd:' + id, c); return c;
}
async function ps4Busy(env, room, gap = PS4_GAP) {
  const unit = +(Object.keys(GM_ROOM).find((u) => GM_ROOM[u] === room) || 0), now = Date.now();
  if (!unit) return null;
  const S = await roomBusy(env, unit, gap);
  return S ? 'has a session ' + (S.s > now ? 'starting at ' : 'until ') + clock12(S.s > now ? S.s : S.guestEnd) : null;
}
/* Helper updates (13 Nov). The newest helper lives on round2-tv-launcher branch ps4-release (only round2d.elf + round2d.json
   { v, sha256, size }, replaced for each version; the TV apps never look there). The PS4s can only reach Round2, so the engine
   passes the file on (/ps4/app) after checking its SHA-256. When: by itself in quiet time (helper with the starter, no game
   open, no guest session in the room within 60 min, not a version that was rolled back, one try per version per 6 h;
   switch off with kv ps4auto=false), or "Update now" (staff, same rules as Clean up: 10 min). */
const PS4_REL = 'https://raw.githubusercontent.com/donttelldadyet-prog/round2-tv-launcher/';   /* + <commit>/round2d.json – the branch head is looked up first (GitHub API), so both files come from the same commit and nothing is stale */
const ps4Ver = (v) => String(v || '0').split('.').map((x) => +x || 0);
const PS4_SELFUP = '1.0.7';   /* helpers older than this exit to hand over, which got stuck on Max (13 Nov) – they get 1.0.7+ by FTP once */
const ps4Newer = (a, b) => { const x = ps4Ver(a), y = ps4Ver(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function ps4Latest(env, fresh, hbIn, ch) {   /* ch 'test' (19 Nov): branch ps4-test – sent by staff to one PS4 (Kaeden test bench); quiet time only for the one pinned PS4_TB_PIN build on Kaeden (28 Nov) */
  const T = ch === 'test', KK = T ? 'ps4relTest' : 'ps4rel', BR = T ? 'ps4-test' : 'ps4-release';
  const hb = hbIn || book(env), c = await hb.kvGet(KK), now = Date.now();
  if (c && !fresh && now - c.at < 10 * 60e3) return c.v ? c : null;
  try {
    const h = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'round2-book' };
    if (env.GH_TOKEN) h.Authorization = 'Bearer ' + env.GH_TOKEN;
    const hr = await fetch('https://api.github.com/repos/donttelldadyet-prog/round2-tv-launcher/commits/' + BR, { headers: h }).catch((e) => ({ ok: false, status: 'net ' + e.message }));
    const head = hr.ok ? await hr.json().catch(() => null) : null;
    const sha1 = head && /^[0-9a-f]{40}$/.test(head.sha || '') ? head.sha : null;
    if (!sha1) { await hb.kvSet('ps4relErr', { at: now, why: 'GitHub ' + hr.status + (head ? '' : ' ' + (await hr.text?.().catch(() => '') || '').slice(0, 120)) }); return c && c.v ? c : null; }
    if (c && c.commit === sha1 && c.v) { c.at = now; await hb.kvSet(KK, c); return c; }
    const info = await fetch(PS4_REL + sha1 + '/round2d.json', { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.json() : null).catch(() => null);
    if (!info || !/^\d+\.\d+\.\d+$/.test(info.v || '') || !/^[0-9a-f]{64}$/.test(info.sha256 || '') || !(+info.size > 1024)) { await hb.kvSet(KK, { at: now }); return null; }
    const out = { at: now, v: info.v, sha: info.sha256, size: +info.size, commit: sha1, url: PS4_REL + sha1 + '/round2d.elf' };
    await hb.kvSet(KK, out); return out;
  } catch (e) { return c && c.v ? c : null; }
}
async function ps4App(env, req) {   /* the helper downloads the newest version through here */
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let q = {}; try { q = JSON.parse(await req.text()); } catch (e) {}
  const pc = q && q.id ? await book(env).kvGet('ps4cmd:' + ps4Id(q.id)) : null;   /* 19 Nov: an update sent on the test channel downloads from ps4-test */
  const rel = await ps4Latest(env, false, undefined, pc && pc.do === 'update' && pc.ch === 'test' ? 'test' : undefined); if (!rel) return J({ error: 'no release' }, 404);
  const b = await fetch(rel.url, { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.arrayBuffer() : null).catch(() => null);
  if (!b) return J({ error: 'download failed' }, 502);
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sha !== rel.sha || b.byteLength !== rel.size) return J({ error: 'file check failed' }, 502);
  return new Response(b, { headers: { 'content-type': 'application/octet-stream', 'x-r2-v': rel.v } });
}
async function ps4Plugin(env, req) {   /* helper 1.1.62 "/_inplug.get": the round2_input GoldHEN plugin (controller detector), same release commit as the helper */
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  const rel = await ps4Latest(env); if (!rel || !rel.commit) return J({ error: 'no release' }, 404);
  const info = await fetch(PS4_REL + rel.commit + '/round2_input.json', { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!info || !/^[0-9a-f]{64}$/.test(info.sha256 || '') || !(+info.size >= 1024 && +info.size <= 512 * 1024)) return J({ error: 'no plugin in this release' }, 404);
  const b = await fetch(PS4_REL + rel.commit + '/round2_input.prx', { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.arrayBuffer() : null).catch(() => null);
  if (!b) return J({ error: 'download failed' }, 502);
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sha !== info.sha256 || b.byteLength !== +info.size) return J({ error: 'file check failed' }, 502);
  return new Response(b, { headers: { 'content-type': 'application/octet-stream', 'x-r2-sha': sha } });
}
const PS4_TB_PIN = { v: '1.1.157', sha: '3fb4babefb0c20b63dbf3d5fa0b604217dd5e87a7194be83d742ae37d4068250' };   /* 28 Nov: see ps4AutoUpdate */
const PS4_AUTO_HOLD_ABOVE = '';   /* owner 19 Nov 12:42pm: roll out 1.1.68 (keep-awake) to all – hold off (was '1.1.61' for the detector test) */ //   /* versions NEWER than this are NOT handed out in quiet time (detector test on Max, owner 18 Nov) – staff "Update now" still works */
async function ps4AutoUpdate(env, hb, id, room) {   /* quiet time? hand out an update */
  if ((await hb.kvGet('ps4auto')) === false) return null;
  const rep = await hb.kvGet('ps4:' + id), now = Date.now();
  if (!rep || !rep.boot || rep.running || now - rep.t > 20 * 60e3 || ps4Newer(PS4_SELFUP, rep.v)) return null;
  /* 28 Nov 4am (Karen: "fix bugs and make it live"; no staff browser to press Update): ONE exception – Kaeden, the test bench,
     takes helper 1.1.157 (the lost-picture fix) from the TEST channel by itself in quiet time. Pinned to that version + sha:
     any other test build still needs staff, and once stable passes it Kaeden follows stable as before. */
  const tr = room === 'kaeden' ? await ps4Latest(env, false, hb, 'test').catch(() => null) : null;
  const TB = !!(tr && tr.v === PS4_TB_PIN.v && tr.sha === PS4_TB_PIN.sha && ps4Newer(tr.v, rep.v));
  const rel = TB ? tr : await ps4Latest(env, false, hb); if (!rel || !ps4Newer(rel.v, rep.v)) return null;
  if (PS4_AUTO_HOLD_ABOVE && ps4Newer(rel.v, PS4_AUTO_HOLD_ABOVE)) return null;   /* owner 18 Nov 6:05pm: Max only (staff Update now) until the detector test passes */
  if (rep.rolled && rep.rolled.includes(' ' + rel.v + ':')) return null;   /* that version was rolled back here – needs a newer one or Update now */
  const tried = await hb.kvGet('ps4autoTry:' + id); if (tried && tried.v === rel.v && now - tried.t < 6 * 3600e3) return null;
  const chk = (await hb.kvGet('ps4autoChk:' + id)) || 0; if (now - chk < 10 * 60e3) return null;   /* bookings looked up at most every 10 min per PS4 */
  await hb.kvSet('ps4autoChk:' + id, now);
  if (await ps4Busy(env, room, 60)) return null;
  const c = { cid: 'a' + now.toString(36), do: 'update', v: rel.v, sha: rel.sha, size: rel.size, from: rep.v, at: now, takenAt: now, by: 'auto (quiet time)', state: 'taken' };
  if (TB) { c.ch = 'test'; c.by = 'auto (quiet time, test bench)'; }
  await hb.kvSet('ps4autoTry:' + id, { v: rel.v, t: now }); await hb.kvSet('ps4cmd:' + id, c);
  return c;
}
const ps4Out = (c) => c.do === 'update' ? { cid: c.cid, do: 'update', v: c.v, sha: c.sha, size: c.size } : c.do === 'look' && c.p ? { cid: c.cid, do: 'look', p: c.p } : c.do === 'prof' ? { cid: c.cid, do: 'prof', op: c.op, u: c.u, v: c.pv || '' } : c.do === 'dns' ? { cid: c.cid, do: 'dns', sha: c.sha } : { cid: c.cid, do: c.do };
/* ===== Remote wake (owner, 16 Nov 2026) =====
   A PS4 in REST MODE (not switched off) wakes when a registered Remote Play device sends "WAKEUP" with its regist key (helper
   1.1.21+: '/_wakerp.<ip>.<key>'; registration '/_rpreg…', keys in kv ps4wake). Any awake PS4's helper can be the sender; the
   message goes to the whole shop network (x.x.x.255), each PS4 only obeys its own key – so DHCP address changes don't matter.
   - staff `ps4wake` (id): picks an awake PS4 as sender.
   - TRIAL (owner 16 Nov 7:40pm): the first PS4 that comes on in the morning (7am–11:15am) wakes the rooms that have an EARLY
     BIRD booking today (start 11:00) and are still asleep. Once a day (kv ps4wakeRun). One look at the day's sessions. */
const PS4_WAKE_MIN = '1.1.21';
function ps4WakePaths(senderRep, keys) {
  const ip = String((senderRep.wifi && senderRep.wifi.ip) || ''), m = ip.match(/^(\d+\.\d+\.\d+)\.\d+$/);
  if (!m) return '';
  return keys.slice(0, 5).map((k) => '/_wakerp.' + m[1] + '.255.' + k).join(';');
}
async function ps4MorningWake(env, hb, id, room, now) {
  const hm = new Date(now + 8 * 3600e3).toISOString().slice(11, 16), day = sgDay(now);
  if (hm < '07:00' || hm > '11:15') return null;
  const run = await hb.kvGet('ps4wakeRun'); if (run && run.day === day) return null;
  const rep = await hb.kvGet('ps4:' + id); if (!rep || ps4Newer(PS4_WAKE_MIN, rep.v)) return null;
  /* only a PS4 that has JUST been switched on or woken (helper start or wake within 15 min, from its last report) – one left
     on overnight must not wake the others at 7am */
  const ago = (x) => x && rep.psClock ? now - (rep.t - (rep.psClock - x) * 1000) : 1e12;
  if (now - rep.t > 16 * 60e3 || Math.min(ago(rep.up), ago(rep.woke && rep.woke.at)) > 15 * 60e3) return null;
  const W = (await hb.kvGet('ps4wake')) || {}; if (!Object.keys(W).length) return null;
  await hb.kvSet('ps4wakeRun', { day, at: now, by: room, rooms: [], note: 'looking' });   /* claim the day first: one look only */
  const eb = sgMs0(day + ' 11:00'), S = (await sessDay(env, day)).sessions.filter((x) => !x.sys && !x.orphanExt && x.s === eb);
  const map = (await hb.kvGet('ps4map')) || {}, rooms = [], keys = [];
  for (const x of S) {
    const r2 = GM_ROOM[x.unit], cid = Object.keys(map).find((k) => map[k] === r2);
    if (!cid || cid === id || !W[cid] || rooms.includes(r2)) continue;
    if (now - ((await hb.kvGet('ps4poll:' + cid)) || 0) < 3 * 60e3) continue;   /* already awake */
    rooms.push(r2); keys.push(W[cid].key);
  }
  const booked = [...new Set(S.map((x) => GM_ROOM[x.unit]))];
  await hb.kvSet('ps4wakeRun', { day, at: now, by: room, rooms, booked, note: rooms.length ? 'sent' : 'nothing to wake' });
  const paths = rooms.length ? ps4WakePaths(rep, keys) : ''; if (!paths) return null;
  const c = { cid: 'w' + now.toString(36), do: 'look', p: paths, at: now, takenAt: now, by: 'auto: early-bird wake (' + rooms.join(', ') + ')', state: 'taken' };
  await hb.kvSet('ps4cmd:' + id, c); return c;
}
/* ONE Durable Object call for many reads (17 Nov: Cloudflare emailed "90% of the daily Durable Objects limit" – 100,000 calls a
   day on the free plan, each hb.kvGet/kvSet is one; the 6 PS4 helpers asking every minute were ~7 calls each, ~3,000 an hour).
   hbSnap reads the keys (after the writes in sets) in one go and returns { h }: a stand-in for hb whose kvGet answers those keys
   from the snapshot; everything else (and other keys) goes to the real object as before. */
async function hbSnap(hb, keys, sets) {
  const snap = await hb.kvMany(keys, sets || []), has = (k) => Object.prototype.hasOwnProperty.call(snap, k);
  const h = new Proxy(hb, { get(t, p) {
    if (p === 'then') return undefined;
    if (p === 'kvGet') return async (k) => (has(k) ? snap[k] : t.kvGet(k));
    if (p === 'kvSet') return async (k, v) => { if (has(k)) snap[k] = v; return t.kvSet(k, v); };
    return (...a) => t[p](...a);   /* a Durable Object stub: every other property is a method call on the real object */
  } });
  return { h };
}
async function ps4Cmd(env, req) {   /* the helper, every minute: anything for me? */
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r = {}; try { r = JSON.parse(await req.text()); } catch (e) {}
  const id = ps4Id(r.id); if (id.length < 16) return J({ error: 'no console id' }, 400);
  const now = Date.now();
  const { h: hb } = await hbSnap(book(env), ['ps4cmd:' + id, 'ps4map', 'ps4auto', 'ps4:' + id, 'ps4rel', 'ps4wakeRun', 'ps4wake', 'ps4autoTry:' + id, 'ps4autoChk:' + id, 'ps4resetAuto', 'ps4resetPlan', 'ps4resetLog', 'ps4resetChk:' + id, 'ps4awake', 'pkgq:' + id, 'ps4look:' + id], [['ps4poll:' + id, now]]);
  const c = await hb.kvGet('ps4cmd:' + id);
  /* "aw" = seconds this PS4 should stay awake (helper 1.1.68+; older ignore it; 0 = its own power-save rules). Overlapping
     windows chain (back-to-back bookings), so follow them to the furthest end. */
  let aw = 0;
  { const rm = ((await hb.kvGet('ps4map')) || {})[id], win = rm ? (((await hb.kvGet('ps4awake')) || {})[rm] || []) : [];
    let until = 0, grew = true; for (const [a, b] of win) if (a <= now && now < b && b > until) until = b;
    while (until && grew) { grew = false; for (const [a, b] of win) if (a <= until && b > until) { until = b; grew = true; } }
    aw = until ? Math.round((until - now) / 1000) : 0; }
  const Jaw = (o) => J(Object.assign(o, { aw }));
  if (!c || c.state !== 'sent') {
    const room0 = ((await hb.kvGet('ps4map')) || {})[id];
    const idle = room0 && !(c && c.state === 'taken' && now - c.takenAt < 15 * 60e3);
    const rs = idle ? await ps4ResetDue(env, hb, id, room0, now).catch(() => null) : null;   /* 17 Nov: the reset after a session */
    if (rs) return Jaw({ ok: true, now, cmd: ps4Out(rs) });
    const pk = idle ? await ps4PkgNext(env, hb, id, room0, now).catch(() => null) : null;   /* 20 Nov: PKG installs from the owner's laptop */
    if (pk) return Jaw({ ok: true, now, cmd: ps4Out(pk) });
    const w = idle ? await ps4MorningWake(env, hb, id, room0, now).catch(() => null) : null;
    if (w) return Jaw({ ok: true, now, cmd: ps4Out(w) });
    const a = idle ? await ps4AutoUpdate(env, hb, id, room0).catch(() => null) : null;
    return Jaw(a ? { ok: true, now, cmd: ps4Out(a) } : { ok: true, now });
  }
  if (now - c.at > 10 * 60e3) { c.state = 'expired'; await hb.kvSet('ps4cmd:' + id, c); return Jaw({ ok: true, now }); }
  const room = ((await hb.kvGet('ps4map')) || {})[id] || null, busy = !room ? 'not linked to a room' : c.nobusy ? null : await ps4Busy(env, room);
  if (busy) { c.state = 'refused'; c.res = { why: busy }; await hb.kvSet('ps4cmd:' + id, c); return Jaw({ ok: true, now }); }
  c.state = 'taken'; c.takenAt = now; await hb.kvSet('ps4cmd:' + id, c);
  return Jaw({ ok: true, now, cmd: ps4Out(c) });
}
/* 1.1.112 (owner 20 Nov 7:06am: "does the helper get busy … and get stuck hence unable to respond to network calls or reach the
   engine?" – yes: the helper is one loop). While the loop is busy for 90+ s (a job, an upload, a long wait), its separate check-in
   thread says so here, at most once a minute: the PS4 counts as ON (ps4poll) and the list shows what it is busy with (ps4busy).
   ONE Durable Object call (writes only). Commands still wait for the loop. */
async function ps4Alive(env, req) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r = {}; try { r = JSON.parse(await req.text()); } catch (e) {}
  const id = ps4Id(r.id); if (id.length < 16) return J({ error: 'no console id' }, 400);
  /* helper 1.1.128 (owner 20 Nov 10:02pm): the Round2 tile opened or closed – sent only on the change, so a phone's Load can be
     refused at once when the tile isn't open (was: up to a minute until the helper looked). ONE Durable Object call. */
  if (r.tile === 0 || r.tile === 1) { await book(env).kvMany([], [['ps4poll:' + id, Date.now()], ['ps4fg:' + id, { on: r.tile, at: Date.now(), v: String(r.v || '').slice(0, 12) }]]); return J({ ok: true }); }
  const now = Date.now(), busy = { at: now, step: String(r.busy || '').replace(/[^\w .:/-]/g, '').slice(0, 40), stepS: +r.stepS || 0, loopS: +r.loopS || 0, v: String(r.v || '').slice(0, 12) };
  await book(env).kvMany([], [['ps4poll:' + id, now], ['ps4busy:' + id, busy]]);
  return J({ ok: true, now });
}
async function ps4Done(env, req) {   /* the helper: how the command went */
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r = {}; try { r = JSON.parse(await req.text()); } catch (e) { return J({ error: 'bad json' }, 400); }
  const id = ps4Id(r.id), hb = book(env), c = await hb.kvGet('ps4cmd:' + id);
  if (!c || c.cid !== r.cid) return J({ error: 'unknown command' }, 404);
  c.state = r.ok ? 'done' : r.refused ? 'refused' : 'failed'; c.doneAt = Date.now();
  c.res = { dlMB: +r.dlMB || 0, capMB: +r.capMB || 0, files: +r.files || 0, why: String(r.why || '').slice(0, 120) };
  await hb.kvSet('ps4cmd:' + id, c);
  /* tail/… = lines of a text file and dns/… = blocker-settings steps (helper 1.1.16) keep up to 300 characters; the rest 40 */
  if ((c.do === 'look' || c.do === 'prof' || c.do === 'dns') && r.list && typeof r.list === 'object') await hb.kvSet('ps4look:' + id, { at: Date.now(), list: Object.fromEntries(Object.entries(r.list).slice(0, 400).map(([k, v]) => [String(k).slice(0, 200), String(v).slice(0, /^(tail|dns)\//.test(String(k)) ? 300 : 40)])) });
  /* remote wake (16 Nov): a registration job ('/_rpreg.<ip>.<account>.<number>') returned a regist key -> keep it for the PS4
     that has that address (kv ps4wake: { <console id>: { key, mac, acct, at } }) */
  if (c.do === 'look' && r.list && r.list['rpreg/key'] && /^[0-9a-f]{4,16}$/i.test(String(r.list['rpreg/key']))) {
    const m = String(c.p || '').match(/\/_rpreg\.(\d+\.\d+\.\d+\.\d+)\.([0-9a-f]{16})\./), ids = (await hb.kvGet('ps4ids')) || [];
    if (m) for (const x of ids) { const rp = await hb.kvGet('ps4:' + x); if (rp && rp.wifi && rp.wifi.ip === m[1]) { const W = (await hb.kvGet('ps4wake')) || {}; W[x] = { key: String(r.list['rpreg/key']).toLowerCase(), mac: String(r.list['rpreg/mac'] || '').slice(0, 12), acct: m[2], at: Date.now() }; await hb.kvSet('ps4wake', W); break; } }
  }
  if (c.do === 'dns') {   /* change log: who, when, which room, what happened */
    const L = (await hb.kvGet('ps4dnslog')) || [], e = L.find((x) => x.cid === c.cid);
    if (e) { e.state = c.state; e.why = c.res.why; e.doneAt = c.doneAt; e.steps = r.list && typeof r.list === 'object' ? Object.fromEntries(Object.entries(r.list).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 120)])) : undefined; await hb.kvSet('ps4dnslog', L); }
  }
  return J({ ok: true });
}
/* PS4 game saves (helper 1.1.4+, owner 14 Nov): the helper uploads the files of an opened save, 8 MB pieces, into Cloudflare
   storage (bucket round2-saves, binding SAVES) under saves/<console>/<user>/<title>/<save>/<stamp>/ (f/<file>~<n> + manifest.txt),
   and downloads them again to restore. Header x-r2-ps4 = PS4_KEY. */
function ps4SaveKey(k) { k = String(k || ''); return k.length > 0 && k.length < 600 && !k.includes('..') && !k.startsWith('/') && /^[\w.@~ +=,()\[\]{}'&!$#%-]+(\/[\w.@~ +=,()\[\]{}'&!$#%-]+)*$/.test(k) ? k : ''; }
/* PS4 blocker (nanoDNS) settings, managed remotely (owner 13 Nov "tradeoffs are better in our favour", built 16 Nov, helper
   1.1.16+). The same rules are checked here before anything is sent AND again by the helper before it writes. */
const PS4_DNS_BAD = ['playstation', 'sony', 'psn', 'akamai', 'akadns', 'edgesuite', 'edgekey', 'llnw', 'scea', 'scee', 'sie-'];
function ps4DnsCheck(t) {
  t = String(t || '');
  const n = new TextEncoder().encode(t).length;
  if (n < 40 || n > 8192) return 'size ' + n + ' bytes (40–8192 allowed)';
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(t)) return 'not plain text';
  let sec = '', blockall = false, engine = false;
  for (const raw of t.split('\n')) {
    const a = raw.replace(/^[ \t]+|[ \t\r]+$/g, '');
    if (!a || a[0] === '#' || a[0] === ';') continue;
    if (a[0] === '[') { sec = a; continue; }
    if (sec === '[general]') {
      if (a.startsWith('bind=') && a.slice(5) !== '127.0.0.1') return 'bind must be 127.0.0.1';
      if (a.startsWith('bind6=') && !['::1', 'off'].includes(a.slice(6))) return 'bind6 must be ::1 or off';
      if (a.startsWith('log=') && a.slice(4) !== '/data/nanodns/nanodns.log') return 'log must stay /data/nanodns/nanodns.log';
    } else if (sec === '[overrides]') {
      const i = a.indexOf('='); if (i < 0) return 'override without =';
      if (a.slice(i + 1).replace(/^ +/, '') !== '0.0.0.0') return 'overrides may only block (=0.0.0.0)';
      if (a.slice(0, i).replace(/ +$/, '') === '*') blockall = true;
    } else if (sec === '[exceptions]') {
      const lo = a.toLowerCase(); const b = PS4_DNS_BAD.find((x) => lo.includes(x)); if (b) return 'Sony-looking exception: ' + a.slice(0, 60);
      if (!a.replace(/\*/g, '').replace(/^\.+/, '').includes('.')) return 'catch-all exception: ' + a.slice(0, 60);
      if (lo === 'round2-book.donttelldadyet.workers.dev') engine = true;
    } else if (sec === '[upstream]') {
      if (a.startsWith('server=') && !/^[0-9.]+$/.test(a.slice(7))) return 'upstream server must be a number address';
    }
  }
  if (!blockall) return 'missing the block-everything line *=0.0.0.0';
  if (!engine) return 'the engine (round2-book.donttelldadyet.workers.dev) must be in [exceptions]';
  return '';
}
async function ps4Sha(t) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join(''); }
async function ps4DnsIni(env, req) {   /* the helper: the settings file for its dns command (raw text) */
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r = {}; try { r = JSON.parse(await req.text()); } catch (e) {}
  const id = ps4Id(r.id), hb = book(env), c = await hb.kvGet('ps4cmd:' + id);
  if (!c || c.do !== 'dns' || c.cid !== r.cid) return J({ error: 'unknown command' }, 404);
  const ini = await hb.kvGet('ps4dnsini:' + c.sha.slice(0, 16));
  if (!ini) return J({ error: 'gone' }, 404);
  return new Response(ini, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}
/* 22 Nov (owner: "if join on their own, then how can the new member claim their saves"): a removed player who claimed their saves
   with a code now lives in another crew (moved:<old crew>/<slot> = <new crew>/<slot>). A PS4 that still has them linked to the old
   crew (same night, cloud batch later) reads and writes the player's list at the NEW place, so nothing played tonight is lost.
   Only list files (members/<crew>/<slot>/index.txt) are checked – one Durable Object read each, kept 60 s. Save pieces have their
   full path in the list and stay where they are. */
const MOVED_MEMO = new Map();
async function ps4Moved(env, k) {
  const mm = /^members\/([a-z0-9-]{3,31}\/[a-z0-9]{1,15})\/index\.txt$/.exec(k); if (!mm) return k;
  const c = MOVED_MEMO.get(mm[1]), now = Date.now(); let to = c && now - c.t < 60e3 ? c.to : undefined;
  if (to === undefined) { to = (await book(env).kvGet('moved:' + mm[1])) || ''; MOVED_MEMO.set(mm[1], { t: now, to }); if (MOVED_MEMO.size > 200) MOVED_MEMO.delete(MOVED_MEMO.keys().next().value); }
  return to ? 'members/' + to + '/index.txt' : k;
}
async function ps4SPut(env, req, u) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  if (!env.SAVES) return J({ error: 'no storage' }, 503);
  let k = ps4SaveKey(u.searchParams.get('k')); if (!k) return J({ error: 'bad key' }, 400); k = await ps4Moved(env, k);
  const b = await req.arrayBuffer(); if (b.byteLength > 20e6) return J({ error: 'too big' }, 413);
  await env.SAVES.put('saves/' + k, b); return J({ ok: true, n: b.byteLength });
}
async function ps4SGet(env, req, u) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  if (!env.SAVES) return J({ error: 'no storage' }, 503);
  let k = ps4SaveKey(u.searchParams.get('k')); if (!k) return J({ error: 'bad key' }, 400); k = await ps4Moved(env, k);
  const o = await env.SAVES.get('saves/' + k); if (!o) return J({ error: 'not found' }, 404);
  return new Response(o.body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(o.size) } });
}
/* 19 Nov 7pm (owner: make member downloads faster): several save pieces in ONE request. Kaeden: 77% of making a save part was
   fetching its small label files one request at a time (~0.3 s each). POST {k:[keys]} (max 40, 8 MB) → "R2M <n>\n" then per
   key "<length>\n<bytes>" (length -1 = not found). R2 reads only (no Durable Object calls). */
async function ps4SGetM(env, req) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  if (!env.SAVES) return J({ error: 'no storage' }, 503);
  let b; try { b = await req.json(); } catch (e) { return J({ error: 'bad body' }, 400); }
  const ks = Array.isArray(b && b.k) ? b.k : [];
  if (!ks.length || ks.length > 40) return J({ error: 'need 1-40 keys' }, 400);
  const objs = await Promise.all(ks.map(async (k0) => { const k = ps4SaveKey(String(k0)); if (!k) return null; const o = await env.SAVES.get('saves/' + k); return o ? new Uint8Array(await o.arrayBuffer()) : null; }));
  let total = 0; for (const o of objs) if (o) total += o.length;
  if (total > 8 * 1048576) return J({ error: 'too big' }, 413);
  const enc = new TextEncoder(), parts = [enc.encode('R2M ' + ks.length + '\n')];
  for (const o of objs) { parts.push(enc.encode((o ? o.length : -1) + '\n')); if (o) parts.push(o); }
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n); let off = 0; for (const p of parts) { out.set(p, off); off += p.length; }
  return new Response(out, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(n) } });
}
async function ps4Gm(env, hb, f) {   /* staff (control centre): ps4list · ps4map (id, room or '' to clear) · ps4discs (json list) · ps4names (id, name; '-' hides) */
  const act = f.action;
  if (act === 'ps4map') {
    const id = ps4Id(f.id), room = String(f.room || '').toLowerCase();
    if (id.length < 16) return { error: 'Which PS4?' };
    if (room && !PS4_TIER[room]) return { error: 'Pick a room.' };
    const map = (await hb.kvGet('ps4map')) || {};
    for (const k in map) if (room && map[k] === room && k !== id) delete map[k];   /* one PS4 per room */
    if (room) map[id] = room; else delete map[id];
    await hb.kvSet('ps4map', map); return { ok: true, map };
  }
  if (act === 'ps4clean') {
    const id = ps4Id(f.id), room = ((await hb.kvGet('ps4map')) || {})[id], now = Date.now();
    if (!room) return { error: 'Link this PS4 to a room first.' };
    const poll = (await hb.kvGet('ps4poll:' + id)) || 0;
    if (now - poll > 3 * 60e3) return { error: 'The PS4 isn’t answering (off, in rest mode, or not jailbroken yet) – switch it on and jailbreak it first.', off: true };
    const busy = await ps4Busy(env, room); if (busy) return { error: busy + ' – try after that.', busy: true };
    const c = { cid: 'c' + now.toString(36), do: 'clean', at: now, by: String(f.by || 'control centre').slice(0, 40), state: 'sent' };
    await hb.kvSet('ps4cmd:' + id, c); return { ok: true, cmd: c };
  }
  if (act === 'ps4reset') {   /* staff "Clean slate now" (17 Nov): the session reset on this PS4 – not during a guest session */
    const id = ps4Id(f.id), room = ((await hb.kvGet('ps4map')) || {})[id], now = Date.now(), rep = await hb.kvGet('ps4:' + id);
    if (!room || !rep) return { error: 'Link this PS4 to a room first.' };
    if (now - ((await hb.kvGet('ps4poll:' + id)) || 0) > 3 * 60e3) return { error: 'The PS4 isn’t answering (off, in rest mode, or not jailbroken yet).', off: true };
    if (ps4Newer(PS4_RESET_STAFF, rep.v)) return { error: 'Needs helper ' + PS4_RESET_STAFF + ' or newer – update it first.' };
    const busy = await ps4Busy(env, room, 0); if (busy) return { error: busy + ' – try after that.', busy: true };
    const c = { cid: 'r' + now.toString(36), do: 'look', p: '/_reset.staff', at: now, by: String(f.by || 'control centre').slice(0, 40), state: 'sent', nobusy: true };
    await hb.kvSet('ps4cmd:' + id, c); return { ok: true, cmd: c };
  }
  if (act === 'ps4resetauto') {   /* staff: automatic reset after each session on/off; from = optional start (ms) */
    const old = (await hb.kvGet('ps4resetAuto')) || {};
    const v = { on: f.on === undefined ? !!old.on : f.on === '1' || f.on === true, from: f.from === undefined ? +old.from || 0 : +f.from || 0, after: Math.min(30, Math.max(2, +f.after || +old.after || 10)), only: f.only === undefined ? old.only || '' : f.only === 'eb' ? 'eb' : '', at: Date.now(), by: String(f.by || 'control centre').slice(0, 40),
      rooms: f.rooms === undefined ? (Array.isArray(old.rooms) ? old.rooms : []) : String(f.rooms).split(',').map((x) => x.trim().toLowerCase()).filter((x) => Object.values(GM_ROOM).includes(x)) };   /* 18 Nov: rooms "max,kai" = only those; "" = all */
    await hb.kvSet('ps4resetAuto', v); return { ok: true, auto: v };
  }
  if (act === 'pkglap') {   /* the laptop's Round2 PKG server (1.1+): its address, link code and PKG list – on change, else every 10 min. ONE write. */
    const d = String(f.data || ''); if (d.length > 120000) return { error: 'list too big' };
    let o; try { o = JSON.parse(d); } catch (e) { return { error: 'bad list' }; }
    if (!o || !Array.isArray(o.pkgs) || !/^[a-z0-9]{16,48}$/.test(String(o.token || ''))) return { error: 'bad list' };
    await hb.kvSet('pkglap', Object.assign(o, { t: Date.now(), active: +f.active || 0, servedMB: +f.servedMB || 0 })); return { ok: true };
  }
  if (act === 'pkgfold' || act === 'pkgfoldset') {   /* 21 Nov 6:20pm (owner: home-screen folders for event games, e.g. Halloween): the
     folder plan kept for the control centre – [{ name, tids, tier | rooms }]; the PS4s get it as /_fold.set looks (helper 1.1.145+) */
    const cur = (await hb.kvGet('pkgfold')) || [];
    if (act === 'pkgfold') return { ok: true, folders: cur };
    let L = []; try { L = JSON.parse(f.set || '[]'); } catch (e) {} if (!Array.isArray(L)) return { error: 'Bad list.' };
    const out = [];
    for (const v of L.slice(0, 30)) { const name = String((v && v.name) || '').replace(/[^A-Za-z0-9 -]/g, '').trim().slice(0, 30); if (!name) continue;
      out.push({ name, tids: (Array.isArray(v.tids) ? v.tids : []).map(String).filter((t) => /^[A-Z]{4}\d{5}$/.test(t)).slice(0, 40),
        tier: ['netflix', 'deluxe', 'vip'].includes(v.tier) ? v.tier : '', rooms: (Array.isArray(v.rooms) ? v.rooms : []).map(String).filter((r) => /^[a-z]{2,12}$/.test(r)).slice(0, 12),
        sent: v.sent && typeof v.sent === 'object' ? v.sent : {}, at: Date.now(), by: String(f.by || 'staff').slice(0, 40) }); }
    await hb.kvSet('pkgfold', out); return { ok: true, folders: out };
  }
  if (act === 'pkgcat' || act === 'pkgcatset') {   /* 21 Nov 3:07pm (owner: "select which games are to be pushed to which room"): per game
     (title id) the tier (netflix = all rooms, deluxe = kai bella atlas max, vip = max) or its own rooms, and the patch version to use.
     One kv key 'pkgcat'; the control centre PS4 games page reads it with pkglist. set = JSON { <tid>: {tier, rooms, patch, title} | null } */
    const cur = (await hb.kvGet('pkgcat')) || {};
    if (act === 'pkgcat') return { ok: true, cat: cur };
    let ch = {}; try { ch = JSON.parse(f.set || '{}'); } catch (e) {} if (!ch || typeof ch !== 'object') ch = {}; let n = 0;
    for (const [tid, v] of Object.entries(ch).slice(0, 300)) {
      if (!/^[A-Z]{4}\d{5}$/.test(tid)) continue; n++;
      if (!v) { delete cur[tid]; continue; }
      cur[tid] = { tier: ['netflix', 'deluxe', 'vip'].includes(v.tier) ? v.tier : '', rooms: (Array.isArray(v.rooms) ? v.rooms : []).map(String).filter((r) => /^[a-z]{2,12}$/.test(r)).slice(0, 12),
        patch: String(v.patch || '').replace(/[^0-9.]/g, '').slice(0, 8), nopatch: !!v.nopatch, title: String(v.title || '').slice(0, 60), by: String(f.by || 'staff').slice(0, 40), at: Date.now() };
    }
    if (!n) return { error: 'Nothing to save.' };
    await hb.kvSet('pkgcat', cur); return { ok: true, saved: n, cat: cur };
  }
  if (act === 'pkgsend' || act === 'pkglist' || act === 'pkgcancel') {   /* 20 Nov: PKG installs (see ps4PkgNext) */
    const map = (await hb.kvGet('ps4map')) || {}, byRoom = {}; for (const i in map) byRoom[map[i]] = i;
    const ids = Object.values(byRoom), now = Date.now();
    const K = await hb.kvMany(ids.map((i) => 'pkgq:' + i).concat(act === 'pkglist' ? ['pkglap', 'pkgcat', 'pkgfold'] : []), []);
    if (act === 'pkglist') return { ok: true, now, lap: K.pkglap || null, cat: K.pkgcat || {}, folders: K.pkgfold || [], rooms: Object.fromEntries(Object.entries(byRoom).map(([r, i]) => [r, K['pkgq:' + i] || []])) };
    const by = String(f.by || 'staff').slice(0, 40), W = {};
    if (act === 'pkgcancel') {
      const i = byRoom[String(f.room || '')], q = i ? (K['pkgq:' + i] || []) : [], j = q.find((x) => x.jid === f.jid); if (!j) return { error: 'No such job.' };
      if (j.state === 'queued') q.splice(q.indexOf(j), 1);
      else if (j.state === 'sent' || j.state === 'running') { j.state = 'failed'; j.why = 'cancelled by ' + by; j.end = now; await hb.kvSet('ps4cmd:' + i, { cid: 'k' + now.toString(36), do: 'look', p: '/_pkgstop', at: now, by, state: 'sent', nobusy: true }); }
      else q.splice(q.indexOf(j), 1);
      await hb.kvSet('pkgq:' + i, q); return { ok: true };
    }
    let items = []; try { items = JSON.parse(f.items || '[]'); } catch (e) {} if (!Array.isArray(items)) items = []; items = items.slice(0, 400); let n = 0, pushed = 0; const restAfter = f.rest === '1' || f.rest === 'true';
    for (const it of items) {
      const i = byRoom[String(it.room || '')]; if (!i) continue; const q = W['pkgq:' + i] || (W['pkgq:' + i] = (K['pkgq:' + i] || []).slice());
      if (q.length > 300) continue;
      const jid = 'p' + now.toString(36).slice(-5) + (n++).toString(36) + Math.random().toString(36).slice(2, 4);
      let spec;
      if (it.op === 'rm') { const tid = String(it.tid || '').toUpperCase(); if (!/^[A-Z]{4}\d{5}$/.test(tid)) continue; spec = '/_pkgrm.' + tid + '.' + (it.cat === 'gp' ? 'gp' : 'gd'); }
      else { const ip = String(it.ip || ''), cid = String(it.cid || '');
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || !/^[a-z0-9]{16,48}$/.test(String(it.code || '')) || !/^[a-f0-9]{16}$/.test(String(it.fid || '')) || !/^(gd|gp|ac)$/.test(String(it.cat || '')) || !/^[A-Z0-9_-]{10,40}$/.test(cid)) continue;
        spec = '/_pkgjob.' + jid + '.' + ip.replace(/\./g, '-') + '.' + (+it.port || 8890) + '.' + it.code + '.' + it.fid + '.' + it.cat + '.' + cid + '.' + Math.max(1, Math.round(+it.mb || 1)); }
      pushed++; q.push({ jid, op: it.op === 'rm' ? 'rm' : 'install', spec, title: String(it.title || '').slice(0, 60), name: String(it.name || '').slice(0, 80), cat: String(it.cat || ''), tid: String(it.tid || '').slice(0, 9), ver: String(it.ver || '').slice(0, 8), mb: +it.mb || 0, state: 'queued', at: now, by, rest: restAfter });
    }
    const w = Object.entries(W); if (!w.length) return { error: 'Nothing to send (check the rooms and files).' };
    if (!pushed) return { error: 'Nothing valid to send (check the rooms and files).' };   /* 21 Nov: n counted bad items too */
    await hb.kvMany([], w); return { ok: true, queued: pushed, rooms: w.length };
  }
  if (act === 'ps4look') {   /* read-only folder listing from the PS4 (helper 1.0.5+): what the Capture Gallery keeps, etc. */
    const id = ps4Id(f.id), now = Date.now();
    if (now - ((await hb.kvGet('ps4poll:' + id)) || 0) > 3 * 60e3) return { error: 'The PS4 isn’t answering.', off: true };
    const paths = String(f.paths || '').replace(/[^\w./|;-]/g, '').slice(0, 300);   /* "/dir|depth;/dir2|depth" (helper 1.0.6+) */
    const c = { cid: 'l' + now.toString(36), do: 'look', p: paths, at: now, by: String(f.by || 'staff').slice(0, 40), state: 'sent' };
    await hb.kvSet('ps4cmd:' + id, c); return { ok: true, cmd: c };
  }
  if (act === 'ps4saves') {   /* staff: what's in the game-save storage (prefix = console/user/title/...) – sizes only */
    if (!env.SAVES) return { error: 'no storage' };
    const pre = 'saves/' + String(f.p || '').replace(/[^\w./@~-]/g, '').replace(/\.\./g, ''), out = []; let cur, tot = 0;
    for (let i = 0; i < 10; i++) { const L = await env.SAVES.list({ prefix: pre, cursor: cur, limit: 1000 }); for (const o of L.objects) { tot += o.size; if (out.length < 300) out.push([o.key.slice(6), o.size]); } if (!L.truncated) break; cur = L.cursor; }
    const man = String(f.m || '') ? await env.SAVES.get('saves/' + String(f.m).replace(/\.\./g, '')) : null;
    return { ok: true, n: out.length, bytes: tot, list: out, manifest: man ? (await man.text()).slice(0, 8000) : undefined };
  }
  if (act === 'memidxset') {   /* staff (owner 21 Nov 2:22am "restore karen's gta save to her folder"): point ONE part of a member's
     cloud index back at a version that is already stored (members/<id>/<slot>/<game>/<part>/<time>). The old index is kept as
     index.bak.<time> first. Nothing is uploaded or deleted. */
    if (!env.SAVES) return { error: 'no storage' };
    const tag = String(f.tag || ''), t = String(f.t || ''), nm = String(f.nm || ''), base = String(f.base || '');
    if (!/^[a-z0-9-]{3,31}\/[a-z0-9]{1,15}$/.test(tag) || !/^[A-Z]{4}\d{5}$/.test(t) || !/^[\w-]{1,63}$/.test(nm) || base.indexOf('members/' + tag + '/' + t + '/' + nm + '/') !== 0 || !/\/\d{9,11}$/.test(base)) return { error: 'bad details' };
    if (!(await env.SAVES.head('saves/' + base + '/manifest.txt'))) return { error: 'that version is not in the storage' };
    const key = 'saves/members/' + tag + '/index.txt', cur = await env.SAVES.get(key), old = cur ? await cur.text() : '';
    await env.SAVES.put(key.replace('index.txt', 'index.bak.' + Date.now()), old);
    const lines = old.split('\n').filter((l) => l && !(l.split(' ')[0] === t && l.split(' ')[1] === nm));
    lines.push(t + ' ' + nm + ' ' + base + ' -'); await env.SAVES.put(key, lines.join('\n') + '\n');
    return { ok: true, was: (old.split('\n').find((l) => l.split(' ')[0] === t && l.split(' ')[1] === nm) || '').split(' ')[2] || null, now: base };
  }
  if (act === 'ps4rel') return { ok: true, rel: await ps4Latest(env, true), err: await hb.kvGet('ps4relErr') };   /* staff: which helper version is out (fresh look) */
  if (act === 'ps4prof') {   /* profile write test (helper 1.1.0+, owner 13 Nov: spare profiles only): op name|acct|unacct, u = user id hex */
    const id = ps4Id(f.id), room = ((await hb.kvGet('ps4map')) || {})[id], now = Date.now(), op = String(f.op || '');
    if (!/^(name|acct|unacct|logout|login)$/.test(op) || !/^[0-9a-f]{8}$/.test(String(f.u || ''))) return { error: 'bad op or user id' };   /* logout/login: helper 1.1.1+ */
    const pv = op === 'name' ? String(f.v || '').replace(/[^\w .-]/g, '').slice(0, 16) : op === 'acct' ? String(f.v || '').toLowerCase() : '';
    if ((op === 'name' && !pv) || (op === 'acct' && !/^[0-9a-f]{16}$/.test(pv))) return { error: 'bad value' };
    if (!room) return { error: 'Link this PS4 to a room first.' };
    if (now - ((await hb.kvGet('ps4poll:' + id)) || 0) > 3 * 60e3) return { error: 'The PS4 isn’t answering.', off: true };
    const busy = await ps4Busy(env, room, 10); if (busy) return { error: busy + ' – try after that.', busy: true };
    const c = { cid: 'p' + now.toString(36), do: 'prof', op, u: String(f.u), pv, at: now, by: String(f.by || 'staff').slice(0, 40), state: 'sent' };
    await hb.kvSet('ps4cmd:' + id, c); return { ok: true, cmd: c };
  }
  if (act === 'ps4lookres') return { ok: true, look: await hb.kvGet('ps4look:' + ps4Id(f.id)) };
  if (act === 'ps4shot') {   /* 29 Nov (owner: a screenshot function, "make sure the screenshots don't pile up"): helper 1.1.162 /_shot.take
       uploads ONE picture per PS4 (saves/shot/<console>.jpg, replaced each time); reading it here deletes it (keep=1 to look again). */
    const id = ps4Id(f.id); if (id.length < 16) return { error: 'Which PS4?' }; if (!env.SAVES) return { error: 'no storage' };
    const k = 'saves/shot/' + id + '.jpg', o = await env.SAVES.get(k); if (!o) return { ok: true, none: true };
    const b = new Uint8Array(await o.arrayBuffer()); if (String(f.keep || '') !== '1') await env.SAVES.delete(k);
    let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return { ok: true, at: o.uploaded, n: b.length, b64: btoa(s) };
  }
  if (act === 'ps4wakekey') {   /* staff: set / clear a PS4's wake key by hand (normally stored by the registration job) */
    const id = ps4Id(f.id), key = String(f.key || '').toLowerCase(), W = (await hb.kvGet('ps4wake')) || {};
    if (id.length < 16) return { error: 'Which PS4?' };
    if (key && !/^[0-9a-f]{4,16}$/.test(key)) return { error: 'Bad key.' };
    if (key) W[id] = { key, mac: String(f.mac || '').slice(0, 12), acct: String(f.acct || '').slice(0, 16), at: Date.now() }; else delete W[id];
    await hb.kvSet('ps4wake', W); return { ok: true, has: Object.keys(W) };
  }
  if (act === 'ps4wake') {   /* staff: wake a PS4 from rest mode – another awake PS4 sends its key */
    const which = String(f.id || ''), group = which === 'all' || which === 'early';   /* 'all' = every registered PS4 that is asleep · 'early' = those with an early-bird (11:00) booking today */
    const id = group ? '' : ps4Id(f.id), W = (await hb.kvGet('ps4wake')) || {}, map = (await hb.kvGet('ps4map')) || {}, now = Date.now();
    let targets = [];
    if (group) {
      let rooms = null;
      if (which === 'early') { const day = sgDay(now), eb = sgMs0(day + ' 11:00'); rooms = (await sessDay(env, day)).sessions.filter((x) => !x.sys && !x.orphanExt && x.s === eb).map((x) => GM_ROOM[x.unit]); }
      for (const x of Object.keys(W)) { if (!map[x] || (rooms && !rooms.includes(map[x]))) continue; if (now - ((await hb.kvGet('ps4poll:' + x)) || 0) < 3 * 60e3) continue; targets.push(x); }
      if (!targets.length) return { error: which === 'early' ? 'No early-bird room to wake (none booked, not registered, or already on).' : 'Nothing to wake (no registered PS4 is asleep).' };
    } else {
      if (!W[id]) return { error: 'No wake key for this PS4 yet (it has to be registered once).' };
      if (now - ((await hb.kvGet('ps4poll:' + id)) || 0) < 3 * 60e3) return { error: 'It’s already on.' };
      targets = [id];
    }
    for (const sid of ((await hb.kvGet('ps4ids')) || [])) {
      if (targets.includes(sid) || !map[sid] || now - ((await hb.kvGet('ps4poll:' + sid)) || 0) > 3 * 60e3) continue;
      const rep = await hb.kvGet('ps4:' + sid), pc = await hb.kvGet('ps4cmd:' + sid);
      if (!rep || ps4Newer(PS4_WAKE_MIN, rep.v) || (pc && (pc.state === 'sent' || (pc.state === 'taken' && now - pc.takenAt < 3 * 60e3)))) continue;
      const paths = ps4WakePaths(rep, targets.map((x) => W[x].key)); if (!paths) continue;
      const c = { cid: 'w' + now.toString(36), do: 'look', p: paths, at: now, by: String(f.by || 'control centre').slice(0, 24) + ': wake ' + targets.map((x) => map[x]).join(', '), state: 'sent', nobusy: true };
      await hb.kvSet('ps4cmd:' + sid, c); return { ok: true, sender: map[sid], rooms: targets.map((x) => map[x]), cmd: c };
    }
    return { error: 'No other PS4 is on to send the wake (needs one awake PS4 with helper ' + PS4_WAKE_MIN + '+).' };
  }
  if (act === 'ps4dnsget') return { ok: true, cur: await hb.kvGet('ps4dns:cur'), log: ((await hb.kvGet('ps4dnslog')) || []).slice(0, 40) };   /* staff: last settings sent + change log */
  if (act === 'ps4dns') {   /* staff: check (dry=1) or send new blocker settings to PS4s (ids = comma list) – helper 1.1.16+ */
    const ini = String(f.ini || '').replace(/\r\n/g, '\n'), bad = ps4DnsCheck(ini);
    if (bad) return { error: 'Refused: ' + bad, refused: true };
    const sha = await ps4Sha(ini);
    if (f.dry === '1') return { ok: true, dry: true, sha };
    if (f.confirm !== 'SEND') return { error: 'Type SEND to confirm.' };
    const ids = String(f.ids || f.id || '').split(',').map(ps4Id).filter((x) => x.length >= 16).slice(0, 10), map = (await hb.kvGet('ps4map')) || {}, now = Date.now(), out = [];
    if (!ids.length) return { error: 'Pick at least one PS4.' };
    await hb.kvSet('ps4dnsini:' + sha.slice(0, 16), ini);
    const by = String(f.by || 'control centre').slice(0, 40), L = (await hb.kvGet('ps4dnslog')) || [];
    for (const id of ids) {
      const room = map[id], rep = await hb.kvGet('ps4:' + id);
      let why = !room || !rep ? 'not linked to a room' : now - ((await hb.kvGet('ps4poll:' + id)) || 0) > 3 * 60e3 ? 'not answering (off or in rest mode)' : ps4Newer('1.1.16', rep.v) ? 'helper ' + rep.v + ' is too old (needs 1.1.16)' : '';
      if (!why) { const busy = await ps4Busy(env, room, 10); if (busy) why = busy; }
      if (why) { out.push({ id, room: room || '', error: why }); continue; }
      const c = { cid: 'd' + (now + out.length).toString(36), do: 'dns', sha, at: now, by, state: 'sent' };
      await hb.kvSet('ps4cmd:' + id, c);
      L.unshift({ cid: c.cid, t: now, by, id, room, sha: sha.slice(0, 12), state: 'sent' });
      out.push({ id, room, ok: true, cid: c.cid });
    }
    await hb.kvSet('ps4dnslog', L.slice(0, 100));
    if (out.some((x) => x.ok)) await hb.kvSet('ps4dns:cur', { ini, sha, at: now, by });
    return { ok: true, sha, sent: out };
  }
  if (act === 'ps4update') {
    const id = ps4Id(f.id), room = ((await hb.kvGet('ps4map')) || {})[id], now = Date.now(), rep = await hb.kvGet('ps4:' + id);
    if (!room || !rep) return { error: 'Link this PS4 to a room first.' };
    if (now - ((await hb.kvGet('ps4poll:' + id)) || 0) > 3 * 60e3) return { error: 'The PS4 isn’t answering (off, in rest mode, or not jailbroken yet) – switch it on and jailbreak it first.', off: true };
    if (!rep.boot) return { error: 'This PS4 has no Round2 starter yet – install round2-boot.elf once (FTP + AutoRun), then it updates itself.' };
    if (ps4Newer(PS4_SELFUP, rep.v)) return { error: 'Helper ' + rep.v + ' can’t update itself safely – put round2d.elf ' + PS4_SELFUP + '+ and the new round2-boot.elf on it once by FTP.' };
    const ch = f.ch === 'test' ? 'test' : undefined;   /* 19 Nov: test channel (branch ps4-test) – staff only, one PS4 at a time */
    const rel = await ps4Latest(env, true, undefined, ch); if (!rel) return { error: 'No PS4 helper release found on GitHub' + (ch ? ' (test channel)' : '') + '.' };
    if (!ps4Newer(rel.v, rep.v)) return { error: 'Already on the newest version (' + rep.v + ').' };
    const busy = await ps4Busy(env, room, 10); if (busy) return { error: busy + ' – try after that.', busy: true };
    const c = { cid: 'u' + now.toString(36), do: 'update', v: rel.v, sha: rel.sha, size: rel.size, from: rep.v, at: now, by: String(f.by || 'control centre').slice(0, 40), state: 'sent' };
    if (ch) c.ch = ch;
    await hb.kvSet('ps4cmd:' + id, c); return { ok: true, cmd: c };
  }
  if (act === 'ps4discs') {
    let l; try { l = JSON.parse(f.list || '[]'); } catch (e) { return { error: 'Bad list.' }; }
    if (!Array.isArray(l)) return { error: 'Bad list.' };
    l = l.filter((d) => d && d.t).slice(0, 100).map((d) => ({ t: String(d.t).slice(0, 80), p: String(d.p || '').slice(0, 10), tiers: String(d.tiers || 'ndv').replace(/[^ndv]/g, '') || 'ndv' }));
    await hb.kvSet('ps4discs', l); return { ok: true, discs: l };
  }
  if (act === 'ps4names') {
    const id = String(f.id || '').toUpperCase(); if (!/^CUSA\d{5}$/.test(id)) return { error: 'Which game?' };
    const n = (await hb.kvGet('ps4names')) || {}, t = String(f.name || '').trim().slice(0, 80);
    if (t) n[id] = t; else delete n[id];
    await hb.kvSet('ps4names', n); return { ok: true, names: n };
  }
  /* ps4list (16 Nov: g=1 also returns each PS4's games with version v / patch pv – the save system needs the same version in every room) */
  /* 17 Nov: ONE Durable Object call for all of it (was ~4 per PS4 + 9) – see hbSnap */
  const ids = (await hb.kvGet('ps4ids')) || [], now = Date.now(), list = [], night = sgDay(now - SHADOW_TILL * 60e3);
  const K = await hb.kvMany(['ps4map', 'ps4wake', 'ps4wakeRun', 'ps4auto', 'ps4play:' + night, 'ps4discs', 'ps4names', 'ps4resetAuto', 'ps4resetLog', 'ps4resetPlan', ...ids.flatMap((id) => ['ps4:' + id, 'ps4poll:' + id, 'ps4cmd:' + id, 'ps4busy:' + id])], []);   /* ps4busy: 1.1.112 */
  const map = K.ps4map || {}, wakeK = K.ps4wake || {};
  for (const id of ids) { const r = K['ps4:' + id]; if (r) list.push(Object.assign({}, r, { room: map[id] || null, poll: K['ps4poll:' + id] || 0, cmd: K['ps4cmd:' + id] || null, busy: K['ps4busy:' + id] || null, runName: r.running ? (((r.games || []).find((g) => g && g.id === r.running) || {}).t || '') : '', wake: !!wakeK[id], games: f.g === '1' ? (r.games || []) : undefined, nGames: (r.games || []).length, ago: Math.round((now - r.t) / 60e3) })); }
  const rel = await ps4Latest(env).catch(() => null);
  return { ok: true, now, list, latest: rel ? rel.v : null, selfUp: PS4_SELFUP, wakeRun: K.ps4wakeRun || null, auto: K.ps4auto !== false, map, played: K['ps4play:' + night] || {}, discs: K.ps4discs || [], names: K.ps4names || {}, resetAuto: K.ps4resetAuto || null, resetLog: K.ps4resetLog || [], resetPlan: (K.ps4resetPlan || []).filter((x) => x.at > now - 40 * 60e3) };
}

/* ===== Remote TV updates (owner, 2 Nov) =====
   Update now from the control centre: only when the TV is on (checked in within 12 min), its Staff tools allow it, and
   its room has no session now or starting within 10 minutes (bookings and notes, the twin room's too). Then
   /r2/<TV_KEY>/<room>/cmd = {id, do:'update', at}; the TV reports progress in /update. Nothing is queued for a TV that's
   off. LG installs (Homebrew); Android only checks and shows "ready" – staff press Install in Staff tools. */
async function tvUpdate(env, f) {
  const room = String(f.room || '').toLowerCase().replace('maximillion', 'max'), unit = +(Object.keys(GM_ROOM).find((u) => GM_ROOM[u] === room) || 0);
  if (!unit || !env.TV_KEY) return { error: 'Pick a room.' };
  const base = FB_BASE + env.TV_KEY + '/' + room, now = Date.now();
  const hb = await fetch(base + '/helper.json').then((r) => r.json()).catch(() => null);
  if (!hb || !hb.t || now - hb.t > 12 * 60e3) return { error: 'The TV is off – switch it on first.', off: true };
  if (hb.pw && hb.pw !== 'Active') return { error: 'The TV is asleep (screen off, Quick Start+) – switch it on first.', off: true, asleep: true };   /* owner, 3 Nov */
  if (hb.ru === false) return { error: 'Locked on the TV (Staff tools › Updates from the control centre: not allowed).', locked: true };
  const S = await roomBusy(env, unit, 10);   /* the room's own guests only (13 Nov) – not the twin's SYSTEM BLOCK */
  if (S) return { error: 'has a session ' + (S.s > now ? 'starting at ' : 'until ') + clock12(S.s > now ? S.s : S.guestEnd) + ' – try after that.', busy: true };
  const cmd = { id: 'u' + now.toString(36), do: 'update', at: now, by: String(f.by || 'control centre').slice(0, 40) };
  const ok = await fetch(base + '/cmd.json', { method: 'PUT', body: JSON.stringify(cmd) }).then((r) => r.ok).catch(() => false);
  if (!ok) return { error: 'Couldn’t reach the TV database.' };
  await fetch(base + '/update.json', { method: 'PUT', body: JSON.stringify({ state: 'sent', v: hb.v || '', t: { '.sv': 'timestamp' } }) }).catch(() => null);
  return { ok: true, tv: hb.tv, from: hb.v };
}
/* ===== Key expiry (owner, 2 Nov: "warning if keys are about to expire … a 2 week warning") =====
   kv keyExp = { NAME: { label, date: 'YYYY-MM-DD' (typed by the owner), auto: 'YYYY-MM-DD' (GitHub says), ok, checked } }.
   GitHub tells its own key's expiry on every answer (header github-authentication-token-expiration), so GH_TOKEN fills in
   by itself; a date the owner types wins. Once a day (after 10:30am) the engine checks GH_TOKEN still works and warns the
   phones (booking / 1-hour alerts) 14, 7, 3 and 1 days before, on the day, and every 3 days after. */
const KEY_WARN = [14, 7, 3, 1, 0];
const keyDays = (date) => Math.round((Date.parse(date + 'T00:00:00+08:00') - Date.parse(sgDay(Date.now()) + 'T00:00:00+08:00')) / 86400e3);
async function ghSeen(env, r) {
  const x = r.headers.get('github-authentication-token-expiration'), hb = book(env), all = (await hb.kvGet('keyExp')) || {};
  const k = all.GH_TOKEN || { label: 'GitHub key (in Cloudflare)' }, t = x ? Date.parse(x.replace(' UTC', 'Z').replace(/ ([+-]\d{2})(\d{2})$/, '$1:$2').replace(' ', 'T')) : 0;
  const auto = t ? sgDay(t) : (x === null ? k.auto || null : null), ok = r.status !== 401;
  if (k.auto === auto && k.ok === ok && Date.now() - (k.checked || 0) < 3600e3) return;
  all.GH_TOKEN = Object.assign(k, { auto, ok, checked: Date.now() }); await hb.kvSet('keyExp', all);
}
async function ghCheck(env) {
  if (!env.GH_TOKEN) return { noKey: true };
  const r = await fetch('https://api.github.com/repos/donttelldadyet-prog/round2-tv-launcher', { headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'round2-book' } });
  await ghSeen(env, r); const j = await r.json().catch(() => ({}));
  return { status: r.status, push: !!(j.permissions && j.permissions.push) };
}
async function keyList(env) {
  const all = (await book(env).kvGet('keyExp')) || {};
  if (env.GH_TOKEN && !all.GH_TOKEN) all.GH_TOKEN = { label: 'GitHub key (in Cloudflare)' };
  return Object.keys(all).map((name) => { const k = all[name], date = k.date || k.auto || null; return { name, label: k.label || name, date, typed: !!k.date, auto: k.auto || null, ok: k.ok !== false, days: date ? keyDays(date) : null, checked: k.checked || 0 }; })
    .sort((a, b) => (a.days == null ? 1e9 : a.days) - (b.days == null ? 1e9 : b.days));
}
async function keyApi(env, f) {
  const hb = book(env), all = (await hb.kvGet('keyExp')) || {}, name = String(f.name || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 40);
  if (f.do === 'set') {
    if (!name) return { error: 'Give the key a name.' };
    if (f.date && !/^\d{4}-\d\d-\d\d$/.test(f.date)) return { error: 'Pick the expiry date.' };
    all[name] = Object.assign(all[name] || {}, { label: String(f.label || all[name] && all[name].label || name).slice(0, 60), date: f.date || null }); await hb.kvSet('keyExp', all);
  } else if (f.do === 'del') { if (name === 'GH_TOKEN') { if (all.GH_TOKEN) all.GH_TOKEN.date = null; } else delete all[name]; await hb.kvSet('keyExp', all); }
  else if (f.do === 'check') await ghCheck(env).catch(() => null);
  return { ok: true, keys: await keyList(env), today: sgDay(Date.now()) };
}
async function keyDaily(env) {
  const hb = book(env), now = Date.now(), sg = new Date(now + 8 * 3600e3), hm = sg.getUTCHours() * 60 + sg.getUTCMinutes(), today = sgDay(now);
  if (hm < 10 * 60 + 30 || (await hb.kvGet('keyDay')) === today) return null;
  await hb.kvSet('keyDay', today);
  const gh = await ghCheck(env).catch(() => null), sent = [];
  const tell = async (title, body, tag) => { if (!env.VAPID_JWK) return; const subs = (await hb.pushList()).filter((x) => x.kinds.includes('booking') || x.kinds.includes('soon')); for (const s of subs) await hb.pushResult(s.id, await pushOne(env, s.sub, { kind: 'booking', title, body, tag, url: '/?tab=keys' })); sent.push(title); };
  if (gh && gh.status === 401) await tell('🔑 GitHub key stopped working', 'TV setup and the menu editor can’t save. Make a new GitHub key and put it in Cloudflare (GH_TOKEN) – Keys page in the control centre.', 'key-gh-bad');
  for (const k of await keyList(env)) {
    if (k.days == null) continue;
    if (KEY_WARN.includes(k.days) || (k.days < 0 && -k.days % 3 === 0)) {
      const when = new Date(Date.parse(k.date + 'T12:00:00+08:00')).toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Singapore' }).replace(/,/g, '');
      await tell('🔑 ' + k.label + (k.days > 1 ? ' expires in ' + k.days + ' days' : k.days === 1 ? ' expires tomorrow' : k.days === 0 ? ' expires today' : ' has expired'), (k.days >= 0 ? 'Expiry: ' + when + '. Make a new one and swap it in before then' : 'Expired ' + when + '. Make a new one and swap it in now') + ' – Keys page in the control centre.', 'key-' + k.name);
    }
  }
  return { sent };
}
/* ---- 19 Nov 2026 (owner 9:59pm): MEMBER ACCOUNTS – part 1 of the PS4 login. book.round2.sg/m: join or log in (phone + PIN of
   4–8 numbers). Owner 10:23pm: an account is a CREW (a couple or a group, or just one person) with a crew name; inside it are
   PLAYERS, each with their own PS4 name, picture and saves (player = save slot members/<id>/<slot>, slots p1, p2 …, max 4).
   One crew pays for its slot (owner 10:42pm: no charge per player; maybe a $2 add-on per player for a custom PS4 name).
   Saves: whoever starts a game keeps that save in their own player (as the PS4 does) – no shared/co-op guessing (owner). Break-up: the account holder removes a player
   (PIN needed); that person joins on their own. A removed player's saves stay in the cloud (listed in m.gone) – staff can
   still recover them. Staff accounts (owner + girlfriend first) are marked "staff" (owner 18 Nov: backed up, never wiped).
   Storage: one key 'mem:<phone>' per crew + the phone list 'memlist'. The PIN is never kept plain (HMAC with the engine's
   secret + the crew's own salt); 5 wrong PINs = locked 15 min. Logged in = a signed token on the phone (no storage call to
   check it; changing the PIN logs every phone out). Putting players/pictures/saves on a PS4 = part 2 (the Round2 PS4 tile). */
const MEM_PICS = ['🎮', '🍿', '🎬', '🚀', '👻', '👑', '⭐', '🎲', '🍕', '🎧', '🐱', '⚡'];   /* old emoji pictures (players made before 20 Nov 1:40am) */
/* 20 Nov 2026 1:40am (owner: "wire up the lapy avatars first as proof of concept"): PS4 profile pictures from Lapy's Avatar
   Changer + its big pack. Helper 1.1.98 "/_avlib" uploaded Kaeden's /data/AVATARS/*.xavatar (zips of avatar.png + avatar*.dds +
   picture.* + online.json) to R2 saves/lib/av/NNNN.xavatar + index.txt. The page shows avatar.png (/m/av/NNNN.png, unzipped once,
   kept in saves/lib/avpng/). A player's pick (p.av) is unzipped into saves/members/<id>/<slot>/avatar.bin, which the helper
   puts on the PS4 profile at Load. Defaults at the join step = Lapy's own 21 (file names A2xxx). R2 only, no Durable Object calls. */
let MEM_AVIX = null, MEM_AVIX_AT = 0;
async function memAvIndex(env) {
  if (MEM_AVIX && Date.now() - MEM_AVIX_AT < 600e3) return MEM_AVIX;
  const o = env.SAVES ? await env.SAVES.get('saves/lib/av/index.txt') : null, t = o ? await o.text() : '';
  const all = t.split('\n').map((l) => l.split('\t')).filter((x) => /^\d{4}$/.test(x[0]));
  MEM_AVIX = { all: all.map((x) => x[0]), lapy: all.filter((x) => /^A\d{4}/.test(x[1] || '')).map((x) => x[0]) }; MEM_AVIX_AT = Date.now(); return MEM_AVIX;
}
async function memUnzip(buf, want) {   /* a plain zip reader (stored or deflate) – enough for .xavatar files */
  const b = new Uint8Array(buf), v = new DataView(buf); let e = -1, out = [];
  for (let i = b.length - 22; i >= Math.max(0, b.length - 70000); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('not a zip');
  let q = v.getUint32(e + 16, true);
  for (let k = 0, n = v.getUint16(e + 10, true); k < n && v.getUint32(q, true) === 0x02014b50; k++) {
    const meth = v.getUint16(q + 10, true), cs = v.getUint32(q + 20, true), nl = v.getUint16(q + 28, true), lo = v.getUint32(q + 42, true);
    const name = new TextDecoder().decode(b.subarray(q + 46, q + 46 + nl)).split('/').pop(); q += 46 + nl + v.getUint16(q + 30, true) + v.getUint16(q + 32, true);
    if (!want(name)) continue;
    const ds = lo + 30 + v.getUint16(lo + 26, true) + v.getUint16(lo + 28, true), raw = b.slice(ds, ds + cs);
    const data = meth === 0 ? raw : meth === 8 ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) : null;
    if (data) out.push({ name, data });
  }
  return out;
}
async function memAvPng(env, n) {
  if (!env.SAVES || !/^\d{4}$/.test(n)) return new Response('no', { status: 404 });
  const hd = { 'content-type': 'image/png', 'cache-control': 'public, max-age=2592000' };
  const c = await env.SAVES.get('saves/lib/avpng/' + n + '.png'); if (c) return new Response(c.body, { headers: hd });
  const z = await env.SAVES.get('saves/lib/av/' + n + '.xavatar'); if (!z) return new Response('no', { status: 404 });
  const f = await memUnzip(await z.arrayBuffer(), (x) => x === 'avatar.png' || x === 'picture.png').catch(() => []);
  const pick = f.find((x) => x.name === 'avatar.png') || f[0]; if (!pick) return new Response('no', { status: 404 });
  await env.SAVES.put('saves/lib/avpng/' + n + '.png', pick.data); return new Response(pick.data, { headers: hd });
}
async function memAvSet(env, mid, slot, n) {   /* the bundle the helper reads: "R2AV <n>\n" then per file "<name> <length>\n<bytes>" */
  const z = env.SAVES ? await env.SAVES.get('saves/lib/av/' + n + '.xavatar') : null; if (!z) return false;
  const f = await memUnzip(await z.arrayBuffer(), (x) => /^(avatar|picture)\d*\.(png|dds)$/.test(x)).catch(() => []); if (!f.length) return false;
  const te = new TextEncoder(), parts = [te.encode('R2AV ' + f.length + '\n')];
  for (const x of f) parts.push(te.encode(x.name + ' ' + x.data.length + '\n'), x.data);
  await env.SAVES.put('saves/members/' + mid + '/' + slot + '/avatar.bin', await new Blob(parts).arrayBuffer()); return true;
}
async function memAvOk(env, a) { a = String(a || ''); return /^\d{4}$/.test(a) && (await memAvIndex(env)).all.includes(a) ? a : ''; }
async function memAvDefault(env, not) { const L = await memAvIndex(env), d = L.lapy.length ? L.lapy : L.all.slice(0, 24), f = d.filter((x) => !(not || []).includes(x)); const u = f.length ? f : d; return u.length ? u[Math.floor(Math.random() * u.length)] : ''; }
const MEM_MAXP = 4;
/* 22 Nov (owner: removed player claims their saves): removing a player makes a one-time code (8 letters/numbers, 30 days). The
   removed player types it when they join (their saves become their first player) or on their own crew page (added as a new
   player). The move copies the player's list (index.txt – every save piece is listed with its full path, nothing else moves) and
   picture, and points the old place at the new one (moved:) so a PS4 still holding them tonight uploads to the new crew. */
/* who else is loaded in this room this session (same TV code, not logged out of the room); can(rep) = the PS4's helper knows /_memadd */
function memRoomCrews(mp, tk, mid) {
  const live = mp && !mp.out && tk && mp.k === tk.k && Date.now() < (mp.until || 0), L = live ? (mp.crews || [{ mid: mp.mid, crew: mp.name, main: true }]) : [];
  const v = (x) => String(x || '0').split('.').map((n) => +n || 0), ge = (a, b) => { for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); return true; };
  return { others: L.filter((x) => x.mid !== mid), mainMine: L.length ? !!(L.find((x) => x.mid === mid) || {}).main : true, can: (rep) => ge(v(rep && rep.v), [1, 1, 152]) };
}
const MEM_CLAIM_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function memClaimNew() { const b = crypto.getRandomValues(new Uint8Array(8)); let c = ''; for (const x of b) c += MEM_CLAIM_ABC[x % 32]; return c; }
const memClaimShow = (c) => c.slice(0, 4) + '-' + c.slice(4);
async function memClaimGet(hb, code) {
  const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (c.length !== 8) return null;
  const r = await hb.kvGet('claim:' + c); return r && !r.used && Date.now() < r.until ? Object.assign({}, r, { code: c }) : null;
}
async function memClaimMove(env, hb, cl, mid, slot, withPic) {
  const from = 'saves/members/' + cl.from + '/' + cl.slot + '/', to = 'saves/members/' + mid + '/' + slot + '/', now = Date.now(); let n = 0;
  if (env.SAVES) for (const f of withPic ? ['index.txt', 'avatar.bin'] : ['index.txt']) { const o = await env.SAVES.get(from + f); if (o) { await env.SAVES.put(to + f, await o.arrayBuffer()); n++; } }
  const om = cl.phone ? await hb.kvGet('mem:' + cl.phone) : null, g = om && (om.gone || []).find((x) => x.slot === cl.slot);
  if (g) g.claimed = now;
  await hb.kvMany([], [['claim:' + cl.code, Object.assign({}, cl, { used: now, to: mid + '/' + slot })], ['moved:' + cl.from + '/' + cl.slot, mid + '/' + slot]].concat(g ? [['mem:' + cl.phone, om]] : []));
  MOVED_MEMO.delete(cl.from + '/' + cl.slot); return n;
}
function memPhone(p) { let d = String(p || '').replace(/\D/g, ''); if (d.length === 8 && /^[3689]/.test(d)) d = '65' + d; return /^\d{10,15}$/.test(d) ? d : ''; }
const memB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function memMac(env, s) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode('r2mem1|' + (env.PS4_KEY || env.GM_STAFF || '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return memB64(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(s)));
}
const memWeak = (p) => /^(\d)\1+$/.test(p) || '0123456789'.includes(p) || '9876543210'.includes(p);   /* 19 Nov owner: PIN 4–8 numbers */
const memShown = (s) => String(s || '').replace(/[^A-Za-z0-9 ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16).trim();
const memCrew = (s) => String(s || '').replace(/[<>"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24).trim();
function memNorm(m) {   /* accounts made before crews (19 Nov 10:23pm) get one player from their old name/picture */
  if (!Array.isArray(m.players) || !m.players.length) m.players = [{ slot: 'p1', shown: m.shown || 'Player', pic: m.pic || 0, at: m.at }];
  if (!m.crew) m.crew = m.players[0].shown; return m;
}
/* 27 Nov (design: PS4 save screen v4 – memory card blocks): the room passport in card order; Kaeden always counts (renovation rule) */
const PASS_ORDER = ['vale', 'atlas', 'kai', 'bella', 'scarlett', 'kaeden', 'max'];
const memPass = (rooms, extra) => PASS_ORDER.filter((r) => r === 'kaeden' || r === extra || (Array.isArray(rooms) && rooms.includes(r))).join(',');
const memPub = (m) => ({ id: m.id, crew: m.crew, players: m.players.map((p) => ({ slot: p.slot, shown: p.shown, pic: p.pic || 0, av: p.av || '' })), phone: m.phone.replace(/^65(\d{8})$/, '$1').replace(/^(\d{4})(\d{4})$/, '$1 $2'), gone: (m.gone || []).filter((g) => g.code && !g.claimed && Date.now() < g.until).map((g) => ({ shown: g.shown, code: memClaimShow(g.code), until: g.until })), staff: !!m.staff, since: m.at, max: MEM_MAXP, rooms: Array.isArray(m.rooms) ? m.rooms.slice(0, 7) : [] });   /* 27 Nov: rooms = the room passport (member page v3) */
async function memTok(env, m) { const p = m.phone + '.' + (Date.now() + 180 * 86400e3).toString(36) + '.' + (m.tv || 0); return p + '.' + (await memMac(env, 'tok|' + p)).slice(0, 24); }
async function memFromTok(env, hb, t) {
  const a = String(t || '').split('.'); if (a.length !== 4) return null;
  const p = a.slice(0, 3).join('.'); if ((await memMac(env, 'tok|' + p)).slice(0, 24) !== a[3] || parseInt(a[1], 36) < Date.now()) return null;
  const m = await hb.kvGet('mem:' + a[0]); return m && String(m.tv || 0) === a[2] ? memNorm(m) : null;
}
async function memApi(env, req) {
  const f = await req.json().catch(() => ({})), act = String(f.act || ''), hb = book(env), who = req.headers.get('cf-connecting-ip') || 'x', now = Date.now();
  const ok = async (m, tok) => J(Object.assign({ ok: true, me: memPub(m), pics: MEM_PICS }, tok ? { tok: await memTok(env, m) } : {}));
  if ((act === 'join' || act === 'login') && !(await hb.gmRate('mem:' + who, 60))) return J({ error: 'Too many tries from here. Wait 10 minutes.' });
  if (act === 'join') {
    const phone = memPhone(f.phone), name = memShown(f.name), crew = memCrew(f.crew) || name, pin = String(f.pin || '');
    if (name.length < 2) return J({ error: 'Type your player name for the PS4 (2–16 letters or numbers).', field: 'jn' });   /* 22 Nov: field = which box to put the cursor back in */
    if (crew.length < 2) return J({ error: 'The crew name needs 2–24 characters – or leave it empty to use your name.', field: 'jc' });
    if (!phone) return J({ error: 'That phone number doesn’t look right.', field: 'jp' });
    /* 27 Nov (Karen 2:24am: "for pin just make it 6 digit number"): NEW PINs are exactly 6 numbers; old 4-8 number PINs still log in */
    if (!/^\d{6}$/.test(pin)) return J({ error: 'Your PIN is 6 numbers.', field: 'jk' });
    if (memWeak(pin)) return J({ error: 'Pick 6 numbers, not 123456 or all the same number.', field: 'jk' });
    if (await hb.kvGet('mem:' + phone)) return J({ error: 'This number already has an account – log in instead.', login: true, field: 'lk' });
    const cl = String(f.claim || '').trim() ? await memClaimGet(hb, f.claim) : null;
    if (String(f.claim || '').trim() && !cl) return J({ error: 'That claim code doesn’t work – check it, or leave it empty. Codes work once, for 30 days.', field: 'jx' });
    const salt = memB64(crypto.getRandomValues(new Uint8Array(9))), id = 'm' + memB64(crypto.getRandomValues(new Uint8Array(6))).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8).padEnd(8, '0');
    const av = (await memAvOk(env, f.av)) || (await memAvDefault(env));
    const m = { id, crew, phone, salt, pin: await memMac(env, 'pin|' + salt + '|' + pin), at: now, players: [{ slot: 'p1', shown: name, pic: 0, av, at: now }], staff: false, tv: 0, bad: 0, lock: 0, by: 'self' };
    if (av) await memAvSet(env, id, 'p1', av).catch(() => false);
    const list = (await hb.kvGet('memlist')) || []; if (!list.includes(phone)) list.push(phone);
    await hb.kvMany([], [['mem:' + phone, m], ['memlist', list]]);
    if (cl) { await memClaimMove(env, hb, cl, id, 'p1', false); return J(Object.assign({ ok: true, me: memPub(m), pics: MEM_PICS, tok: await memTok(env, m), claimed: cl.shown })); }
    return ok(m, true);
  }
  if (act === 'login') {
    const phone = memPhone(f.phone), pin = String(f.pin || ''), m = phone ? await hb.kvGet('mem:' + phone) : null;
    if (!m) return J({ error: 'No account with this number yet – join instead.', join: true });
    if (m.lock > now) return J({ error: `Too many wrong PINs. Try again in ${Math.ceil((m.lock - now) / 60e3)} min, or ask staff.` });
    if ((await memMac(env, 'pin|' + m.salt + '|' + pin)) !== m.pin) {
      m.bad = (m.bad || 0) + 1; let left = 5 - m.bad; if (left <= 0) { m.lock = now + 15 * 60e3; m.bad = 0; left = 0; }
      await hb.kvSet('mem:' + phone, m); return J({ error: left ? `Wrong PIN (${left} ${left === 1 ? 'try' : 'tries'} left).` : 'Wrong PIN. Locked for 15 minutes – or ask staff.' });
    }
    if (m.bad || m.lock) { m.bad = 0; m.lock = 0; await hb.kvSet('mem:' + phone, m); }
    return ok(memNorm(m), true);
  }
  const m = await memFromTok(env, hb, f.tok); if (!m) return J({ error: 'Please log in again.', out: true });
  const save = async () => { await hb.kvSet('mem:' + m.phone, m); return ok(m); };
  if (act === 'me') return ok(m);
  if (act === 'crew') { const c = memCrew(f.crew); if (c.length < 2) return J({ error: 'The crew name needs 2–24 characters.' }); m.crew = c; return save(); }
  if (act === 'player') {   /* change one player's PS4 name / picture */
    const p = m.players.find((x) => x.slot === String(f.slot)); if (!p) return J({ error: 'That player isn’t in your crew.' });
    if (f.shown !== undefined) { const s = memShown(f.shown); if (s.length < 2) return J({ error: 'The PS4 name needs 2–16 letters or numbers.' }); p.shown = s; }
    if (f.pic !== undefined && f.av === undefined) { const n = +f.pic; if (!(n >= 0 && n < MEM_PICS.length)) return J({ error: 'Pick one of the pictures.' }); p.pic = n; }
    if (f.theme !== undefined) { const t = String(f.theme); if (t && !/^[a-z0-9-]{1,24}$/.test(t)) return J({ error: 'Pick one of the themes.' }); p.theme = t; }   /* 29 Nov: per-player PS4 theme */
    if (f.av !== undefined && String(f.av) !== String(p.av || '')) { const a = await memAvOk(env, f.av); if (!a) return J({ error: 'Pick one of the pictures.' });
      if (!(await memAvSet(env, m.id, p.slot, a).catch(() => false))) return J({ error: 'That picture could not be prepared – pick another.' }); p.av = a; }
    return save();
  }
  if (act === 'claim') {   /* a member types a claim code: that removed player joins this crew with their saves */
    if (!(await hb.gmRate('memclaim:' + who, 10))) return J({ error: 'Too many tries from here. Wait 10 minutes.' });
    const cl = await memClaimGet(hb, f.code); if (!cl) return J({ error: 'That code doesn’t work – check it. Codes work once, for 30 days.' });
    if (cl.from === m.id) return J({ error: 'That player was removed from this crew – add them back with “Add a player” instead.' });
    if (m.players.length >= MEM_MAXP) return J({ error: `Your crew already has ${MEM_MAXP} players – remove one first.` });
    let s = memShown(cl.shown) || 'Player'; for (let n = 2; m.players.some((x) => x.shown.toLowerCase() === s.toLowerCase()); n++) s = memShown(cl.shown).slice(0, 14) + n;
    const used = m.players.concat(m.gone || []).map((x) => +String(x.slot).slice(1) || 0), slot = 'p' + (Math.max(0, ...used) + 1);
    await memClaimMove(env, hb, cl, m.id, slot, true);
    m.players.push({ slot, shown: s, pic: (m.players.length * 3) % MEM_PICS.length, av: cl.av || '', at: now, from: cl.from + '/' + cl.slot });
    await hb.kvSet('mem:' + m.phone, m); return J({ ok: true, me: memPub(m), pics: MEM_PICS, claimed: s });
  }
  if (act === 'addp') {
    if (m.players.length >= MEM_MAXP) return J({ error: `A crew can have up to ${MEM_MAXP} players.` });
    const s = memShown(f.shown); if (s.length < 2) return J({ error: 'The PS4 name needs 2–16 letters or numbers.' });
    if (m.players.some((x) => x.shown.toLowerCase() === s.toLowerCase())) return J({ error: 'Someone in your crew already has that name.' });
    const used = m.players.concat(m.gone || []).map((x) => +String(x.slot).slice(1) || 0);
    const slot = 'p' + (Math.max(0, ...used) + 1), av = (await memAvOk(env, f.av)) || (await memAvDefault(env, m.players.map((x) => x.av)));
    if (av) await memAvSet(env, m.id, slot, av).catch(() => false);
    m.players.push({ slot, shown: s, pic: (m.players.length * 3) % MEM_PICS.length, av, at: now });
    return save();
  }
  if (act === 'delp') {   /* account holder removes a player (break-up etc.) – PIN needed; their saves stay in the cloud for staff */
    if ((await memMac(env, 'pin|' + m.salt + '|' + String(f.pin || ''))) !== m.pin) return J({ error: 'Wrong PIN – the player was not removed.' });
    const i = m.players.findIndex((x) => x.slot === String(f.slot)); if (i < 0) return J({ error: 'That player isn’t in your crew.' });
    if (m.players.length === 1) return J({ error: 'A crew needs at least one player.' });
    const [g] = m.players.splice(i, 1), code = memClaimNew(), until = now + 30 * 86400e3;
    m.gone = (m.gone || []).concat([{ slot: g.slot, shown: g.shown, at: now, code, until }]).slice(-20);
    await hb.kvMany([], [['mem:' + m.phone, m], ['claim:' + code, { from: m.id, phone: m.phone, slot: g.slot, shown: g.shown, av: g.av || '', at: now, until }]]);
    return J({ ok: true, me: memPub(m), pics: MEM_PICS, claim: { shown: g.shown, code: memClaimShow(code), until } });
  }
  if (act === 'play') {   /* 20 Nov 12:05am: "Load <player> on this PS4" (page opened from the tile's QR) -> helper 1.1.90 /_memplay */
    const room = String(f.room || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12), want = (Array.isArray(f.slots) ? f.slots : [f.slot]).map(String);   /* 12:53am owner: tick several players, load at once (helper 1.1.94) */
    const ps = [{ slot: 'main', shown: 'Main' }].concat(m.players).filter((x) => want.includes(x.slot)).slice(0, 5), p = ps[0];   /* 1:14am owner: the room's main profile belongs to the crew too (helper 1.1.96 slot main) */
    if (!p) return J({ error: 'Tick at least one player.' });
    const map = (await hb.kvGet('ps4map')) || {}, id = Object.keys(map).find((i) => map[i] === room);
    if (!id) return J({ error: 'This room’s PS4 isn’t set up for members yet – please ask staff.' });
    const K = await hb.kvMany(['ps4poll:' + id, 'ps4cmd:' + id, 'tiletok:' + id, 'ps4fg:' + id, 'memplay:' + id, 'ps4:' + id], []), c0 = K['ps4cmd:' + id], tk = K['tiletok:' + id], fg = K['ps4fg:' + id];
    /* 20 Nov 2:55am (owner): the QR's code only works for the session it was shown in – a guest who scanned and went home can't load */
    if (!tk || !f.k || String(f.k) !== tk.k || now >= tk.until) return J({ error: 'This code has run out. Scan the code on the room’s TV again to load.', rescan: true });
    if (now - (K['ps4poll:' + id] || 0) > 3 * 60e3) return J({ error: 'The PS4 in this room isn’t answering – is it switched on?' });
    /* helper 1.1.128+ says when the Round2 tile opens/closes (ps4fg); older helpers never do, so no record = no check */
    if (fg && fg.on === 0) return J({ error: 'Open the Round2 tile on the TV first, then press Load again.', tile: false });
    if (c0 && (c0.state === 'sent' || c0.state === 'taken') && now - c0.at < 2 * 60e3) return J({ error: 'The PS4 is busy for a moment – try again in a minute.', busy: true });
    /* 22 Nov (owner: "2 members in one room, each with individual saves, is there a way we can load from each?"): another crew
       already loaded here THIS session (same code on the TV) and hasn't logged out of the room → helper 1.1.152+ "/_memadd": this
       crew's players go on the free profiles, the other crew's profiles stay as they are. Older helpers: one crew at a time. */
    const ad = memRoomCrews(K['memplay:' + id], tk, m.id), add = ad.others.length > 0 && ad.can(K['ps4:' + id]);
    if (add && ps.some((x) => x.slot === 'main') && !ad.mainMine) return J({ error: 'The room’s main profile belongs to the crew that loaded first – switch it off and pick your players.' });
    const names = ps.filter((x) => x.slot !== 'main').map((x) => x.shown).join(' + ') || m.crew, c = { cid: 'l' + now.toString(36), do: 'look', p: `/_mem${add ? 'add' : 'play'}.${m.id}.` + ps.map((x) => x.slot + '.' + x.shown.replace(/ /g, '_')).join('.'), at: now, by: 'member ' + m.id, state: 'sent', nobusy: true };
    const crews = (add ? ad.others : []).concat([{ mid: m.id, crew: m.crew, since: m.at || 0, at: now, main: add ? ad.mainMine : true }]);
    const rk = room === 'maximillion' ? 'max' : room, played = Array.isArray(m.rooms) ? m.rooms : [];   /* 27 Nov: room passport – rooms this crew has loaded saves in */
    const wr = [['ps4cmd:' + id, c], ['memplay:' + id, { name: names, cid: c.cid, at: now, until: tk.until, mid: m.id, k: tk.k, crews, pass: memPass(played, rk) }]];
    { const cat = await ps4ThemeCat(), T0 = (await hb.kvGet('memtheme:' + id)) || {}, T = {}, mine = {};   /* 29 Nov: each loaded player's PS4 theme */
      for (const x of ps) if (x.slot !== 'main') mine[x.slot] = themeCid(cat, x.theme || '', rk);
      if (add) for (const o of ad.others) if (T0[o.mid]) T[o.mid] = T0[o.mid];
      T[m.id] = mine; wr.push(['memtheme:' + id, T]); }
    if (rk && !played.includes(rk)) { m.rooms = played.concat([rk]).slice(0, 7); wr.push(['mem:' + m.phone, m]); }
    if (tk.scan && tk.scan.mid === m.id && !tk.scan.ins) { tk.scan.ins = now; wr.push(['tiletok:' + id, tk]); }   /* 27 Nov (v5): Load = the card goes into the TV */
    await hb.kvMany([], wr);   /* until (owner 20 Nov 8:01am): the tile keeps showing this member for the whole session */
    TILE_MEMO.delete(id); return J({ ok: true, sent: true, name: names, room, add });
  }
  if (act === 'loadst') {   /* 22 Nov (design review: "little feedback after Load"): the phone shows the same progress as the tile */
    const room = String(f.room || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12), map = (await hb.kvGet('ps4map')) || {}, id = Object.keys(map).find((i) => map[i] === room);
    if (!id) return J({ error: 'Unknown room.' });
    const tk = await hb.kvGet('tiletok:' + id); if (!tk || !f.k || String(f.k) !== tk.k || now >= tk.until) return J({ error: 'This code has run out.', rescan: true });   /* names only for the crew holding the room's code */
    /* 27 Nov (design v4: the memory card on the TV wakes up when a phone scans): the first loadst from this crew with the room's code
       = "phone connected" – kept on the code record the tile reads anyway (tiletok), so the tile needs no extra storage call */
    if (!tk.scan || now - tk.scan.at > 15 * 60e3 || (tk.scan.mid !== m.id && now - tk.scan.at > 60e3)) { tk.scan =   /* 27 Nov: another crew's scan from the last minute stays */ { mid: m.id, crew: tileAscii(m.crew).slice(0, 20), pass: memPass(m.rooms), at: now }; await hb.kvSet('tiletok:' + id, tk); TILE_MEMO.delete(id); }
    const t = await (await ps4Tile(env, new URL('https://x/ps4/tile?id=' + id))).json();
    const K2 = await hb.kvMany(['memplay:' + id, 'ps4:' + id], []), ad = memRoomCrews(K2['memplay:' + id], tk, m.id), can = ad.others.length > 0 && ad.can(K2['ps4:' + id]);
    return J({ ok: true, status: t.status || '', title: t.title || '', line: t.line || '', board: t.board || '', done: +t.done || 0, total: +t.total || 0,
      others: can ? ad.others.map((x) => x.crew) : [], mainok: !can || ad.mainMine, mine: !!(K2['memplay:' + id] && K2['memplay:' + id].mid === m.id), ins: !!(tk.scan && tk.scan.ins), pass: tk.scan ? tk.scan.pass : '' });
  }
  if (act === 'insert') {   /* 27 Nov (design v4): the guest swiped their memory card up on the phone – the TV slides it into the save deck now */
    const room = String(f.room || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12), map = (await hb.kvGet('ps4map')) || {}, id = Object.keys(map).find((i) => map[i] === room);
    if (!id) return J({ error: 'Unknown room.' });
    const tk = await hb.kvGet('tiletok:' + id); if (!tk || !f.k || String(f.k) !== tk.k || now >= tk.until) return J({ error: 'This code has run out.', rescan: true });
    if (tk.scan && tk.scan.mid === m.id && !tk.scan.ins) { tk.scan.ins = now; await hb.kvSet('tiletok:' + id, tk); TILE_MEMO.delete(id); }
    return J({ ok: true });
  }
  if (act === 'roomout') {   /* owner 20 Nov 8:01am: "a button to logout manually" – this member is done in this room; the tile shows the code again */
    const room = String(f.room || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12), map = (await hb.kvGet('ps4map')) || {}, id = Object.keys(map).find((i) => map[i] === room);
    if (!id) return J({ error: 'Unknown room.' });
    const K = await hb.kvMany(['tiletok:' + id, 'memplay:' + id], []), tk = K['tiletok:' + id], mp = K['memplay:' + id];
    if (!tk || !f.k || String(f.k) !== tk.k || now >= tk.until) return J({ error: 'This code has run out – nothing to log out of.', rescan: true });
    if (mp && !mp.out) { const left = (mp.crews || []).filter((x) => x.mid !== m.id);   /* 22 Nov: with two crews, only this crew leaves */
      if (left.length && mp.k === tk.k) { mp.crews = left; if (mp.mid === m.id) { mp.mid = left[left.length - 1].mid; mp.name = left[left.length - 1].crew; } } else mp.out = now;
      await hb.kvSet('memplay:' + id, mp); }
    if (tk.scan && tk.scan.mid === m.id) { tk.scan = null; await hb.kvSet('tiletok:' + id, tk); }   /* 27 Nov: the TV's memory card goes back to sleep */
    TILE_MEMO.delete(id); return J({ ok: true, room });
  }
  if (act === 'pin') {
    if ((await memMac(env, 'pin|' + m.salt + '|' + String(f.old || ''))) !== m.pin) return J({ error: 'Your current PIN is wrong.' });
    const pin = String(f.pin || ''); if (!/^\d{6}$/.test(pin)) return J({ error: 'Your PIN is 6 numbers.' }); if (memWeak(pin)) return J({ error: 'Pick 6 numbers, not 123456 or all the same number.' });   /* 27 Nov: new PINs = 6 numbers */
    m.pin = await memMac(env, 'pin|' + m.salt + '|' + pin); m.tv = (m.tv || 0) + 1; await hb.kvSet('mem:' + m.phone, m);
    return ok(m, true);
  }
  return J({ error: 'unknown' });
}
/* staff (control centre / System check): memlist · memstaff (phone, on=1|0) · memunlock (phone) · mempin (phone, pin: staff sets a new PIN, 4–8 numbers) */
async function memGm(env, hb, f) {
  const act = String(f.action || '');
  if (act === 'memlist') { const list = (await hb.kvGet('memlist')) || [], K = list.length ? await hb.kvMany(list.map((p) => 'mem:' + p), []) : {};
    return { ok: true, n: list.length, members: list.map((p) => K['mem:' + p]).filter(Boolean).map((m) => Object.assign(memPub(memNorm(m)), { full: m.phone, locked: m.lock > Date.now(), gone: m.gone || [] })) }; }
  const phone = memPhone(f.phone), m = phone ? await hb.kvGet('mem:' + phone) : null; if (!m) return { error: 'No member with that phone number.' };
  memNorm(m);
  if (act === 'memstaff') m.staff = String(f.on) === '1';
  else if (act === 'memunlock') { m.lock = 0; m.bad = 0; }
  else if (act === 'mempin') { const pin = String(f.pin || ''); if (!/^\d{6}$/.test(pin)) return { error: 'The PIN must be 6 numbers.' }; m.pin = await memMac(env, 'pin|' + m.salt + '|' + pin); m.tv = (m.tv || 0) + 1; m.lock = 0; m.bad = 0; }
  else return { error: 'unknown' };
  await hb.kvSet('mem:' + phone, m); return { ok: true, member: memPub(m) };
}
/* 20 Nov 2:20am (owner: "make it more to our theme and design style … scanning on kaeden would open a kaeden themed login or
   signup page"): each room's colour + character, the same as the TV home screens (round2-tv-launcher web/index.html ROOMS/ASSETS). */
const MEM_WIX = 'https://static.wixstatic.com/media/', MEM_LOGO = MEM_WIX + 'a46627_0c92a12b5ec442aeaaa57c744095d829~mv2.webp';
const MEM_ROOMS = {
  vale: ['Vale', '#E8436A', '#0b0914', 'a46627_a583d7ac9f5e425c8770261a9f4a5dde~mv2.webp'], kaeden: ['Kaeden', '#4DB848', '#0b0914', 'a46627_047b973fc70140b9935452a5eee426db~mv2.webp'],
  scarlett: ['Scarlett', '#F2C21B', '#0b0914', 'a46627_feafbe9bf95d4bffbea8855d66d0a63c~mv2.webp'], bella: ['Bella', '#7A5BE0', '#ffffff', 'a46627_a61b016ed61045f28c2dba9b6146e9d4~mv2.webp'],
  kai: ['Kai', '#24B49A', '#0b0914', 'a46627_2c836d63bbdd4332a4a67233df2fb631~mv2.webp'], atlas: ['Atlas', '#E9E7EF', '#0b0914', 'a46627_633e94e1767940b7a6297c4e597d25c3~mv2.webp'],
  maximillion: ['Maximillion', '#E0402F', '#ffffff', 'a46627_fb0c6ed29fdb4c74b8a4ce1a5c99050c~mv2.webp']
};
/* 22 Nov 1:30am (owner: "export the design element of the ps4 as well as the phone app to github, so that my gf who is in design
   and ui … can edit design safely, since functions are all on engine"): the member page's LOOK and every room's name / colour /
   character come from round2sg-home design/ (member.css, rooms.json) – read here, kept 5 min (15 s for a preview branch), checked,
   and the built-in copy below is used whenever a file is missing or wrong. Preview a branch: book.round2.sg/m?room=kaeden&design=<branch>. */
const DESIGN_RAW = 'https://raw.githubusercontent.com/donttelldadyet-prog/round2sg-home/', DESIGN_C = new Map();
async function designGet(name, branch) {
  const br = /^[a-z0-9][a-z0-9-]{0,39}$/.test(branch || '') ? branch : 'main', k = br + '/' + name, now = Date.now(), c = DESIGN_C.get(k);
  if (c && now - c.t < (br === 'main' ? 300e3 : 15e3)) return c.v;
  let v = null; try { const r = await fetch(DESIGN_RAW + br + '/design/' + name + '?t=' + Math.floor(now / 60e3), { headers: { 'User-Agent': 'round2-book' } }); if (r.ok) v = await r.text(); } catch (e) { v = null; }
  if (v !== null && v.length > 100000) v = null;
  const keep = v === null && c ? c.v : v; DESIGN_C.set(k, { t: now, v: keep }); if (DESIGN_C.size > 40) DESIGN_C.delete(DESIGN_C.keys().next().value); return keep;
}
async function designRooms(br) {   /* {room: [name, colour, ink, art]} – only known rooms, only valid #rrggbb colours */
  try { const j = JSON.parse((await designGet('rooms.json', br)) || ''), o = {};
    for (const [k, r] of Object.entries((j && j.rooms) || {})) if (MEM_ROOMS[k] && r && /^#[0-9a-fA-F]{6}$/.test(r.colour || '') && /^#[0-9a-fA-F]{6}$/.test(r.ink || ''))
      o[k] = [String(r.name || MEM_ROOMS[k][0]).replace(/[<>"&]/g, '').slice(0, 20), r.colour, r.ink, /^[\w~.-]{5,120}$/.test(r.art || '') ? r.art : MEM_ROOMS[k][3]];
    return o; } catch (e) { return {}; }
}
async function memDesign(u) {
  const br = u.searchParams.get('design') || 'main'; let css = await designGet('member.css', br);
  if (css && (/<\/|<script|@import|javascript:/i.test(css) || css.length > 60000)) css = null;   /* a style file only – nothing that could break out of <style> */
  return { css, rooms: await designRooms(br) };
}
const MEM_CSS = `*{box-sizing:border-box}
body{margin:0;background:radial-gradient(120% 60% at 85% -10%,color-mix(in srgb,var(--ac) 28%,transparent),transparent 62%),#06050a;background-attachment:fixed;color:#f4f1fb;font:16px/1.5 'Chakra Petch',system-ui,sans-serif;min-height:100vh}
.hero{position:relative;min-height:var(--hero-h);margin:0 0 6px;overflow:visible}.hero .logo{height:30px;display:block;margin:0 0 18px}
.hero .char{position:absolute;right:-18px;top:-8px;height:290px;pointer-events:none;-webkit-mask-image:linear-gradient(to bottom,#000 55%,transparent 98%),linear-gradient(to left,#000 60%,transparent);mask-image:linear-gradient(to bottom,#000 55%,transparent 98%);-webkit-mask-composite:source-in;mask-composite:intersect;filter:drop-shadow(0 0 28px color-mix(in srgb,var(--ac) 45%,transparent))}
.hero .room{font-family:'Press Start 2P',monospace;font-size:30px;line-height:1.15;color:var(--ac);text-shadow:0 0 18px color-mix(in srgb,var(--ac) 60%,transparent);margin:6px 0 10px;position:relative}
.hero .tag{position:relative;max-width:58%;font-size:14px;color:#cfc8e3}.hero .kick,.hero h1{position:relative}
.bar{height:4px;background:linear-gradient(90deg,var(--ac),transparent);margin:0 0 18px}
input:focus{outline:2px solid var(--ac);outline-offset:-2px}
main{max-width:460px;margin:0 auto;padding:26px 16px 40px}.px{font-family:'Press Start 2P',monospace;letter-spacing:.08em}
.kick{font-size:9px;color:#a79fbd}h1{font-family:'Press Start 2P',monospace;font-size:17px;line-height:1.5;margin:10px 0 16px}
.card{border:1px solid rgba(244,241,251,.14);border-top:4px solid var(--ac);background:#0b0914;padding:16px;margin:0 0 14px}
.tabs{display:flex;gap:8px;margin:0 0 14px}.tabs button{flex:1}label{display:block;font-size:13px;color:#a79fbd;margin:12px 0 4px}
input{width:100%;padding:12px;border:1px solid rgba(244,241,251,.25);background:#06050a;color:#f4f1fb;font:inherit;font-size:17px;border-radius:0}
button{padding:13px 14px;border:0;background:var(--ac);color:var(--ink);font:600 15px 'Chakra Petch',sans-serif;cursor:pointer;width:100%;margin-top:14px}
button.ghost{background:transparent;color:#f4f1fb;border:1px solid rgba(244,241,251,.3)}button.on{background:#f4f1fb;color:#06050a}button.sm{width:auto;padding:8px 12px;margin:0;font-size:13px}
.err{color:#ff7a7a;min-height:1.2em;margin:10px 0 0;font-size:14px}.ok{color:#7dffa8}.fine{font-size:13px;color:#a79fbd}
.pics{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-top:6px}.pics div{font-size:26px;text-align:center;padding:8px 0;border:2px solid transparent;background:#14111f;cursor:pointer}
.pics div.sel{border-color:var(--ac)}.pics div img{width:100%;display:block;aspect-ratio:1}.pics div:has(img){padding:0}.pics .more{font-size:13px;display:flex;align-items:center;justify-content:center;color:var(--ac)}.av img{width:100%;height:100%;display:block}.pl{display:flex;gap:12px;align-items:center;justify-content:space-between}.who{display:flex;gap:12px;align-items:center}
.av{font-size:30px;width:52px;height:52px;flex:none;display:flex;align-items:center;justify-content:center;background:#14111f;border:2px solid var(--ac)}
.badge{display:inline-block;font-size:9px;padding:4px 6px;background:var(--ac);color:var(--ink);margin-left:6px;vertical-align:middle}[hidden]{display:none!important}`;
function memPage(u, D) {
  const room = String(u.searchParams.get('room') || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12);
  const RM = Object.assign({}, MEM_ROOMS, (D && D.rooms) || {}), R = RM[room === 'max' ? 'maximillion' : room] || null, ac = R ? R[1] : '#f5c400', ink = R ? R[2] : '#06050a';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Round2 members</title>
<link href="https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&family=Press+Start+2P&display=swap" rel="stylesheet">
<meta name="theme-color" content="#06050a"><style>:root{--ac:${ac};--ink:${ink};--hero-h:${R ? 250 : 150}px}${D && D.css ? D.css : MEM_CSS}</style></head><body><main>
<header class="hero"><img class="logo" src="${MEM_LOGO}" alt="Round2">${R ? `<img class="char" src="${MEM_WIX + R[3]}" alt="">` : ''}
<div class="kick px">ROUND2 MEMBERS</div>${R ? `<div class="room" role="heading" aria-level="1">${R[0].toUpperCase()}</div><div class="tag">Join or log in – your crew’s saves, names and pictures load onto this room’s PS4.</div>` : '<h1>Your Round2<br>game crew</h1>'}</header><div class="bar"></div>
<section id="out"><div class="tabs"><button id="tJ" class="on" aria-pressed="true">Join</button><button id="tL" class="ghost" aria-pressed="false">Log in</button></div>
<div class="card"><div id="fJ"><label for="jn">Your player name on the PS4 (2–16 letters or numbers)</label><input id="jn" autocomplete="nickname" maxlength="16">
<label for="jc">Crew name (optional) – your couple or group name. Leave it empty to use your player name.</label><input id="jc" maxlength="24">
<div id="jpw" hidden><label id="jpl">Your picture on the PS4</label><div class="pics" id="jpics" role="radiogroup" aria-labelledby="jpl"></div><div id="jpbar"></div></div>
<label for="jp">Phone number</label><input id="jp" inputmode="tel" autocomplete="tel" placeholder="9123 4567">
<label for="jk">Pick a PIN (4 to 8 numbers)</label><input id="jk" inputmode="numeric" maxlength="8" type="password" autocomplete="new-password">
<label for="jk2">PIN again</label><input id="jk2" inputmode="numeric" maxlength="8" type="password" autocomplete="new-password">
<details id="jxw"><summary>Removed from a crew? Got a claim code?</summary><label for="jx">Claim code (8 letters/numbers) – your saves come with you</label><input id="jx" maxlength="9" autocapitalize="characters" autocomplete="off" placeholder="ABCD-2345"></details>
<button id="jb">Join Round2</button><p class="fine">You can add the rest of your crew after joining – each player gets their own name, picture and saves. Your saves follow you to any Round2 room.</p></div>
<div id="fL" hidden><label for="lp">Phone number</label><input id="lp" inputmode="tel" autocomplete="tel" placeholder="9123 4567">
<label for="lk">PIN</label><input id="lk" inputmode="numeric" maxlength="8" type="password" autocomplete="current-password"><button id="lb">Log in</button>
<p class="fine">Forgot your PIN? <a href="https://wa.me/6591625767?text=Hi%20Round2%2C%20I%20forgot%20my%20member%20PIN.%20My%20phone%20number%20is%20" target="_blank" rel="noopener" style="color:var(--ac);font-weight:600">WhatsApp us</a></p></div><p class="err" role="alert" id="e1"></p></div></section>
<section id="in" hidden><div class="card"><div class="fine">CREW<span class="badge px" id="bd"></span></div><label for="cr">Crew name</label><input id="cr" maxlength="24">
<div class="fine" id="ph" style="margin-top:10px"></div></div>
<div id="pls"></div>
<div class="card" id="gonec" hidden tabindex="-1"><b>Removed players</b><p class="fine">Give each one their code. When they join Round2 with their own phone and type it, their saves move to their own account. Codes work once, for 30 days.</p><div id="gonel"></div></div>
<div class="card" id="savec"><button id="svall">Save changes</button><p class="err" role="alert" id="e0"></p></div>
<div class="card" id="playc" hidden><b id="playh"></b><p class="fine">Switch on everyone who’s playing. Each player’s saves come back into the same profile they used last time.</p><p class="fine share" id="rshare" hidden></p><div id="playb"></div><p class="err" role="alert" id="e5"></p>
<div id="lprog" hidden><div class="lbar" style="height:10px;background:rgba(255,255,255,.12);margin:12px 0 6px;overflow:hidden"><i id="lpbar" style="display:block;height:100%;width:0;background:var(--ac);transition:width .6s"></i></div><p class="fine" id="lptx" aria-live="polite"></p><div class="lst" id="lpl"></div></div></div>
<div class="card" id="addc"><b>Add a player</b><label for="an">Their name on the PS4</label><input id="an" maxlength="16"><button class="ghost" id="ab">Add player</button>
<p class="err" role="alert" id="e4"></p></div>
<div class="card" id="clmc"><b>Got a claim code?</b><p class="fine">Someone was removed from another crew and is joining yours – type their code and they come with their saves.</p><label for="cx">Claim code</label><input id="cx" maxlength="9" autocapitalize="characters" autocomplete="off" placeholder="ABCD-2345"><button class="ghost" id="cb">Add with their saves</button><p class="err" role="alert" id="e7"></p></div>
<div class="card"><b>Change PIN</b><label for="po">Current PIN</label><input id="po" inputmode="numeric" maxlength="8" type="password" autocomplete="current-password">
<label for="pn">New PIN (4 to 8 numbers)</label><input id="pn" inputmode="numeric" maxlength="8" type="password"><button class="ghost" id="pb">Change PIN</button><p class="err" role="alert" id="e3"></p></div>
<p class="fine">In the room: open the Round2 tile on the PS4, scan the code, choose who’s playing – each player’s saves, name and picture load in.</p>
<button class="ghost" id="lo">Log out</button></section>
<div id="avb" hidden role="dialog" aria-modal="true" aria-labelledby="avbh" style="position:fixed;inset:0;z-index:50;background:rgba(6,5,10,.97);overflow:auto;padding:16px"><div style="max-width:560px;margin:0 auto">
<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px"><b id="avbh">All pictures</b><button type="button" class="ghost sm" id="avbx">Close</button></div>
<div class="pics" id="avbg" role="radiogroup" aria-labelledby="avbh"></div>
<div class="picbar" style="display:flex;gap:8px;align-items:center;justify-content:space-between;margin-top:12px"><button type="button" class="ghost sm" id="avbp">‹ Back</button><span class="fine" id="avbn" aria-live="polite"></span><button type="button" class="ghost sm" id="avbnx">Next ›</button></div></div></div>
<script>
var $=function(i){return document.getElementById(i)},T=null,P=[],M=null,sel={},AV={all:[],lapy:[]},JAV='',MORE={},SET={},BRW=null;
function avu(n){return '/m/av/'+n+'.png'}function face(p){return p.av?'<img src="'+avu(p.av)+'" alt="">':(P[p.pic]||'')}
/* 22 Nov (owner: "the LAPY avatars randomise … different avatars every time we log in" + "the more button seems endless"): 12
   pictures, mixed from Lapy's 21 and the big pack, new every time the page opens; Shuffle = 12 new ones; Browse all = pages of 24 */
function shuf(a){for(var i=a.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1)),t=a[i];a[i]=a[j];a[j]=t}return a}
function pickSet(key,fresh){var old=SET[key]||[],L=shuf(AV.lapy.filter(function(x){return old.indexOf(x)<0})),A=shuf(AV.all.filter(function(x){return AV.lapy.indexOf(x)<0&&old.indexOf(x)<0}));if(L.length<7)L=L.concat(shuf(AV.lapy.slice()));SET[key]=shuf(L.slice(0,7).concat(A.slice(0,5)));return SET[key]}
function grid(cur,key){var list=(SET[key]||pickSet(key)).slice();if(cur&&list.indexOf(cur)<0)list=[cur].concat(list.slice(0,11));
var on=list.indexOf(cur)<0?0:list.indexOf(cur);return list.map(function(a,i){return '<div data-a="'+a+'" class="'+(a===cur?'sel':'')+'" role="radio" aria-checked="'+(a===cur)+'" aria-label="Picture '+(i+1)+'" tabindex="'+(i===on?0:-1)+'"><img loading="lazy" src="'+avu(a)+'" alt=""></div>'}).join('')}
function picbar(key){return AV.all.length?'<div class="picbar" style="display:flex;gap:8px;margin-top:8px"><button type="button" class="ghost sm" data-shuf="'+key+'">\u{1F3B2} Shuffle</button><button type="button" class="ghost sm" data-brw="'+key+'">Browse all '+AV.all.length+'</button></div>':''}
function brw(key,page){var cur=key==='j'?JAV:sel[key],per=24,n=Math.max(1,Math.ceil(AV.all.length/per));if(page==null){var ix=AV.all.indexOf(cur);page=ix<0?0:Math.floor(ix/per)}page=(page+n)%n;BRW={key:key,page:page};
var list=AV.all.slice(page*per,page*per+per);$('avbg').innerHTML=list.map(function(a,i){return '<div data-a="'+a+'" class="'+(a===cur?'sel':'')+'" role="radio" aria-checked="'+(a===cur)+'" aria-label="Picture '+(page*per+i+1)+'" tabindex="'+((a===cur||(list.indexOf(cur)<0&&!i))?0:-1)+'"><img loading="lazy" src="'+avu(a)+'" alt=""></div>'}).join('');
$('avbn').textContent='Page '+(page+1)+' of '+n;var w=$('avb');if(w.hidden){w.hidden=false;document.body.style.overflow='hidden'}var f=$('avbg').querySelector('[tabindex="0"]');if(f)f.focus()}
function brwClose(){var k=BRW&&BRW.key;$('avb').hidden=true;document.body.style.overflow='';BRW=null;var b=document.querySelector('[data-brw="'+k+'"]');if(b)b.focus()}
$('avbx').onclick=brwClose;$('avbp').onclick=function(){brw(BRW.key,BRW.page-1)};$('avbnx').onclick=function(){brw(BRW.key,BRW.page+1)};
$('avb').addEventListener('keydown',function(e){if(e.key==='Escape')brwClose()});
$('avbg').onclick=function(e){var d=e.target.closest('[data-a]');if(!d||!BRW)return;var k=BRW.key,a=d.dataset.a;if(k==='j'){JAV=a;jp()}else{sel[k]=a;var c=document.querySelector('[data-s="'+k+'"]');if(c){c.querySelector('.pics').innerHTML=grid(a,k);c.querySelector('.av').innerHTML='<img src="'+avu(a)+'" alt="">'}}brwClose()};
document.addEventListener('click',function(e){var t=e.target.closest&&e.target.closest('[data-shuf],[data-brw]');if(!t)return;var k=t.dataset.shuf||t.dataset.brw;if(t.dataset.brw){brw(k);return}pickSet(k,1);if(k==='j')jp();else{var c=document.querySelector('[data-s="'+k+'"]');if(c)c.querySelector('.pics').innerHTML=grid(sel[k],k)}});
function jp(){$('jpw').hidden=!AV.all.length;$('jpics').innerHTML=grid(JAV,'j');var pb=$('jpbar');if(pb)pb.innerHTML=picbar('j')}try{T=localStorage.getItem('r2.mem')}catch(e){}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(o){if(T)o.tok=T;return fetch('/m/api',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json()}).catch(function(){return{error:'No connection – try again.'}})}
function keep(t){T=t;try{localStorage.setItem('r2.mem',t)}catch(e){}}
function tab(j){$('fJ').hidden=!j;$('fL').hidden=j;$('tJ').className=j?'on':'ghost';$('tL').className=j?'ghost':'on';$('tJ').setAttribute('aria-pressed',!!j);$('tL').setAttribute('aria-pressed',!j);$('e1').textContent=''}
$('tJ').onclick=function(){tab(1)};
$('jpics').onclick=function(e){var d=e.target.closest('[data-a]');if(d){JAV=d.dataset.a;jp()}};
fetch('/m/av/list').then(function(r){return r.json()}).then(function(r){AV=r;if(!JAV)JAV=AV.lapy[Math.floor(Math.random()*AV.lapy.length)]||AV.all[0]||'';jp();if(M)show({me:M})}).catch(function(){});$('tL').onclick=function(){tab(0)};
function show(r){if(r.pics)P=r.pics;M=r.me;$('out').hidden=true;$('in').hidden=false;$('cr').value=M.crew;$('bd').textContent=M.staff?'STAFF':'MEMBER';
$('ph').textContent='Phone '+M.phone+' · '+M.players.length+' of '+M.max+' players';$('addc').hidden=$('clmc').hidden=M.players.length>=M.max;
var G=M.gone||[];$('gonec').hidden=!G.length;$('gonel').innerHTML=G.map(function(g){return '<div class="gone" style="margin-top:10px"><b>'+esc(g.shown)+'</b> – code <span class="code px" style="color:var(--ac);letter-spacing:1px">'+esc(g.code)+'</span> <span class="fine">until '+new Date(g.until).toLocaleDateString('en-SG',{day:'numeric',month:'short'})+'</span></div>'}).join('');
$('pls').innerHTML=M.players.map(function(p){sel[p.slot]=p.av||p.pic;return '<div class="card" data-s="'+p.slot+'"><div class="pl"><div class="who"><div class="av">'+face(p)+'</div><b>'+esc(p.shown)+'</b></div>'+
(M.players.length>1?'<button class="ghost sm" data-del="1" aria-label="Remove '+esc(p.shown)+'">Remove</button>':'')+'</div><label for="n-'+p.slot+'">Name on the PS4</label><input id="n-'+p.slot+'" data-n="1" maxlength="16" value="'+esc(p.shown)+'">'+
'<label id="pl-'+p.slot+'">Picture on the PS4</label><div class="pics" role="radiogroup" aria-labelledby="pl-'+p.slot+'">'+(AV.all.length?grid(p.av,p.slot):P.map(function(x,i){return '<div data-i="'+i+'" class="'+(i===p.pic?'sel':'')+'" role="radio" aria-checked="'+(i===p.pic)+'" aria-label="Picture '+(i+1)+'" tabindex="'+(i===p.pic||(p.pic<0&&!i)?0:-1)+'">'+x+'</div>'}).join(''))+'</div>'+picbar(p.slot)+
'<div class="rmc" hidden></div><p class="err" role="alert"></p></div>'}).join('');play()}
var ROOM=new URLSearchParams(location.search).get('room')||'',KEY=new URLSearchParams(location.search).get('k')||'';
/* 22 Nov (owner: two crews in one room): ask once who else is loaded here this session – their profiles stay as they are */
var RS=null;function roomst(){if(!ROOM||!KEY||!M)return;api({act:'loadst',room:ROOM,k:KEY}).then(function(r){if(!r.ok)return;RS=r;var o=(r.others||[]).join(' and '),n=$('rshare');
if(n){n.hidden=!o;n.textContent=o?o+(r.others.length>1?' are':' is')+' also playing in this room. Your players go on the free Player profiles – theirs stay as they are.':''}
var mn=document.querySelector('[data-tick=main]');if(mn&&!r.mainok){mn.checked=false;mn.closest('label').hidden=true}})}
function play(){if(!ROOM||!M){$('playc').hidden=true;return}$('playc').hidden=false;$('playh').textContent='Choose who’s playing on '+ROOM.toUpperCase();
if(!KEY){$('playb').innerHTML='<p class="fine">To load your saves, open the Round2 tile on this room’s PS4 and scan its code.</p>';return}
$('playb').innerHTML=[{slot:'main',shown:ROOM.toUpperCase()+' (main profile)',pic:-1}].concat(M.players).map(function(p){return '<label style="display:flex;gap:12px;align-items:center;font-size:18px;color:#f4f1fb;margin:10px 0"><input type="checkbox" data-tick="'+p.slot+'" checked style="width:26px;height:26px"> <span class="av" style="width:36px;height:36px;font-size:20px;border-width:1px">'+(p.slot==='main'?'🏠':face(p))+'</span> '+esc(p.shown)+'</label>'}).join('')+'<button data-go="1">Load saves</button><p class="fine">Everything played in this room – the main profile and Player 1-4 – is saved to your crew after the session.</p><button class="ghost" data-rout="1">Log out of '+esc(ROOM.toUpperCase())+'</button>';roomst()}
$('playb').onclick=function(e){if(e.target.closest('[data-rout]')){var e6=$('e5');e6.className='err';api({act:'roomout',room:ROOM,k:KEY}).then(function(r){if(r.error){e6.textContent=r.error;return}e6.className='err ok';e6.textContent='Logged out of '+ROOM.toUpperCase()+'. The TV shows the code again for the next members.'});return}var b=e.target.closest('[data-go]');if(!b)return;var e5=$('e5');e5.className='err';e5.textContent='';var sl=[].map.call(document.querySelectorAll('[data-tick]:checked'),function(x){return x.dataset.tick});if(!sl.length){e5.textContent='Switch on at least one player.';return}b.disabled=true;
api({act:'play',room:ROOM,slots:sl,k:KEY}).then(function(r){b.disabled=false;if(r.error){e5.textContent=r.error;if(r.out)out();return}e5.className='err ok';e5.textContent='Sent! Loading '+r.name+'’s saves – watch here or on the TV.';prog(1)})};
/* 22 Nov (design review): the phone follows the load like the tile does – profiles ready, the bar, then what to do */
var PT=null,PN=0,PSEEN=0;function prog(start){if(start){PN=0;PSEEN=0;$('lprog').hidden=false;$('lpbar').style.width='3%';$('lptx').textContent='Starting…';$('lpl').innerHTML=''}clearTimeout(PT);if(++PN>80)return;
api({act:'loadst',room:ROOM,k:KEY}).then(function(r){if(r.error){if(r.rescan){$('lptx').textContent='';return}PT=setTimeout(prog,4000);return}var B=(r.board||'').split('|').filter(Boolean).map(function(x){var f=x.split('~');return{st:f[0],cur:f[1],tgt:f[2]||f[1],who:f[3]||''}}),pl=B.filter(function(b){return 'wldf'.indexOf(b.st)>=0}),nd=pl.filter(function(b){return b.st==='d'||b.st==='f'}).length,li=pl.filter(function(b){return b.st==='l'})[0],cl=B.filter(function(b){return b.st==='c'}).length;
if(r.status==='loading')PSEEN=1;var nt=pl.length,fr=nt?(nd+(li&&r.total?Math.min(r.done/r.total,.95):0))/nt:0,fin=r.status==='done'&&(PSEEN||(nt&&nd===nt));
$('lpbar').style.width=Math.max(3,Math.round((fin?1:fr)*100))+'%';
$('lpl').innerHTML=pl.map(function(b){var t=b.st==='d'?'✓ ready':b.st==='f'?'ready – some games failed, staff will check':b.st==='l'?'loading saves…':'waiting';return '<div class="fine">'+esc(b.who||b.tgt)+' – '+t+'</div>'}).join('');
if(fin){$('lptx').textContent='All set! Press the PS button on the controller and pick your profile.';$('e5').textContent='';return}
if(/^Sorry/.test(r.title||'')){$('lptx').textContent=r.title+' '+(r.line||'');return}
$('lptx').textContent=nt?(nd+' of '+nt+' profile'+(nt>1?'s':'')+' ready'+(cl&&!li?' – getting the profiles ready first':'')):(r.status==='loading'||r.status==='reset'?'Getting the room ready…':'Waiting for the PS4…');PT=setTimeout(prog,3500)})}
$('pls').onclick=function(e){var c=e.target.closest('[data-s]');if(!c)return;var s=c.dataset.s,er=c.querySelector('.err');
var a=e.target.closest('[data-a]');if(a){sel[s]=a.dataset.a;[].forEach.call(c.querySelectorAll('.pics [data-a]'),function(x){var on=x.dataset.a===sel[s];x.className=on?'sel':'';x.setAttribute('aria-checked',on);x.tabIndex=on?0:-1});c.querySelector('.av').innerHTML='<img src="'+avu(sel[s])+'" alt="">';return}

var d=e.target.closest('[data-i]');if(d){sel[s]=+d.dataset.i;[].forEach.call(c.querySelectorAll('.pics div'),function(x){var on=+x.dataset.i===sel[s];x.className=on?'sel':'';x.setAttribute('aria-checked',on);x.tabIndex=on?0:-1});c.querySelector('.av').textContent=P[sel[s]];return}
var rm=c.querySelector('.rmc'),nm=c.querySelector('b').textContent;
if(e.target.dataset.del){rm.hidden=false;rm.innerHTML='<p class="fine">Remove '+esc(nm)+' from your crew? You’ll get a code to give them – with it, they take their saves to their own Round2 account.</p><label for="rp-'+s+'">Your PIN</label><input id="rp-'+s+'" type="password" inputmode="numeric" maxlength="8" autocomplete="current-password"><button class="ghost" data-rmgo="1">Remove '+esc(nm)+'</button> <button class="ghost" data-rmno="1">Keep '+esc(nm)+'</button>';$('rp-'+s).focus();return}
if(e.target.dataset.rmno){rm.hidden=true;rm.innerHTML='';c.querySelector('[data-del]').focus();return}
if(e.target.dataset.rmgo){var pin=$('rp-'+s).value;if(!pin){er.textContent='Type your PIN to remove '+nm+'.';$('rp-'+s).focus();return}
api({act:'delp',slot:s,pin:pin}).then(function(r){if(r.error){er.textContent=r.error;var q=$('rp-'+s);if(q){q.value='';q.focus()}if(r.out)out();return}show(r);$('gonec').hidden=false;$('gonec').focus();$('gonec').scrollIntoView({block:'center'})})}};
/* 22 Nov (design review): pictures work with a keyboard – arrows move, Enter/Space picks; "More pictures" like a button */
document.addEventListener('keydown',function(e){var t=e.target;if(!t||!t.closest)return;var r=t.closest('.pics [role=radio]'),mo=t.closest('.pics [data-more]');
if(mo&&(e.key==='Enter'||e.key===' ')){e.preventDefault();mo.click();return}if(!r)return;
if(e.key==='Enter'||e.key===' '){e.preventDefault();r.click();var g=r.parentNode.querySelector('[data-a="'+r.dataset.a+'"],[data-i="'+r.dataset.i+'"]');if(g)g.focus();return}
var k={ArrowRight:1,ArrowDown:1,ArrowLeft:-1,ArrowUp:-1}[e.key];if(!k)return;e.preventDefault();var L=[].slice.call(r.parentNode.querySelectorAll('[role=radio]')),n=L[(L.indexOf(r)+k+L.length)%L.length];L.forEach(function(x){x.tabIndex=x===n?0:-1});n.focus()});
$('svall').onclick=function(){var e=$('e0'),b=$('svall');e.className='err';e.textContent='';var jobs=[];if($('cr').value.trim()!==M.crew)jobs.push({o:{act:'crew',crew:$('cr').value},f:'cr'});
M.players.forEach(function(p){var c=document.querySelector('[data-s="'+p.slot+'"]');if(!c)return;var nv=c.querySelector('[data-n]').value,o={act:'player',slot:p.slot,shown:nv};var sv=sel[p.slot],ov=p.av||p.pic;if(typeof sv==='string'&&sv)o.av=sv;else o.pic=sv;if(nv.trim()!==p.shown||sv!==ov)jobs.push({o:o,f:'n-'+p.slot,nm:p.shown})});
if(!jobs.length){e.className='err ok';e.textContent='Nothing to save – no changes.';return}busy(b,1,'Saving…');var last=null;
(function next(i){if(i>=jobs.length){busy(b,0,'Save changes');if(last)show(last);var e2=$('e0');e2.className='err ok';e2.textContent='Saved.';return}
api(jobs[i].o).then(function(r){if(r.error){busy(b,0,'Save changes');if(last)show(last);var e2=$('e0');e2.className='err';e2.textContent=(jobs[i].nm?jobs[i].nm+': ':'')+r.error;var q=$(jobs[i].f);if(q){q.setAttribute('aria-invalid','true');q.focus()}if(r.out)out();return}last=r;next(i+1)})})(0)};
function busy(b,on,t){b.disabled=on;if(t)b.textContent=t}
document.addEventListener('input',function(e){if(e.target&&e.target.removeAttribute)e.target.removeAttribute('aria-invalid')});
$('jb').onclick=function(){var e=$('e1');e.textContent='';if($('jk').value!==$('jk2').value){e.textContent='The two PINs are not the same.';$('jk2').setAttribute('aria-invalid','true');$('jk2').focus();return}
busy($('jb'),1,'Joining…');api({act:'join',crew:$('jc').value,name:$('jn').value,phone:$('jp').value,pin:$('jk').value,av:JAV,claim:$('jx').value}).then(function(r){busy($('jb'),0,'Join Round2');
if(r.error){e.textContent=r.error;if(r.login){$('lp').value=$('jp').value;tab(0)}if(r.field==='jx')$('jxw').open=true;var q=$(r.field||'jn');if(q){q.setAttribute('aria-invalid','true');q.focus()}return}keep(r.tok);show(r);if(r.claimed){var e0=$('e0');e0.className='err ok';e0.textContent='Welcome! '+r.claimed+'’s saves are now on your account.'}})};
$('lb').onclick=function(){var e=$('e1');e.textContent='';busy($('lb'),1,'Logging in…');api({act:'login',phone:$('lp').value,pin:$('lk').value}).then(function(r){busy($('lb'),0,'Log in');
if(r.error){e.textContent=r.error;if(r.join){$('jp').value=$('lp').value;tab(1);$('jn').focus()}else{$('lk').value='';$('lk').focus()}return}keep(r.tok);show(r)})};

$('ab').onclick=function(){var e=$('e4');e.className='err';e.textContent='';api({act:'addp',shown:$('an').value}).then(function(r){if(r.error){e.textContent=r.error;if(r.out)out();return}$('an').value='';show(r)})};
$('cb').onclick=function(){var e=$('e7');e.className='err';e.textContent='';busy($('cb'),1,'Adding…');api({act:'claim',code:$('cx').value}).then(function(r){busy($('cb'),0,'Add with their saves');
if(r.error){e.textContent=r.error;$('cx').setAttribute('aria-invalid','true');$('cx').focus();if(r.out)out();return}$('cx').value='';show(r);e.className='err ok';e.textContent=r.claimed+' joined your crew with their saves.'})};
$('pb').onclick=function(){var e=$('e3');e.className='err';e.textContent='';api({act:'pin',old:$('po').value,pin:$('pn').value}).then(function(r){
if(r.error){e.textContent=r.error;if(r.out)out();return}keep(r.tok);$('po').value=$('pn').value='';e.className='err ok';e.textContent='PIN changed. Other phones are logged out.'})};
function out(){T=null;try{localStorage.removeItem('r2.mem')}catch(e){}$('in').hidden=true;$('out').hidden=false}
$('lo').onclick=out;
if(T)api({act:'me'}).then(function(r){if(r.ok)show(r);else out()});
</script></main></body></html>`;
}
const MEM2_CSS = `*{box-sizing:border-box}
html{background:#09080d}
body{margin:0;color:#f4f1fb;font:16px/1.45 'Chakra Petch',system-ui,sans-serif;min-height:100vh;background:#09080d}
.glow{position:fixed;inset:0;pointer-events:none;background:radial-gradient(420px 300px at 70% 6%,color-mix(in srgb,var(--ac) 33%,transparent),transparent 70%)}
.tex{position:fixed;inset:0;pointer-events:none;background-image:radial-gradient(rgba(255,255,255,.07) 1px,transparent 1.4px);background-size:8px 8px;-webkit-mask-image:radial-gradient(420px 320px at 70% 6%,#000,transparent 75%);mask-image:radial-gradient(420px 320px at 70% 6%,#000,transparent 75%)}
main{position:relative;max-width:440px;margin:0 auto;padding:24px 20px 40px}
.px{font-family:'Press Start 2P',monospace}
.logo{height:24px;display:block}
.kick{font-size:9px;color:#bdb5d3;letter-spacing:.2em;margin-top:20px}
.kick b{color:var(--ac);font-weight:400}
h1{font-size:28px;font-weight:400;line-height:1.1;margin:8px 0 0}
.sub{font-size:14px;color:#d9d3ea;margin-top:6px;line-height:1.4}
.tabs{display:flex;gap:8px;margin:16px 0 14px;position:relative}
.tabs button{flex:1;padding:11px;font:600 15px 'Chakra Petch',sans-serif;background:transparent;color:#f4f1fb;border:1px solid rgba(244,241,251,.28);border-radius:0;cursor:pointer;position:relative;z-index:1;transition:color .2s}
.tabs button.on{color:#09080d}
.tabs .pill{position:absolute;top:0;bottom:0;left:0;width:calc(50% - 4px);background:#f4f1fb;transition:transform .3s cubic-bezier(.2,0,0,1)}
.tabs.r .pill{transform:translateX(calc(100% + 8px))}
.cd{position:relative;width:100%;aspect-ratio:1.586;border-radius:13px;padding:13px 15px;overflow:hidden;display:flex;flex-direction:column;justify-content:space-between;box-shadow:0 8px 22px rgba(0,0,0,.55);border:1px solid rgba(255,255,255,.16);background:linear-gradient(160deg,#3b3b41,#2a2a2f 60%);color:#dcdbe1}
.cd.staff{border-color:rgba(214,180,106,.4);background:linear-gradient(160deg,#3e3421,#2a2316 60%);color:#dcbf7c}
.dots{position:absolute;inset:0;background-image:radial-gradient(rgba(255,255,255,.1) 1px,transparent 1.5px);background-size:7px 7px;-webkit-mask-image:linear-gradient(120deg,transparent 35%,#000 100%);mask-image:linear-gradient(120deg,transparent 35%,#000 100%)}
.edge{position:absolute;inset:4px;border-radius:9px;border:1px solid rgba(255,255,255,.07)}
.shine{position:absolute;inset:0;background:linear-gradient(110deg,transparent 40%,rgba(255,255,255,.18) 50%,transparent 60%);background-size:300% 100%;background-position:120% 0}
.rw{position:relative;display:flex;justify-content:space-between;align-items:baseline;gap:10px}
.tn{font-size:12px;letter-spacing:.3em}
.chip{position:relative;width:30px;height:23px;border-radius:4px;border:1px solid currentColor;opacity:.45}
.clogo{height:12px;opacity:.8}
.cn{font-family:'Press Start 2P',monospace;font-size:12px;line-height:1.6;word-break:break-word}
.cs{font-size:11px;letter-spacing:.15em;opacity:.7;margin-top:3px}
.ccard{margin:14px 0 12px}
label.lb{display:block;font-size:13px;color:#bdb5d3;margin:12px 0 6px}
input.fld{width:100%;height:44px;border:1px solid rgba(244,241,251,.22);background:rgba(9,8,13,.6);padding:10px 12px;font:inherit;font-size:16px;color:#f4f1fb;border-radius:0;outline:none;transition:border-color .2s}
input.fld:focus{border-color:var(--ac)}
input.fld[aria-invalid=true]{border-color:#ff8fa8}
.btn{display:block;width:100%;margin-top:16px;padding:13px;border:0;border-radius:0;background:var(--ac);color:var(--ink);font:600 16px 'Chakra Petch',sans-serif;cursor:pointer;transition:transform .1s}
.btn:active{transform:scale(.98)}
.btn:disabled{opacity:.6}
.btn.ghost{background:transparent;color:#f4f1fb;border:1px solid rgba(244,241,251,.3)}
.link{color:var(--ac);font:inherit;font-weight:600;text-decoration:none;cursor:pointer;background:none;border:0;padding:0}
.link.dim{color:#bdb5d3}
.note{font-size:13px;color:#bdb5d3;margin-top:10px}
.err{font-size:13px;color:#ff8fa8;min-height:18px;margin-top:6px}
.err.ok{color:#7dffa8}
.steps{display:flex;gap:6px;margin-top:10px}.steps i{flex:1;height:3px;background:rgba(244,241,251,.18)}.steps i.on{background:var(--ac)}
.stepl{font-size:12px;color:#bdb5d3;margin-top:14px}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px 10px}
.grid button{position:relative;display:block;width:100%;padding:4px;margin:0;border:0;border-radius:50%;background:none;cursor:pointer;transition:transform .12s}
.grid button img{display:block;width:100%;height:auto;aspect-ratio:1/1;object-fit:cover;border-radius:50%}
.grid button::before{content:"";position:absolute;inset:0;border-radius:50%;box-shadow:0 0 0 2px transparent;transition:box-shadow .15s}
.grid button.on::before{box-shadow:0 0 0 3px var(--ac)}
.grid button.on::after{content:"\\2713";position:absolute;right:-2px;bottom:-2px;width:22px;height:22px;border-radius:50%;background:var(--ac);color:var(--ink);font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;border:2px solid #121019}
.grid button:active{transform:scale(.94)}
.picbar{display:flex;justify-content:center;gap:22px;margin-top:12px}
.box{margin-top:18px;border:1px solid rgba(244,241,251,.14);border-top:3px solid var(--ac);background:rgba(11,9,20,.7);padding:16px}
.boxh{font-size:16px;font-weight:600}
.boxh b{color:var(--ac);font-weight:600}
.pls{display:flex;flex-direction:column;gap:8px;margin-top:12px}
.pl{display:flex;gap:12px;align-items:center;font-size:16px;padding:4px 0}
.pl .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.pl.off .nm{color:#bdb5d3}
.pl .nm small{display:block;font-size:12px;color:#8f88a3;margin-top:1px}
.pl img,.pl .ri{width:36px;height:36px;border-radius:50%;object-fit:cover;flex:none}
.pl .ri{background:var(--ac);color:var(--ink);display:inline-flex;align-items:center;justify-content:center;font-family:'Press Start 2P',monospace;font-size:12px}
.pl .em{width:36px;height:36px;border-radius:50%;background:#14111f;display:inline-flex;align-items:center;justify-content:center;font-size:20px;flex:none}
.chk{width:24px;height:24px;flex:none;border:1px solid #bdb5d3;display:inline-flex;align-items:center;justify-content:center;transition:background .2s,border-color .2s;cursor:pointer;background:none;padding:0;border-radius:0}
.chk svg{width:15px;height:15px;stroke:var(--ink);stroke-width:3;fill:none;stroke-dasharray:20;stroke-dashoffset:20;transition:stroke-dashoffset .25s ease-out .05s}
.chk[aria-checked=true]{background:var(--ac);border-color:var(--ac)}.chk[aria-checked=true] svg{stroke-dashoffset:0}
.plh{font-size:12px;color:#8f88a3;margin:4px 0 0;letter-spacing:.04em}
.share{font-size:13px;color:#bdb5d3;margin-top:8px}
.lbar{height:4px;background:rgba(244,241,251,.15);margin-top:12px;overflow:hidden}.lbar i{display:block;height:100%;width:0;background:var(--ac);transition:width .6s cubic-bezier(.2,0,0,1)}
.lt{font-size:13px;color:#bdb5d3;margin-top:6px;min-height:18px}
.more{margin-top:18px}
.more details{border-top:1px solid rgba(244,241,251,.1);padding:10px 0}
.more summary{cursor:pointer;color:#d9d3ea;font-weight:600;font-size:15px}
.gone{margin-top:10px;font-size:14px}
.gone .code{color:var(--ac);letter-spacing:1px;font-family:'Press Start 2P',monospace;font-size:12px}
.badge{display:inline-block;font-size:9px;padding:3px 6px;background:#dcbf7c;color:#0b0914;margin-left:8px;vertical-align:middle;letter-spacing:.1em}
.scrim{position:fixed;inset:0;background:rgba(5,4,8,.6);opacity:0;pointer-events:none;transition:opacity .25s;z-index:8}
.scrim.s{opacity:1;pointer-events:auto}
.sheet{position:fixed;left:0;right:0;bottom:0;margin:0 auto;max-width:480px;overflow-x:hidden;background:#121019;border-top:3px solid var(--ac);padding:16px 20px 28px;transform:translateY(105%);transition:transform .35s cubic-bezier(.2,0,0,1);z-index:9;max-height:88vh;max-height:88dvh;overflow-y:auto;visibility:hidden}
.sheet.s{transform:none;visibility:visible}
.grab{width:40px;height:4px;background:rgba(244,241,251,.25);margin:0 auto 12px}
.shh{display:flex;justify-content:space-between;align-items:baseline;gap:10px}
.shh b{font-size:18px;font-weight:600}
.rmc{margin-top:12px;border-left:3px solid #ff8fa8;padding:4px 0 4px 12px}
.rev{position:fixed;inset:0;background:rgba(9,8,13,.97);z-index:10;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:30px;text-align:center}
.rev .k{font-size:12px;letter-spacing:.3em;color:#bdb5d3}
.rev .cd{max-width:330px}
.rev .t{font-size:24px}
.rev .btn{max-width:330px}
.avb{position:fixed;inset:0;z-index:50;background:rgba(6,5,10,.97);overflow:auto;padding:16px}
.avb .in{max-width:520px;margin:0 auto}
.avb .grid{grid-template-columns:repeat(6,minmax(0,1fr));gap:8px}
.avb .nav{display:flex;gap:8px;align-items:center;justify-content:space-between;margin-top:12px}
.avb .nav button,.avb .top button{width:auto;margin:0;padding:8px 14px}
.avb .top{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}
[hidden]{display:none!important}
.in .a{animation:up .45s cubic-bezier(0,0,.2,1) both}
.in .rise{animation:rise .7s cubic-bezier(.2,0,0,1) both}
.in .rise .shine,.flip .shine{animation:sh 1.1s ease-in-out .9s both}
.in .wipe{animation:wipe .9s ease-out .5s both}
.flip{animation:flip .9s cubic-bezier(.2,0,0,1) both}
@keyframes up{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
@keyframes rise{from{opacity:0;transform:translateY(30px) scale(.96)}to{opacity:1;transform:none}}
@keyframes sh{from{background-position:120% 0}to{background-position:-20% 0}}
@keyframes wipe{from{clip-path:inset(0 0 0 100%)}to{clip-path:inset(0)}}
@keyframes flip{0%{opacity:0;transform:rotateY(-90deg) scale(.9)}60%{opacity:1;transform:rotateY(8deg) scale(1)}100%{transform:none}}
@media (prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;animation-delay:0s!important;transition-duration:.01ms!important}}`;
/* 27 Nov 2026 1:30am (owner: "use my gf latest design for member save for the website and make it live"): member page v3 =
   Karen's welcome flow v3 (round2sg-home design/membership/welcome-flow.html) with the real functions of v2: Welcome (the save
   orb game, "Create my save" / "Load my save", "Welcome back, <crew>" on a phone that logged in before) → Membership (no prices:
   pricing on hold) → phone (+65) + claim code → Name your crew (letters land on the card) + first player, picture, PIN → logged in:
   "Hey, <crew>!", the crew card (flip/swipe, CREW SINCE; VALID TO waits for expiry dates), the room passport (m.rooms, recorded
   at each Load; Kaeden always stamped while it's renovated; all 7 = Black edition), "Who's playing in <room>" rows (tap = edit
   name + picture, tap the badge = skip that profile), Load saves on the TV (badges follow the PS4: Waiting → Loading → Ready,
   then the TV finale), pull down = re-check, More (rename crew, removed players' codes, claim code, change PIN, log out of the
   room). Left out until the owners decide: prices / Renew, expiry badges, non-SG numbers. Its look: design/member-v3.css
   (built-in MEM3_CSS when missing or refused). Same API as v1/v2. */
const MEM3_CSS = "\n\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nbody{margin:0;background:#0b0a0f;min-height:100dvh;justify-content:center;color:#f4f1fb;font-family:'Chakra Petch',system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;padding:14px 0 30px}\n.top{display:flex;gap:8px;align-items:center;margin-bottom:12px;font-size:12px;color:#8f88a3}\n.top button{width:22px;height:22px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0}\n.top button.on{border-color:#f4f1fb}\n.ph{width:min(430px,100vw);height:min(860px,100dvh);position:relative;overflow:hidden;background:#08070c;border-radius:34px;border:8px solid #26232e}\n@media (max-width:500px),(max-height:700px){body{padding:0}.ph{width:100vw;height:100dvh;min-height:600px;border:0;border-radius:0}}\n.bg{position:absolute;inset:0;background:radial-gradient(95% 34% at 50% 0%,color-mix(in srgb,var(--ac) 34%,#08070c) 0%,color-mix(in srgb,var(--ac) 12%,#08070c) 50%,#0a080e 80%,#050407 100%);transition:background .5s}\n.scr{position:absolute;inset:0;display:flex;flex-direction:column;padding:22px 22px 26px;opacity:0;pointer-events:none;transform:translateX(30px);transition:opacity .35s,transform .45s cubic-bezier(.2,0,0,1)}\n.scr.show{opacity:1;pointer-events:auto;transform:none}\n.scr.back{transform:translateX(-30px)}\n.hd{display:flex;justify-content:space-between;align-items:center;min-height:36px}\n.logo{height:22px}\n.chip{font-family:'Press Start 2P';font-size:8px;letter-spacing:.16em;color:var(--ac);border:1px solid color-mix(in srgb,var(--ac) 40%,transparent);padding:7px 10px;border-radius:20px}\n.bk{width:38px;height:38px;border-radius:50%;background:#1b1922;border:1px solid rgba(255,255,255,.07);color:#f4f1fb;display:flex;align-items:center;justify-content:center;cursor:pointer}\n.grow{flex:1}\n#s-wel{background:radial-gradient(90% 55% at 50% 32%,color-mix(in srgb,var(--ac) 56%,#08070c) 0%,color-mix(in srgb,var(--ac) 26%,#08070c) 40%,#0a080e 74%,#050407 100%);transition:opacity .35s,transform .45s cubic-bezier(.2,0,0,1),background .5s}\n#s-wel .chip{display:none}\n.art{position:relative;flex:1;display:flex;align-items:center;justify-content:center;margin:0!important}\n\n.sw{display:inline-grid;height:1.25em;line-height:1.25em;overflow:hidden;vertical-align:middle}\n.sw>span{grid-area:1/1;transition:transform .5s cubic-bezier(.6,0,.2,1),opacity .4s;white-space:nowrap}\n.sw>span+span{transform:translateY(100%);opacity:0}\n.sw.alt>span:first-child{transform:translateY(-100%);opacity:0}\n.sw.alt>span+span{transform:none;opacity:1}\n.ow{position:relative;width:300px;height:300px;display:flex;align-items:center;justify-content:center;touch-action:manipulation}\n.orb{position:relative;width:164px;height:164px;border-radius:50%;overflow:hidden;cursor:pointer;\n background:linear-gradient(160deg,rgba(255,255,255,.16),rgba(255,255,255,.03) 60%);\n box-shadow:inset 0 1.5px 0 rgba(255,255,255,.7),inset 0 0 0 1px rgba(255,255,255,.18),inset 0 -10px 30px rgba(0,0,0,.35),0 30px 60px -20px rgba(0,0,0,.7)}\n.orb.full{box-shadow:inset 0 1.5px 0 rgba(255,255,255,.7),inset 0 0 0 1px rgba(255,255,255,.25),inset 0 -10px 30px rgba(0,0,0,.3),0 0 60px rgba(255,255,255,.18),0 30px 60px -20px rgba(0,0,0,.7)}\n.liq{position:absolute;inset:0}\n#liq{display:none}\n.fill{position:absolute;left:0;right:0;bottom:0;height:0;background:linear-gradient(180deg,color-mix(in srgb,var(--ac) 82%,#fff),var(--ac) 45%,color-mix(in srgb,var(--ac) 65%,#000));transition:height .55s cubic-bezier(.3,1.5,.5,1),background .5s}\n.liq i{position:absolute;left:0;right:0;margin-bottom:6px;height:calc(100%/7 + 1px);background:linear-gradient(180deg,color-mix(in srgb,var(--ac) 80%,#fff),var(--ac) 55%,color-mix(in srgb,var(--ac) 70%,#000));transform:scaleY(0);transform-origin:bottom;transition:transform .55s cubic-bezier(.3,1.5,.5,1)}\n.liq i.on{transform:none}\n.wv{position:absolute;left:0;width:200%;height:14px;margin-bottom:-6px;bottom:0;color:transparent;transition:bottom .55s cubic-bezier(.3,1.5,.5,1),color .3s;animation:wave 2.4s linear infinite}\n.wv svg{width:100%;height:100%;display:block}\n@keyframes wave{to{transform:translateX(-50%)}}\n.shine{position:absolute;left:24px;top:16px;width:56px;height:24px;border-radius:50%;background:rgba(255,255,255,.42);filter:blur(5px);transform:rotate(-28deg);z-index:3;pointer-events:none}\n.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}\n.orb{z-index:2;transition:scale .5s cubic-bezier(.3,1.6,.5,1)}\n.orb.bump{animation:bump .5s cubic-bezier(.3,1.6,.5,1)}\n@keyframes bump{30%{scale:1.07 .93}60%{scale:.97 1.04}}\n.ring,.fx{position:absolute;inset:0;pointer-events:none}\n.fx{z-index:4}\n.gm{position:absolute;left:50%;top:50%;width:44px;height:44px;margin:-22px;border:0;padding:12px;background:none;cursor:pointer;pointer-events:auto;will-change:transform}\n.gm i{display:block;width:100%;height:100%;border-radius:50%;background:radial-gradient(circle at 34% 30%,#fff 0 9%,color-mix(in srgb,var(--c) 55%,#fff) 22%,var(--c) 55%,color-mix(in srgb,var(--c) 60%,#000) 100%);box-shadow:0 0 14px var(--c),0 0 3px var(--c);animation:gbob 2.4s ease-in-out infinite;animation-delay:calc(var(--d)*-1s)}\n@keyframes gbob{50%{scale:1.12}}\n.orb.blop{animation:blop 1.5s linear}\n@keyframes blop{0%{transform:none;animation-timing-function:cubic-bezier(.3,0,.6,1)}\n 10%{transform:translateY(-16px) scale(.9,1.12);animation-timing-function:cubic-bezier(.4,0,1,1)}\n 20%{transform:translateY(2px) scale(1.16,.84);animation-timing-function:cubic-bezier(.2,.6,.4,1)}\n 33%{transform:translateY(-10px) scale(.94,1.07);animation-timing-function:cubic-bezier(.4,0,1,1)}\n 43%{transform:translateY(1px) scale(1.1,.9);animation-timing-function:cubic-bezier(.2,.6,.4,1)}\n 55%{transform:translateY(-4px) scale(.97,1.03)}\n 66%{transform:scale(1.04,.96)}78%{transform:scale(.99,1.01)}100%{transform:none}}\n.fill.slosh{animation:slosh 1.5s ease-out;transform-origin:50% 80%;left:-30%;right:-30%;bottom:-25%;height:130%!important;transition:none}\n@keyframes slosh{12%{transform:rotate(-6deg) translateY(3px)}26%{transform:rotate(5deg)}40%{transform:rotate(-3deg)}56%{transform:rotate(2deg)}72%{transform:rotate(-1deg)}100%{transform:none}}\n.scan{position:absolute;left:-10%;right:-10%;top:0;height:34%;z-index:2;pointer-events:none;opacity:0;background:linear-gradient(180deg,transparent,rgba(255,255,255,.08) 40%,rgba(255,255,255,.55) 50%,rgba(255,255,255,.08) 60%,transparent);mix-blend-mode:screen}\n.scan::after{content:\"\";position:absolute;inset:0;background:repeating-linear-gradient(180deg,rgba(255,255,255,.18) 0 1px,transparent 1px 4px);opacity:.6}\n.scan.go{animation:scan .9s cubic-bezier(.4,0,.2,1)}\n@keyframes scan{0%{opacity:0;transform:translateY(-100%)}15%{opacity:1}85%{opacity:1}100%{opacity:0;transform:translateY(300%)}}\n.bub{position:absolute;bottom:-8px;border-radius:50%;z-index:1;pointer-events:none;border:1px solid rgba(255,255,255,.7);background:radial-gradient(circle at 35% 30%,rgba(255,255,255,.8),rgba(255,255,255,.1) 60%)}\n.wb.back-first{display:flex;flex-direction:column-reverse}\n.mk{display:flex;justify-content:center;margin:14px 0 6px}\n.mk .bcd{animation:none}\n.mk .cn .ch{display:inline-block;animation:emb .32s cubic-bezier(.2,1.6,.4,1)}\n@keyframes emb{0%{transform:translateY(-6px) scale(1.6);opacity:0;filter:blur(3px)}100%{transform:none;opacity:1;filter:none}}\n.mk .cn.ph0{opacity:.35}\n.stamp{position:absolute;right:16px;bottom:14px;z-index:2;display:none;width:54px;height:54px}\n.stamp svg{width:100%;height:100%;filter:drop-shadow(0 1px 0 rgba(255,255,255,.2)) drop-shadow(0 -1px 0 rgba(0,0,0,.6)) drop-shadow(0 0 6px rgba(243,223,160,.25))}\n.stamp .sdots{display:none}\n.stamp .sdots i{width:7px;height:7px;transform:rotate(45deg);border-radius:1.5px;background:linear-gradient(135deg,#fff,var(--c) 50%,color-mix(in srgb,var(--c) 55%,#000));box-shadow:0 0 5px var(--c)}\n.stamp small{display:block;margin-top:7px;font-size:6.5px;letter-spacing:.32em;color:#d9c48a}\n.cd.ed .stamp{display:block}\n.cd .esweep{display:none}\n/* black edition: earned after playing all 7 rooms */\n.cd.ed{background:radial-gradient(120% 90% at 85% 0%,rgba(243,223,160,.12),transparent 55%),repeating-linear-gradient(90deg,rgba(255,255,255,.018) 0 1px,transparent 1px 3px),linear-gradient(160deg,#1b1a1f,#0b0b0d 60%,#050506)!important;border-color:rgba(243,223,160,.35)!important;box-shadow:0 22px 50px -16px rgba(243,223,160,.35),inset 0 0 0 1px rgba(243,223,160,.25)!important}\n.cd.ed::after{background:linear-gradient(90deg,transparent,#f3dfa0,transparent)!important}\n.cd.ed .tn,.cd.ed .ds i{color:#d9c48a!important}\n.cd.ed .tn::after{content:\" \\00B7  BLACK\"}\n.cd.ed .cn{background:linear-gradient(180deg,#fbeec4,#c7a457 55%,#f3dfa0)!important;-webkit-background-clip:text!important;background-clip:text!important;color:transparent!important}\n.cd.ed .cp{background:linear-gradient(135deg,#f3dfa0,#b8913f 45%,#f7e7b4 55%,#9a7630)!important;opacity:1!important;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}\n.cd.ed .esweep{display:block;position:absolute;inset:0;z-index:1;pointer-events:none;background:linear-gradient(115deg,transparent 35%,rgba(255,240,200,.2) 47%,rgba(255,255,255,.04) 52%,transparent 62%);background-size:260% 100%;animation:esw 4.5s ease-in-out infinite}\n@keyframes esw{0%,35%{background-position:130% 0}100%{background-position:-70% 0}}\n.cd.back .esweep{display:none}\n.burst{position:absolute;inset:-30px;border-radius:30px;pointer-events:none;background:radial-gradient(closest-side,rgba(255,240,200,.95),rgba(243,223,160,.35) 50%,transparent);z-index:5}\n.cd.back .stamp{visibility:hidden}\n.pp{margin-top:20px;padding:14px 14px 12px;border-radius:18px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.07)}\n.pph{display:flex;justify-content:space-between;align-items:baseline}\n.pph b{font-size:14px;font-weight:600;cursor:pointer}.pph span{font-size:12px;color:#8f88a3}\n.ppr{overflow:visible;display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;margin-top:12px}\n.ppi{display:flex;flex-direction:column;align-items:center;gap:6px;background:none;border:0;padding:0;color:#8f88a3;font:inherit;font-size:9px;cursor:pointer;min-width:0;padding-top:6px}\n.ppi span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.ppi i{width:22px;height:22px;border-radius:50%;border:1.5px dashed rgba(255,255,255,.22);transition:all .4s}\n.ppi.on i{border:0;background:radial-gradient(circle at 34% 30%,#fff 0 9%,color-mix(in srgb,var(--c) 55%,#fff) 22%,var(--c) 55%,color-mix(in srgb,var(--c) 60%,#000) 100%);box-shadow:0 0 10px var(--c)}\n.ppi.on{color:#cfc9de}\n.ppi.here i{outline:2px solid #fff;outline-offset:3px}\n.ppi.pnew i{animation:ppop .5s cubic-bezier(.2,1.6,.4,1)}\n@keyframes ppop{0%{transform:scale(0)}100%{transform:scale(1)}}\n.pps{font-size:12px;color:#8f88a3;margin:10px 0 0;min-height:16px}\n.dn{display:flex;flex-direction:column;align-items:center;margin-top:70px}\n.tvw{position:relative;width:220px;height:150px;color:color-mix(in srgb,var(--ac) 70%,#fff);filter:drop-shadow(0 0 18px color-mix(in srgb,var(--ac) 60%,transparent))}\n.tv{width:220px;height:150px;display:block}\n.tva{position:absolute;left:6px;right:6px;top:6px;height:124px;display:flex;align-items:center;justify-content:center;gap:7px;padding:0 10px;border-radius:14px;background:radial-gradient(circle,color-mix(in srgb,var(--ac) 30%,transparent),transparent 70%)}\n.tva img,.tva span{flex:none;width:34px;height:34px;font-size:11px;border-radius:50%;object-fit:cover;background:#2a2733;display:flex;align-items:center;justify-content:center;font-weight:600;box-shadow:0 0 0 2px color-mix(in srgb,var(--ac) 60%,#fff);animation:ppop .45s cubic-bezier(.2,1.6,.4,1) both}\n.tvb{position:absolute;inset:0;pointer-events:none}\n.tva{overflow:hidden}\n.tva::after{content:\"\";position:absolute;inset:0;border-radius:14px;pointer-events:none;background:repeating-linear-gradient(180deg,rgba(255,255,255,.06) 0 1px,transparent 1px 3px);animation:scanroll 6s linear infinite;mix-blend-mode:screen}\n@keyframes scanroll{to{background-position:0 60px}}\n#tvw.pwr .tva{animation:crt .6s cubic-bezier(.2,.8,.2,1) .15s both}\n@keyframes crt{0%{transform:scale(.04,.012);filter:brightness(5);opacity:1}40%{transform:scale(1,.012);filter:brightness(3.5)}70%{filter:brightness(1.6)}100%{transform:none;filter:none}}\n#tvw.pwr .tv{animation:tvon .6s ease-out .1s both,tvglow 1s ease-in-out 1.55s}\n@keyframes tvon{0%{opacity:.35}100%{opacity:1}}\n@keyframes tvglow{40%{filter:drop-shadow(0 0 16px currentColor)}}\n#tvw.pwr .tva img,#tvw.pwr .tva span{animation-name:drop,bobt;animation-duration:.55s,2.6s;animation-timing-function:cubic-bezier(.3,1.6,.5,1),ease-in-out;animation-iteration-count:1,infinite;animation-fill-mode:both,none}\n@keyframes drop{0%{transform:translateY(-90px) scale(.5);opacity:0}60%{opacity:1}100%{transform:none;opacity:1}}\n@keyframes bobt{50%{transform:translateY(-4px)}}\n#s-done.anim .dnh{animation:dnh .7s cubic-bezier(.2,1.3,.4,1) 1.45s both}\n@keyframes dnh{0%{opacity:0;transform:translateY(16px) scale(.92);letter-spacing:.2em;filter:blur(6px)}100%{opacity:1;transform:none;letter-spacing:normal;filter:none}}\n#s-done.anim .dnp{animation:dnp .6s ease-out 1.75s both}\n@keyframes dnp{0%{opacity:0;transform:translateY(8px)}100%{opacity:1;transform:none}}\n#s-done.anim .b1{animation:dnp .5s ease-out 2s both}\n.fly{position:fixed;z-index:50;border-radius:50%;pointer-events:none}\n.shb{position:absolute;inset:0;background:rgba(0,0,0,.55);opacity:0;pointer-events:none;transition:opacity .3s;z-index:20;border-radius:26px}\n.shb.on{opacity:1;pointer-events:auto}\n.sheet{position:absolute;left:0;right:0;bottom:0;z-index:21;padding:12px 22px 22px;border-radius:26px 26px 26px 26px;background:#141219;border-top:1px solid rgba(255,255,255,.08);transform:translateY(105%);transition:transform .45s cubic-bezier(.2,1,.3,1)}\n.sheet.on{transform:none}\n.sheet .grab{display:block;width:40px;height:4px;border-radius:2px;background:rgba(255,255,255,.2);margin:0 auto 14px;position:relative}\n.sheet .grab::before{content:\"\";position:absolute;inset:-14px -40px}\n.sheet{overscroll-behavior:contain}\n.sheet.drag{transition:none}\n.sheet h2{font-size:20px;font-weight:600;margin:0}\n.opt{display:flex;width:100%;justify-content:space-between;align-items:center;text-align:left;margin-top:10px;padding:14px 16px;border-radius:16px;background:rgba(255,255,255,.04);border:1.5px solid rgba(255,255,255,.08);color:#f4f1fb;font:inherit;cursor:pointer;transition:border-color .2s,background .2s}\n.opt span{display:flex;flex-direction:column;gap:3px}.opt b{font-weight:600;font-size:15px}.opt i{font-style:normal;font-size:12px;color:#8f88a3}.opt em{font-style:normal}\n.opt strong{font-size:17px;font-weight:600}\n.opt.on{border-color:var(--ac);background:color-mix(in srgb,var(--ac) 12%,transparent)}\n#s-in>*{flex-shrink:0}\n#vto{font-style:normal}\n.pe{cursor:pointer}\n.pe b::after{content:\"\";display:inline-block;width:12px;height:12px;margin-left:7px;vertical-align:-1px;opacity:.45;background:currentColor;-webkit-mask:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 20h9'/%3E%3Cpath d='M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'/%3E%3C/svg%3E\") center/contain no-repeat;mask:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 20h9'/%3E%3Cpath d='M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'/%3E%3C/svg%3E\") center/contain no-repeat}\n.padd{width:100%;text-align:left;font:inherit;color:#cfc9de;cursor:pointer;background:transparent;border:1.5px dashed rgba(255,255,255,.14)}\n.padd .av{background:transparent;border:1.5px dashed rgba(255,255,255,.25);font-family:inherit;font-size:18px}\n.pl .av img{width:100%;height:100%;object-fit:cover;border-radius:50%;display:block}\n.pprev{display:flex;justify-content:center;margin:6px 0 0}\n.pprev .av{width:60px;height:60px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-family:'Press Start 2P';font-size:18px;color:#fff;overflow:hidden;box-shadow:0 0 0 3px color-mix(in srgb,var(--ac) 60%,transparent),0 0 24px color-mix(in srgb,var(--ac) 40%,transparent)}\n.pprev .av img{width:100%;height:100%;object-fit:cover}\n.pgrid{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-top:6px}\n.pbar{display:flex;justify-content:center;gap:22px;margin-top:6px}.pbar button,.pnav button{background:none;border:0;color:var(--ac);font:inherit;font-weight:600;font-size:14px;cursor:pointer;padding:6px}\n.pnav{display:flex;justify-content:center;align-items:center;gap:16px;margin-top:4px;font-size:12px;color:#8f88a3}.pnav button{font-size:20px;line-height:1}\n.pgrid.many{grid-template-columns:repeat(6,1fr);gap:8px}\n.pgrid button{background:#22202a}\n.pbar[hidden],.pnav[hidden]{display:none}\n.pgrid button{aspect-ratio:1;border-radius:50%;border:0;padding:0;overflow:hidden;cursor:pointer;font-family:'Press Start 2P';font-size:10px;color:#fff;display:flex;align-items:center;justify-content:center;outline:2px solid transparent;outline-offset:2px;transition:outline-color .2s,transform .2s}\n.pgrid button img{width:100%;height:100%;object-fit:cover}\n.pgrid button.on{outline-color:var(--ac);transform:scale(1.06)}\n#psh{max-height:92%;overflow-y:auto;padding-bottom:0}\n#psh .lb{margin-top:12px}\n.pfoot{position:sticky;bottom:0;margin:10px -22px 0;padding:12px 22px 16px;background:linear-gradient(180deg,rgba(20,18,25,0),#141219 22%)}\n.orb.chg{animation:chg .48s ease-in forwards}\n@keyframes chg{to{scale:1.1;box-shadow:inset 0 1.5px 0 rgba(255,255,255,.8),0 0 70px color-mix(in srgb,var(--ac) 80%,transparent)}}\n\n.cd .cf{position:absolute;right:7%;bottom:8%;display:flex;align-items:center;flex-direction:row-reverse}\n.cd .cf:not(:empty)~.fp img{display:none}\n.cd .cf b{width:20px;height:20px;border-radius:50%;margin-left:-5px;overflow:hidden;display:flex;align-items:center;justify-content:center;font-family:'Press Start 2P';font-size:8px;font-weight:400;color:#fff;background:#2b2933;box-shadow:0 0 0 2px #17161b}\n.cd .cf b:last-of-type{margin-left:0}\n.cd .cf b img{width:100%;height:100%;object-fit:cover}\n.cd .cf i{display:none}\n.ptr{position:sticky;top:0;height:0;display:flex;justify-content:center;z-index:5;pointer-events:none}\n.ptr .po{width:30px;height:30px;margin-top:-40px;border-radius:50%;overflow:hidden;position:relative;background:rgba(255,255,255,.08);box-shadow:inset 0 0 0 1px rgba(255,255,255,.3),0 0 18px color-mix(in srgb,var(--ac) 40%,transparent);opacity:0}\n.ptr .po i{position:absolute;left:0;right:0;bottom:0;height:0;background:var(--ac)}\n.ptr .po.spin{animation:pospin .9s ease-in-out}\n@keyframes pospin{50%{scale:1.2}}\n.toast{position:absolute;left:50%;top:70px;transform:translateX(-50%);z-index:30;padding:8px 14px;border-radius:999px;background:rgba(30,28,36,.95);border:1px solid rgba(255,255,255,.1);font-size:13px;white-space:nowrap;pointer-events:none}\n.ppi{position:relative}\n.oin{position:absolute;inset:0;border-radius:50%;overflow:hidden;clip-path:circle(50% at 50% 50%);-webkit-mask-image:-webkit-radial-gradient(white,black);transform:translateZ(0)}\n.tl{position:absolute;inset:0;width:300px;height:300px;z-index:2;pointer-events:none}\n.shock{position:absolute;left:68px;top:68px;width:164px;height:164px;border-radius:50%;border:2px solid color-mix(in srgb,var(--ac) 60%,#fff);box-shadow:0 0 18px color-mix(in srgb,var(--ac) 50%,transparent);pointer-events:none}\n.rip{position:absolute;left:150px;top:150px;border-radius:50%;border:1.5px solid rgba(255,255,255,.8);pointer-events:none}\n.gm:active i{filter:brightness(1.4)}\n.sp{position:absolute;left:150px;top:150px;width:6px;height:6px;margin:-3px;border-radius:50%;background:var(--c);box-shadow:0 0 8px var(--c)}\n.sp.st{width:9px;height:9px;margin:-4.5px;border-radius:0;background:none;box-shadow:none}\n.sp.st::before,.sp.st::after{content:\"\";position:absolute;left:50%;top:50%;width:100%;height:2px;margin:-1px 0 0 -50%;background:#fff;border-radius:2px;box-shadow:0 0 6px var(--c)}\n.sp.st::after{transform:rotate(90deg)}\n.pulse{position:absolute;left:50%;top:50%;width:164px;height:164px;margin:-82px;border-radius:50%;border:2px solid #fff;opacity:0;pointer-events:none}\n.ow.saved .pulse{animation:pu 1s ease-out}\n.pg1{position:absolute;left:50%;top:50%;width:164px;height:164px;margin:-82px;border-radius:50%;border:1.5px solid color-mix(in srgb,var(--ac) 70%,#fff);opacity:0;pointer-events:none;z-index:1}\n.ow.ready .pg1{animation:ping 2.2s cubic-bezier(.2,.6,.3,1) 1s infinite}\n.ow.ready .pg1.p2{animation-delay:2.1s}\n@keyframes ping{0%{opacity:.7;transform:scale(1)}100%{opacity:0;transform:scale(1.55)}}\n.ow.ready .orb{animation:breathe 2.2s ease-in-out 1s infinite;cursor:pointer}\n@keyframes breathe{0%,100%{scale:1;box-shadow:inset 0 1.5px 0 rgba(255,255,255,.7),inset 0 0 0 1px rgba(255,255,255,.25),inset 0 -10px 30px rgba(0,0,0,.3),0 0 40px color-mix(in srgb,var(--ac) 35%,transparent),0 30px 60px -20px rgba(0,0,0,.7)}50%{scale:1.045;box-shadow:inset 0 1.5px 0 rgba(255,255,255,.8),inset 0 0 0 1px rgba(255,255,255,.3),inset 0 -10px 30px rgba(0,0,0,.3),0 0 80px color-mix(in srgb,var(--ac) 65%,transparent),0 30px 60px -20px rgba(0,0,0,.7)}}\n.ow.ready .orb:active,.ow .orb.press{animation:none;scale:.9;transition:scale .12s}\n.ow.ready .shine{animation:glint 2.2s ease-in-out 1s infinite}\n@keyframes glint{50%{opacity:1;transform:rotate(-28deg) translateX(6px)}}\n@keyframes pu{0%{opacity:.8;transform:scale(1)}100%{opacity:0;transform:scale(1.85)}}\n.pop{position:absolute;left:0;right:0;top:44px;text-align:center;font-family:'Press Start 2P';font-size:10px;letter-spacing:.14em;opacity:0;pointer-events:none}\n.pop.go{animation:pp .9s ease-out}\n@keyframes pp{0%{opacity:0;transform:translateY(10px)}25%{opacity:1}100%{opacity:0;transform:translateY(-14px)}}\n.arc{position:absolute;left:50%;top:50%;width:300px;height:300px;margin:-150px 0 0 -150px;pointer-events:none;overflow:visible}\n.arc text{font-family:'Press Start 2P';font-size:10px;letter-spacing:.32em;fill:#f4f1fb;opacity:.9}\n.art{display:flex;justify-content:center;margin-top:18px}.art canvas{width:300px;height:300px;touch-action:none;cursor:grab}\n/* card */\n.cdw{display:flex;justify-content:center;margin-top:40px}\n.cd{position:relative;width:258px;aspect-ratio:1.586;border-radius:16px;padding:15px 17px;overflow:hidden;display:flex;flex-direction:column;justify-content:space-between;color:#dcdbe1;border:1px solid rgba(255,255,255,.1);\n background:radial-gradient(120% 90% at 100% 0%,color-mix(in srgb,var(--ac) 22%,transparent),transparent 55%),repeating-linear-gradient(115deg,rgba(255,255,255,.014) 0 2px,transparent 2px 4px),linear-gradient(155deg,#36353d,#1e1d23 55%,#141318);\n box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 26px 50px -16px color-mix(in srgb,var(--ac) 55%,transparent),0 12px 26px rgba(0,0,0,.55);animation:fl 6s ease-in-out infinite}\n.cd::after{content:\"\";position:absolute;left:18px;right:18px;bottom:0;height:2px;background:linear-gradient(90deg,transparent,var(--ac),transparent)}\n.cd .sh{position:absolute;inset:0;background:linear-gradient(110deg,transparent 40%,rgba(255,255,255,.16) 50%,transparent 60%);background-size:300% 100%;animation:sw 5s ease-in-out 1s infinite}\n.cd .dt{position:absolute;inset:0;background-image:radial-gradient(rgba(255,255,255,.1) 1px,transparent 1.5px);background-size:7px 7px;-webkit-mask-image:linear-gradient(135deg,transparent 45%,#000);mask-image:linear-gradient(135deg,transparent 45%,#000);opacity:.6}\n.rw{position:relative;display:flex;justify-content:space-between;align-items:center}\n.tn{font-size:10px;letter-spacing:.38em;color:rgba(255,255,255,.72)}\n.cl{height:11px;opacity:.75}\n.cp{position:relative;width:36px;height:27px;border-radius:5px;box-shadow:inset 0 1px 0 rgba(255,255,255,.12),inset 0 0 0 1px rgba(255,255,255,.1);background:linear-gradient(rgba(0,0,0,.35),rgba(0,0,0,.35)) 50% 0/1px 100% no-repeat,linear-gradient(rgba(0,0,0,.35),rgba(0,0,0,.35)) 0 35%/100% 1px no-repeat,linear-gradient(rgba(0,0,0,.35),rgba(0,0,0,.35)) 0 65%/100% 1px no-repeat,linear-gradient(135deg,#5a5962,#3a3940 55%,#4b4a52)}\n.cn{position:relative;font-family:'Press Start 2P';font-size:13px;color:#f3f1f8;text-shadow:0 1px 0 rgba(0,0,0,.6)}\n.cs{position:relative;font-size:10px;letter-spacing:.2em;opacity:.7;margin-top:5px}\n@keyframes fl{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}\n@keyframes sw{0%{background-position:120% 0}40%,100%{background-position:-20% 0}}\n/* text */\n.ttl{font-size:32px;line-height:1.08;margin:0;font-weight:400;letter-spacing:-.02em}\n.ttl.c{text-align:center}\n.kk{font-family:'Press Start 2P';font-size:8px;letter-spacing:.2em;color:var(--ac);margin-bottom:12px}\n.lead{font-size:15px;color:#bdb5d3;line-height:1.45;margin-top:10px}\n.lead.c{text-align:center}\n/* buttons */\n.b1,.b2{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:56px;border-radius:28px;border:0;font:600 16px 'Chakra Petch',sans-serif;cursor:pointer;transition:transform .12s,background .2s}\n.b1{background:#f4f1fb;color:#09080d}\n.b2{background:#1f1d26;color:#f4f1fb;margin-top:10px;border:1px solid rgba(255,255,255,.06)}\n.b1:active,.b2:active{transform:scale(.97)}\n.fine{font-size:12px;color:#6f6880;text-align:center;margin-top:14px}\n.fine a,.lk{color:var(--ac);text-decoration:none;font-weight:600;cursor:pointer}\n/* benefits */\n.bens{margin-top:26px;display:flex;flex-direction:column;gap:10px}\n.ben{display:flex;gap:14px;align-items:center;background:#15131b;border:1px solid rgba(255,255,255,.06);border-radius:18px;padding:14px}\n.ic{width:42px;height:42px;border-radius:13px;flex:none;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--ac) 14%,#15131b);color:var(--ac)}\n.ic svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}\n.ben b{display:block;font-size:15px;font-weight:600}\n.ben span{font-size:13px;color:#8f88a3}\n.price{margin-top:18px;display:flex;justify-content:space-between;align-items:baseline;padding:16px 4px 0;border-top:1px solid rgba(255,255,255,.07)}\n.price b{font-size:26px;font-weight:600}\n.price small{font-size:13px;color:#8f88a3}\n/* form */\n\n#s-ben{background:radial-gradient(90% 38% at 50% 16%,color-mix(in srgb,var(--ac) 46%,#08070c) 0%,color-mix(in srgb,var(--ac) 18%,#08070c) 45%,#0a080e 78%,#050407 100%)}\n.stepx{font-size:13px;color:#bdb5d3;letter-spacing:.04em;position:absolute;left:0;right:0;text-align:center;pointer-events:none}\n#s-ben .hd{position:relative}\n.bhero{display:flex;justify-content:center;margin:6px 0 16px;perspective:800px}\n.bcd{width:290px;animation:fl 6s ease-in-out infinite}\n.nl{list-style:none;margin:18px 0 0;padding:0}\n.nl li{display:flex;gap:16px;align-items:baseline;padding:11px 0;border-top:1px solid rgba(255,255,255,.08);font-size:14px;color:#8f88a3;line-height:1.35}\n.nl li:last-child{border-bottom:1px solid rgba(255,255,255,.08)}\n.nl span{font-family:'Press Start 2P';font-size:9px;color:var(--ac);letter-spacing:.1em;flex:none;width:22px}\n.nl b{display:block;font-size:16px;font-weight:600;color:#f4f1fb;margin-bottom:2px}\n/* Apple-style subscription row (like the App Store subscribe sheet): name left, price right, grey details under each */\n.pr{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:22px 0 14px;padding:14px 16px;border-radius:14px;background:#17151d}\n.pr b{display:block;font-size:17px;font-weight:600;letter-spacing:-.01em;color:#f4f1fb}\n.pr span{display:block;font-size:13px;color:#8f88a3;margin-top:2px}\n.pr .pv{text-align:right}\n.pr .pv b{font-size:22px;white-space:nowrap}\n.pr .cnt{display:inline;font-size:inherit;color:inherit;margin:0}\n.pr .pv small{font-size:14px;font-weight:400;color:#8f88a3}\n.stp{display:flex;gap:6px;margin-top:22px}.stp i{flex:1;height:3px;border-radius:2px;background:rgba(244,241,251,.14)}.stp i.on{background:var(--ac)}\n.lb{display:block;font-size:13px;color:#bdb5d3;margin:22px 0 8px}\n.fd{display:flex;align-items:center;height:56px;border-radius:28px;background:#15131b;border:1px solid rgba(255,255,255,.09);padding:0 8px 0 20px;transition:border-color .2s}\n.fd:focus-within{border-color:var(--ac)}\n.fd .ccw{position:relative;display:flex;align-items:center;gap:6px;color:#8f88a3;padding-right:12px;margin-right:12px;border-right:1px solid rgba(255,255,255,.1)}\n.fd .ccv{font-size:16px;color:#cfc9de}\n.fd .cc{position:absolute;inset:-10px -4px;opacity:0;font-size:16px;cursor:pointer;width:auto}\n.fd .ccw:focus-within{outline:2px solid var(--ac);outline-offset:4px;border-radius:6px}\n.fd .cc option{background:#17151d;color:#f4f1fb}\n.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}\n.fd input{flex:1;min-width:0;background:none;border:0;outline:0;color:#f4f1fb;font:16px 'Chakra Petch',sans-serif}\n.fd input::placeholder{color:#5f5a70}\n.sm{font-size:13px;color:#8f88a3;margin-top:14px}\n.err{font-size:13px;color:#ff8fa8;min-height:18px;margin-top:8px}\n.a{animation:up .55s cubic-bezier(0,0,.2,1) both}\n@keyframes up{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}\n.note{font-size:11px;color:#6f6880;margin-top:12px;text-align:center;max-width:360px;padding:0 12px}\n\n/* ---- Status badge (25 Nov 2026) ------------------------------------------------------------------------------------------\n   Look from Spectrum UI's \"Status Badge\", dark variant (ui.spectrumhq.in, github.com/arihantcodes/spectrum-ui, Apache-2.0),\n   rebuilt in plain CSS for Round2 (the member page isn't React); icons are Lucide (lucide.dev, ISC), drawn by the CSS.\n   Use: a span with class \"bd\" and data-st=\"active\", holding the words (e.g. Active member). No SVG needed in the page.\n   States: active (green tick) / ready (green tick) / expiring (amber warning) / expired (red cross) /\n   loading (blue, spinning) / waiting (grey clock). Demo of every state: design/components/status-badge.html.\n   The same rules are in member-v2.css (the member page's look). */\n.bd{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:6px 12px;font:600 13px/1 CP,system-ui,sans-serif;white-space:nowrap;\n  color:var(--bd-c,#d4d4d4);background:var(--bd-b,rgba(163,163,163,.1));box-shadow:inset 0 0 0 1px var(--bd-r,rgba(212,212,212,.2));transition:color .3s,background .3s,box-shadow .3s}\n.bd::before{content:\"\";width:14px;height:14px;flex:none;background:currentColor;-webkit-mask:var(--bd-i) center/contain no-repeat;mask:var(--bd-i) center/contain no-repeat}\n.bd[data-st=active],.bd[data-st=ready]{--bd-c:#6ee7b7;--bd-b:rgba(52,211,153,.1);--bd-r:rgba(110,231,183,.25);--bd-i:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='m9 12 2 2 4-4'/%3E%3C/svg%3E\")}\n.bd[data-st=expiring]{--bd-c:#fcd34d;--bd-b:rgba(251,191,36,.1);--bd-r:rgba(252,211,77,.25);--bd-i:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3'/%3E%3Cpath d='M12 9v4'/%3E%3Cpath d='M12 17h.01'/%3E%3C/svg%3E\")}\n.bd[data-st=expired]{--bd-c:#fda4af;--bd-b:rgba(251,113,133,.1);--bd-r:rgba(253,164,175,.25);--bd-i:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='m15 9-6 6'/%3E%3Cpath d='m9 9 6 6'/%3E%3C/svg%3E\")}\n.bd[data-st=loading]{--bd-c:#7dd3fc;--bd-b:rgba(56,189,248,.1);--bd-r:rgba(125,211,252,.25);--bd-i:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10.1 2.182a10 10 0 0 1 3.8 0'/%3E%3Cpath d='M13.9 21.818a10 10 0 0 1-3.8 0'/%3E%3Cpath d='M17.609 3.721a10 10 0 0 1 2.69 2.7'/%3E%3Cpath d='M2.182 13.9a10 10 0 0 1 0-3.8'/%3E%3Cpath d='M20.279 17.609a10 10 0 0 1-2.7 2.69'/%3E%3Cpath d='M21.818 10.1a10 10 0 0 1 0 3.8'/%3E%3Cpath d='M3.721 6.391a10 10 0 0 1 2.7-2.69'/%3E%3Cpath d='M6.391 20.279a10 10 0 0 1-2.69-2.7'/%3E%3C/svg%3E\")}\n.bd[data-st=loading]::before{animation:bd-spin 3s linear infinite}\n.bd[data-st=waiting],.bd:not([data-st]){--bd-i:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='M12 6v6l2 4'/%3E%3C/svg%3E\")}\n@keyframes bd-spin{to{transform:rotate(360deg)}}\n@media (prefers-reduced-motion:reduce){.bd[data-st=loading]::before{animation:none}.bd{transition:none}}\n\n@keyframes pl{0%{box-shadow:0 0 0 0 currentColor}70%,100%{box-shadow:0 0 0 6px transparent}}\n@keyframes spn{to{transform:rotate(360deg)}}\n.pls{margin-top:16px;display:flex;flex-direction:column;gap:8px}\n.pl{display:flex;align-items:center;gap:12px;background:#15131b;border:1px solid rgba(255,255,255,.06);border-radius:18px;padding:10px 12px}\n.pl .av.pic{overflow:hidden;background:radial-gradient(circle at 50% 35%,color-mix(in srgb,var(--ac) 70%,#fff),var(--ac));box-shadow:0 0 0 2px color-mix(in srgb,var(--ac) 50%,transparent)}\n.pl .av.pic img{width:100%;height:100%;object-fit:cover;display:block}\n.pl .av{width:38px;height:38px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-family:'Press Start 2P';font-size:11px;color:var(--ink);background:var(--ac)}\n.pl .av.g{background:#2b2933;color:#f4f1fb}\n.pl b{flex:1;font-size:15px;font-weight:600}\n.cdi{width:100%;max-width:300px;margin:18px auto 0;animation:none}\n\n/* ---- 25 Nov motion pass (interaction-design: ease-out, 60ms stagger, one \"moment\" per page, Reduce Motion respected) ---- */\n.scr.show .ent{animation:up .55s cubic-bezier(0,0,.2,1) both;animation-delay:calc(var(--i,0)*60ms)}\n.b1,.b2{position:relative;overflow:hidden;isolation:isolate}\n.rp{position:absolute;border-radius:50%;pointer-events:none;transform:scale(0);opacity:.35;background:currentColor;animation:rp .6s ease-out forwards;z-index:-1}\n@keyframes rp{to{transform:scale(1);opacity:0}}\n.b1::after{content:\"\";position:absolute;inset:0;background:linear-gradient(110deg,transparent 35%,rgba(255,255,255,.7) 50%,transparent 65%);background-size:250% 100%;background-position:130% 0;animation:shine 4.5s ease-in-out 1.2s infinite;mix-blend-mode:soft-light;pointer-events:none}\n@keyframes shine{0%,70%{background-position:130% 0}100%{background-position:-30% 0}}\n.stp i{position:relative;overflow:hidden}\n.stp i.on::after{content:\"\";position:absolute;inset:0;background:var(--ac);transform-origin:left;animation:fill .7s cubic-bezier(.2,0,0,1) .25s both}\n.stp i.on{background:rgba(244,241,251,.14)}\n@keyframes fill{from{transform:scaleX(0)}to{transform:scaleX(1)}}\n.fd{transition:border-color .2s,box-shadow .25s}\n.fd:focus-within{box-shadow:0 0 0 4px color-mix(in srgb,var(--ac) 18%,transparent)}\n.shake{animation:shk .4s cubic-bezier(.36,.07,.19,.97)}\n@keyframes shk{20%,60%{translate:-6px 0}40%,80%{translate:6px 0}}\n.nl li{transition:background .2s}\n.nl li:active{background:rgba(255,255,255,.03)}\n.nl span{display:inline-block}\n.scr.show .nl li .n2{animation:pop .5s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--i,0)*60ms + 200ms)}\n@keyframes pop{0%{scale:.4;opacity:0}70%{scale:1.15}100%{scale:1;opacity:1}}\n.tilt{transition:transform .3s cubic-bezier(.2,.8,.2,1);touch-action:pan-y}\n.tilt.drag{transition:none}\n.bd{transition:color .3s,background .3s,box-shadow .3s}\n.bd.bump{animation:pop .45s cubic-bezier(.2,.8,.2,1)}\n.pl.go{animation:glowrow 1.4s ease-out}\n@keyframes glowrow{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ac) 40%,transparent)}100%{box-shadow:0 0 0 12px transparent}}\n.cdi.flip{animation:flip .9s cubic-bezier(.2,.8,.2,1) both}\n@keyframes flip{0%{transform:perspective(800px) rotateY(-90deg) translateY(20px);opacity:0}60%{opacity:1}100%{transform:perspective(800px) rotateY(0)}}\n.cnt{font-variant-numeric:tabular-nums}\n\n/* 25 Nov 1:25pm \u2013 grown-up card (owner: \"looks like for toddler\"): no pixel font on the card, fine metal type, slim chip, no dot grid */\n.cd{background:radial-gradient(120% 80% at 100% 0%,color-mix(in srgb,var(--ac) 16%,transparent),transparent 55%),linear-gradient(135deg,rgba(255,255,255,.07) 0%,transparent 40%),linear-gradient(160deg,#2b2a31 0%,#18171c 55%,#0f0e12 100%);border:1px solid rgba(255,255,255,.09);padding:16px 18px}\n.cd .dt{display:none}\n.cd .tn{font-family:'Chakra Petch';font-weight:600;font-size:9px;letter-spacing:.42em;color:rgba(255,255,255,.55)}\n.cd .cl{height:10px;opacity:.6}\n.cd .cp{width:30px;height:22px;border-radius:4px;opacity:.75}\n.cd .cn{font-family:'Chakra Petch';font-weight:600;font-size:17px;letter-spacing:.14em;text-transform:uppercase;color:#ece9f3;text-shadow:0 1px 0 rgba(0,0,0,.5);background:linear-gradient(180deg,#fff,#b9b5c4);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}\n.cd .cs{font-size:8.5px;letter-spacing:.28em;opacity:.55;margin-top:6px}\n\n/* smaller card on Why join: scale the type with the card */\n.bcd{padding:18px 20px}\n.bcd .tn{font-size:7.5px;letter-spacing:.36em}\n.bcd .cl{height:8px}\n.bcd .cp{width:24px;height:18px}\n.bcd .cn{font-size:13px;letter-spacing:.12em}\n.bcd .cs{font-size:7px;letter-spacing:.24em;margin-top:4px}\n\n/* small card on Why join: scale the type down with the card */\n.bcd{padding:18px 20px}\n.bcd .tn{font-size:8px;letter-spacing:.38em}\n.bcd .cl{height:8px}\n.bcd .cp{width:30px;height:22px;border-radius:4px}\n.bcd .cn{font-size:14px;letter-spacing:.18em}\n.bcd .cs{font-size:8px;letter-spacing:.28em;margin-top:6px}\n.cd{cursor:pointer;-webkit-tap-highlight-color:transparent}\n.cd .bkf{position:absolute;inset:0;display:none;flex-direction:column;z-index:3;background:linear-gradient(160deg,#25242b 0%,#141317 60%,#0d0c10 100%)}\n.cd.back>*:not(.bkf){visibility:hidden}\n.cd.back .bkf{display:flex}\n.cd .mg{height:22%;margin-top:9%;background:linear-gradient(180deg,#050506,#16151a 50%,#050506)}\n.cd .sgw{display:flex;align-items:center;gap:10px;padding:0 7%;margin-top:7%}\n.cd .sig{flex:1;height:30px;border-radius:3px;display:flex;align-items:center;padding:0 10px;background:repeating-linear-gradient(-45deg,#efecf3 0 5px,#e2dee9 5px 10px);overflow:hidden}\n.cd .sg{font-family:Caveat,cursive;font-weight:600;font-size:19px;color:#1b1630;white-space:nowrap;transform:rotate(-2deg)}\n.cd .sgw i{font-style:normal;font-size:5.5px;letter-spacing:.24em;color:rgba(255,255,255,.4);writing-mode:vertical-rl;transform:rotate(180deg)}\n.cd .fp{margin-top:auto;padding:0 7% 8%;display:flex;justify-content:space-between;align-items:flex-end;font-size:6px;letter-spacing:.16em;color:rgba(255,255,255,.4);text-transform:uppercase}\n.cd .fp img{height:9px;opacity:.5}\n.cd .ds{display:flex;gap:34px;margin-top:9px;opacity:1}\n.cd .ds span{display:flex;flex-direction:column;gap:3px;font-size:10px;letter-spacing:.18em;color:#cfcdd6}\n.cd .ds i{font-style:normal;font-size:6.5px;letter-spacing:.26em;opacity:.55}\n@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}\n\n/* live page additions (27 Nov, function): badges are buttons (tap = skip a profile), skipped rows dim, the More drawer, the picture button on join */\nbutton.bd{font:inherit;font-family:'Chakra Petch',sans-serif;cursor:pointer;background:none}\n.bd.sk{opacity:.6}.pl.off{opacity:.45}.pl.off .bd{opacity:1}\n.pl.pe{cursor:pointer}\n.jnf{padding-left:8px}.jav{width:40px;height:40px;margin-right:12px;padding:0;border:0;cursor:pointer;box-shadow:0 0 0 2px color-mix(in srgb,var(--ac) 55%,transparent)}.jav img{width:100%;height:100%;object-fit:cover}\n.j2x .lb{margin-top:14px}\n.more{margin-top:18px;border-top:1px solid rgba(255,255,255,.07);padding-top:6px}\n.more summary{list-style:none;cursor:pointer;text-align:center;font-size:13px;color:#8f88a3;padding:10px 0}\n.more summary::-webkit-details-marker{display:none}.more .msc{display:none}.more[open] .mso{display:none}.more[open] .msc{display:inline}.more summary::after{content:'';display:inline-block;width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);margin-left:9px;vertical-align:3px;transition:transform .25s}.more[open] summary::after{transform:rotate(-135deg);vertical-align:-1px}\n.more .mi{padding:12px 0;border-bottom:1px solid rgba(255,255,255,.06)}.more .mi b{font-size:14px}.more .mi .fd{margin-top:10px}\n.b2.sb{height:44px;margin-top:10px;font-size:14px}\n.code{font-family:'Press Start 2P';font-size:10px;letter-spacing:.08em;color:var(--ac)}\n.pl.rm .av img,.pl .av img{width:100%;height:100%;object-fit:cover}\n#s-next>*,#s-in>*{flex-shrink:0}#s-next>.grow,#s-in>.grow{flex-shrink:1}\n";
const MEM3_HTML = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><title>Round2 members</title>\n<link href=\"https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;600&family=Press+Start+2P&family=Caveat:wght@600&display=swap\" rel=\"stylesheet\">\n<meta name=\"theme-color\" content=\"#09080d\"><style>:root{--ac:%%AC%%;--ink:%%INK%%}%%CSS%%</style></head><body>\n<div class=\"ph\"><div class=\"bg\"></div>\n\n<section class=\"scr show\" id=\"s-wel\">\n <div class=\"hd a\"><img class=\"logo\" src=\"%%LOGO%%\" alt=\"Round2\"><span class=\"chip\" data-rn>%%RNU%%</span></div>\n <div class=\"art a\" style=\"animation-delay:.1s\"><div class=\"ow\" id=\"ow\"><div class=\"ring\" id=\"ring\"></div><div class=\"fx\" id=\"fx\"></div><div class=\"pulse\"></div><div class=\"pg1\"></div><div class=\"pg1 p2\"></div><div class=\"orb\" id=\"orb\" role=\"button\" tabindex=\"-1\" aria-label=\"Start your save\"><div class=\"oin\" id=\"oin\"><div class=\"liq\"><div class=\"fill\" id=\"fill\"></div><div id=\"liq\"></div></div><div class=\"wv\" id=\"wv\"><svg viewBox=\"0 0 200 20\" preserveAspectRatio=\"none\"><path d=\"M0 10 Q25 0 50 10 T100 10 T150 10 T200 10 V20 H0Z\" fill=\"currentColor\"/></svg></div><div class=\"scan\" id=\"scan\"></div><div class=\"shine\"></div></div><div class=\"sr\" id=\"cnt\" aria-live=\"polite\">0 of 7 collected</div></div><div class=\"pop\" id=\"pop\"></div></div><svg class=\"arc\" viewBox=\"0 0 300 300\" aria-label=\"Save point\"><path id=\"arcp\" d=\"M 16 150 A 134 134 0 0 1 284 150\" fill=\"none\"/><text><textPath href=\"#arcp\" startOffset=\"50%\" text-anchor=\"middle\">SAVE POINT</textPath></text></svg></div>\n <div class=\"a\" style=\"animation-delay:.2s\"><h1 class=\"ttl c\" id=\"wt\" style=\"font-size:40px;font-weight:600\">Welcome</h1><p class=\"lead c\" id=\"wl\">7 rooms. One save. Pick up in any of them.</p></div>\n <div class=\"a wb\" id=\"wb\" style=\"margin-top:28px;animation-delay:.3s\"><button class=\"b1\" id=\"wjoin\" data-go=\"s-ben\" aria-label=\"Create my save (sign up)\"><span class=\"sw\" aria-hidden=\"true\"><span>Create my save</span><span>Sign up</span></span></button><button class=\"b2\" id=\"wload\" aria-label=\"Load my save (log in)\"><span class=\"sw\" aria-hidden=\"true\"><span>Load my save</span><span>Log in</span></span></button></div>\n <p class=\"fine a\" id=\"wnot\" hidden style=\"animation-delay:.33s;margin-top:10px\">Not <span data-crewn>your crew</span>? <a id=\"wforget\" href=\"#\">Use another number</a></p>\n <p class=\"fine a\" style=\"animation-delay:.35s\">Don't want to save today? Press PS on the controller.</p>\n</section>\n\n<section class=\"scr\" id=\"s-ben\">\n <div class=\"hd\"><button class=\"bk\" data-back=\"s-wel\" aria-label=\"Back\"><svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><path d=\"M15 18l-6-6 6-6\"/></svg></button><span class=\"stepx\">Membership</span><span style=\"width:38px\"></span></div>\n <div class=\"bhero\"><div class=\"cd bcd tilt\" role=\"button\" tabindex=\"0\" aria-label=\"Flip your crew card\"><div class=\"bkf\" aria-hidden=\"true\"><div class=\"mg\"></div><div class=\"sgw\"><div class=\"sig\"><span class=\"sg\"></span></div><i>SIGNATURE</i></div><div class=\"cf\"></div><div class=\"fp\"><span>If found, return to 20 Haji Lane #02-00</span><img src=\"%%LOGO%%\" alt=\"\"></div></div><div class=\"dt\"></div><div class=\"sh\"></div><div class=\"rw\"><span class=\"tn\">ROUND2 CREW</span><img class=\"cl\" src=\"%%LOGO%%\" alt=\"\"></div><div class=\"cp\"></div><div><div class=\"cn\">YOUR CREW</div><div class=\"cs ds\"><span><i>CREW SINCE</i><em data-since style=\"font-style:normal\">--/--</em></span></div></div></div></div>\n <h1 class=\"ttl\" style=\"font-size:30px;font-weight:600\">Your games, saved<br>in every room.</h1>\n <ol class=\"nl\">\n  <li><span class=\"n2\">01</span><div><b>Carry on any game</b>Start and continue in any room.</div></li>\n  <li><span class=\"n2\">02</span><div><b>1 membership, up to 4 players</b>Each with their own name and saves.</div></li>\n  <li><span class=\"n2\">03</span><div><b>Your crew card</b>Shows on the TV every time you play.</div></li>\n  <li><span class=\"n2\">04</span><div><b>Scan and load</b>Scan the QR, pick your profile and play.</div></li>\n </ol>\n <div class=\"grow\"></div>\n <button class=\"b1\" data-go=\"s-join\">Create my save</button>\n</section>\n\n<section class=\"scr\" id=\"s-join\">\n <div class=\"hd\"><button class=\"bk\" data-back=\"s-ben\" aria-label=\"Back\"><svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><path d=\"M15 18l-6-6 6-6\"/></svg></button><span style=\"font-size:13px;color:#8f88a3\">Step 1 of 2</span></div>\n <div class=\"stp\"><i class=\"on\"></i><i></i></div>\n <h1 class=\"ttl\" style=\"margin-top:26px\">Create your save</h1><p class=\"lead\">We'll use your number to find your crew next time.</p>\n <label class=\"lb\" for=\"jp\">Phone number</label>\n <div class=\"fd\"><span class=\"ccw\"><span class=\"ccv\">+65</span></span><input id=\"jp\" inputmode=\"tel\" placeholder=\"9123 4567\" autocomplete=\"tel\"></div>\n <div class=\"err\" id=\"e1\" aria-live=\"polite\"></div>\n <p class=\"sm\">Removed from a crew? <a class=\"lk\" id=\"jxl\" href=\"#\">Use a claim code</a></p>\n <div id=\"jxw\" hidden><label class=\"lb\" for=\"jx\">Claim code \u2013 your saves come with you</label><div class=\"fd\"><input id=\"jx\" maxlength=\"9\" autocapitalize=\"characters\" autocomplete=\"off\" placeholder=\"ABCD-2345\"></div></div>\n <div class=\"grow\"></div>\n <button class=\"b1\" id=\"jgo\">Continue</button>\n <p class=\"fine\">Already a member? <a data-go=\"s-log\" href=\"#\">Log in</a></p>\n</section>\n\n<section class=\"scr\" id=\"s-log\">\n <div class=\"hd\"><button class=\"bk\" data-back=\"s-wel\" aria-label=\"Back\"><svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><path d=\"M15 18l-6-6 6-6\"/></svg></button><span class=\"chip\" data-rn>%%RNU%%</span></div>\n <h1 class=\"ttl\" style=\"margin-top:30px\">Load your save</h1><p class=\"lead\">Log in with your phone number and PIN.</p>\n <label class=\"lb\" for=\"lp\">Phone number</label>\n <div class=\"fd\"><span class=\"ccw\"><span class=\"ccv\">+65</span></span><input id=\"lp\" inputmode=\"tel\" placeholder=\"9123 4567\" autocomplete=\"tel\"></div>\n <label class=\"lb\" for=\"lk\">PIN</label>\n <div class=\"fd\" id=\"lkf\"><input id=\"lk\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" placeholder=\"4 to 8 numbers\" autocomplete=\"current-password\"></div><div class=\"err\" id=\"e2\" aria-live=\"polite\"></div>\n <p class=\"sm\" style=\"text-align:right\">Forgot your PIN? <a class=\"lk\" id=\"wa\" href=\"https://wa.me/6591625767?text=Hi%20Round2%2C%20I%20forgot%20my%20member%20PIN.%20My%20phone%20number%20is%20\" target=\"_blank\" rel=\"noopener\">WhatsApp us</a></p>\n <div class=\"grow\"></div>\n <button class=\"b1\" id=\"lgo\">Load my save</button>\n <p class=\"fine\">New here? <a data-go=\"s-ben\" href=\"#\">Create my save</a></p>\n</section>\n\n<section class=\"scr\" id=\"s-next\" style=\"overflow-y:auto\">\n <div class=\"hd\"><button class=\"bk\" data-back=\"s-join\" aria-label=\"Back\"><svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><path d=\"M15 18l-6-6 6-6\"/></svg></button><span style=\"font-size:13px;color:#8f88a3\">Step 2 of 2</span></div>\n <div class=\"stp\"><i class=\"on\"></i><i class=\"on\"></i></div>\n <h1 class=\"ttl\" style=\"margin-top:22px\">Name your crew</h1><p class=\"lead\">This goes on your card and the TV.</p>\n <div class=\"mk\"><div class=\"cd bcd tilt\" role=\"button\" tabindex=\"0\" aria-label=\"Flip your crew card\" id=\"mkcard\"><div class=\"bkf\" aria-hidden=\"true\"><div class=\"mg\"></div><div class=\"sgw\"><div class=\"sig\"><span class=\"sg\"></span></div><i>SIGNATURE</i></div><div class=\"cf\"></div><div class=\"fp\"><span>If found, return to 20 Haji Lane #02-00</span><img src=\"%%LOGO%%\" alt=\"\"></div></div><div class=\"dt\"></div><div class=\"sh\"></div><div class=\"rw\"><span class=\"tn\">ROUND2 CREW</span><img class=\"cl\" src=\"%%LOGO%%\" alt=\"\"></div><div class=\"cp\"></div><div><div class=\"cn\" id=\"mkname\">YOUR CREW</div><div class=\"cs ds\"><span><i>CREW SINCE</i><em data-since style=\"font-style:normal\">--/--</em></span></div></div></div></div>\n <label class=\"lb\" for=\"cnm\">Crew name</label>\n <div class=\"fd\"><input id=\"cnm\" maxlength=\"16\" autocomplete=\"off\" placeholder=\"e.g. Night Owls\"></div>\n <div class=\"j2x\">\n  <label class=\"lb\" for=\"jn\">You, the first player \u2013 your name on the PS4</label>\n  <div class=\"fd jnf\"><button type=\"button\" class=\"av g jav\" id=\"jav\" aria-label=\"Change your picture\">?</button><input id=\"jn\" maxlength=\"16\" autocomplete=\"nickname\" placeholder=\"2 to 16 letters or numbers\"></div>\n  <label class=\"lb\" for=\"jk\">Pick a PIN</label>\n  <div class=\"fd\"><input id=\"jk\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" placeholder=\"4 to 8 numbers\" autocomplete=\"new-password\"></div>\n  <label class=\"lb\" for=\"jk2\">PIN again</label>\n  <div class=\"fd\"><input id=\"jk2\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" autocomplete=\"new-password\"></div>\n </div>\n <div class=\"err\" id=\"e3\" aria-live=\"polite\"></div>\n <p class=\"sm\" id=\"mkhint\">Tap your picture to change it.</p>\n <div class=\"grow\"></div><button class=\"b1\" id=\"mkgo\">Create my save</button>\n</section>\n\n<section class=\"scr\" id=\"s-in\" style=\"overflow-y:auto\"><div class=\"ptr\" aria-hidden=\"true\"><div class=\"po\" id=\"po\"><i></i></div></div>\n <div class=\"hd\"><img class=\"logo\" src=\"%%LOGO%%\" alt=\"Round2\"><span class=\"chip\" data-rn>%%RNU%%</span></div>\n <div style=\"margin-top:22px;display:flex;justify-content:space-between;align-items:center;gap:10px\"><div style=\"min-width:0\"><div class=\"kk\" style=\"margin-bottom:6px\" id=\"tierlab\">ROUND2 CREW</div><div style=\"font-size:24px;font-weight:600;letter-spacing:-.01em;word-break:break-word\"><span style=\"font-weight:400;opacity:.7\">Hey,</span> <span data-crewn>your crew</span>!</div></div><span class=\"bd\" data-st=\"active\" id=\"mst\">Member</span></div>\n <div class=\"cd cdi tilt\" role=\"button\" tabindex=\"0\" aria-label=\"Flip your crew card\" id=\"incard\"><div class=\"bkf\" aria-hidden=\"true\"><div class=\"mg\"></div><div class=\"sgw\"><div class=\"sig\"><span class=\"sg\"></span></div><i>SIGNATURE</i></div><div class=\"cf\"></div><div class=\"fp\"><span>If found, return to 20 Haji Lane #02-00</span><img src=\"%%LOGO%%\" alt=\"\"></div></div><div class=\"dt\"></div><div class=\"sh\"></div><div class=\"rw\"><span class=\"tn\">ROUND2 CREW</span><img class=\"cl\" src=\"%%LOGO%%\" alt=\"\"></div><div class=\"cp\"></div><div class=\"stamp\" id=\"stamp\" aria-hidden=\"true\"><svg viewBox=\"0 0 60 60\" fill=\"none\" stroke=\"#f3dfa0\" stroke-width=\"1.2\" stroke-linecap=\"round\"><circle cx=\"30\" cy=\"30\" r=\"27\" opacity=\".55\"/><circle cx=\"30\" cy=\"30\" r=\"23.5\" stroke-dasharray=\"1 2.6\" opacity=\".7\"/><path d=\"M17 41c-6-8-4-20 4-25M43 41c6-8 4-20-4-25\" opacity=\".85\"/><path d=\"M15 34l-3 1M14 28l-3-1M16 22l-3-2M45 34l3 1M46 28l3-1M44 22l3-2\" opacity=\".85\"/><text x=\"30\" y=\"35.5\" text-anchor=\"middle\" font-family=\"Chakra Petch\" font-weight=\"600\" font-size=\"15\" fill=\"#f3dfa0\" stroke=\"none\">VII</text></svg><span class=\"sdots\"></span></div><span class=\"esweep\" aria-hidden=\"true\"></span><div><div class=\"cn\" data-crewu>YOUR CREW</div><div class=\"cs ds\"><span><i>CREW SINCE</i><em data-since style=\"font-style:normal\">--/--</em></span></div></div></div>\n <div class=\"pp\"><div class=\"pph\"><b id=\"ppt\">Room passport</b><span id=\"ppn\">0 of 7 rooms</span></div><div class=\"ppr\" id=\"ppr\"></div><p class=\"pps\" id=\"pps\" aria-live=\"polite\">Play in all 7 rooms to stamp your card.</p></div>\n <div style=\"font-size:15px;font-weight:600;margin-top:22px\" id=\"plh\">Who's playing in <span data-rnn>%%RN%%</span>?</div>\n <p class=\"sm\" id=\"plt\" style=\"margin:4px 0 0\" hidden>Tap a badge to skip a profile this time.</p>\n <p class=\"sm\" id=\"rshare\" hidden></p>\n <div class=\"pls\" id=\"pls\"></div>\n <p class=\"sm\" id=\"nokey\" hidden>To load your saves, open the Round2 tile on this room's PS4 and scan its code.</p>\n <div class=\"grow\"></div>\n <div class=\"err\" id=\"e4\" aria-live=\"polite\"></div><button class=\"b1\" id=\"ldb\">Load saves on the TV</button>\n <details class=\"more\"><summary><span class=\"mso\">Crew settings</span><span class=\"msc\">Hide crew settings</span></summary>\n  <div class=\"mi\"><a class=\"lk\" id=\"ren\" href=\"#\">Rename crew</a></div>\n  <div class=\"mi\" id=\"goneb\" hidden><b>Removed players</b><p class=\"sm\">Give each one their code. When they join Round2 with their own phone and type it, their saves move to their own account. Codes work once, for 30 days.</p><div id=\"gonel\"></div></div>\n  <div class=\"mi\" id=\"clmb\"><b>Got a claim code?</b><p class=\"sm\">Someone was removed from another crew and is joining yours \u2013 type their code and they come with their saves.</p><div class=\"fd\"><input id=\"cx\" maxlength=\"9\" autocapitalize=\"characters\" autocomplete=\"off\" placeholder=\"ABCD-2345\"></div><button class=\"b2 sb\" id=\"cb\">Add with their saves</button><div class=\"err\" id=\"e7\" aria-live=\"polite\"></div></div>\n  <div class=\"mi\"><b>Change PIN</b><div class=\"fd\"><input id=\"pio\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" placeholder=\"Current PIN\" autocomplete=\"current-password\"></div><div class=\"fd\"><input id=\"pin2\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" placeholder=\"New PIN (4 to 8 numbers)\" autocomplete=\"new-password\"></div><div class=\"fd\"><input id=\"pin3\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" placeholder=\"New PIN again\" autocomplete=\"new-password\"></div><button class=\"b2 sb\" id=\"pb\">Change PIN</button><div class=\"err\" id=\"e6\" aria-live=\"polite\"></div></div>\n  <div class=\"mi\" id=\"routw\" hidden><a class=\"lk\" id=\"rout\" href=\"#\">Log out of this room</a><div class=\"err\" id=\"e8\" aria-live=\"polite\"></div></div>\n  <p class=\"sm\" id=\"ph\"></p>\n </details>\n <p class=\"fine\"><a id=\"lo\" href=\"#\">Log out</a></p>\n</section>\n\n<section class=\"scr\" id=\"s-done\">\n <div class=\"dn\">\n  <div class=\"tvw\" id=\"tvw\"><svg class=\"tv\" viewBox=\"0 0 220 150\" aria-hidden=\"true\"><rect x=\"6\" y=\"6\" width=\"208\" height=\"124\" rx=\"16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"3\"/><path d=\"M80 144h60\" stroke=\"currentColor\" stroke-width=\"4\" stroke-linecap=\"round\"/></svg><div class=\"tva\" id=\"tva\"></div><div class=\"tvb\" id=\"tvb\"></div></div>\n  <h1 class=\"ttl c dnh\" style=\"font-size:34px;font-weight:600;margin-top:26px\">Saves loaded</h1>\n  <p class=\"lead c dnp\">Go play, <span data-crewn>your crew</span>.<br>Press PS on your controller and pick your profile on the TV in <span data-rnn>%%RN%%</span>.</p>\n  <p class=\"sm c\" id=\"dfail\" hidden>Some games didn't load \u2013 staff will check.</p>\n </div>\n <div class=\"grow\"></div><button class=\"b1\" data-go=\"s-in\">Done</button>\n</section>\n<div class=\"shb\" id=\"shb\"></div>\n<div class=\"sheet\" id=\"psh\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"psht\">\n <i class=\"grab\"></i>\n <h2 id=\"psht\">Edit player</h2>\n <div class=\"pprev\" id=\"pprw\"><div class=\"av g\" id=\"pav\">?</div></div>\n <div id=\"pnw\"><label class=\"lb\" for=\"pnm\" id=\"pnl\">Name on the TV</label>\n <div class=\"fd\"><input id=\"pnm\" maxlength=\"16\" autocomplete=\"off\" placeholder=\"e.g. Jay\"></div></div><div class=\"err\" id=\"e5\" aria-live=\"polite\"></div>\n <div id=\"ppw\"><div class=\"lb\">Picture on the PS4</div>\n <div class=\"pgrid\" id=\"pgrid\"></div>\n <div class=\"pbar\"><button type=\"button\" id=\"pshuf\">Shuffle</button><button type=\"button\" id=\"pbrw\">Browse all</button></div>\n <div class=\"pnav\" id=\"pnav\" hidden><button type=\"button\" id=\"pprv\" aria-label=\"Previous page\">\u2039</button><span id=\"ppg\">Page 1</span><button type=\"button\" id=\"pnxt\" aria-label=\"Next page\">\u203a</button></div></div>\n <div class=\"pfoot\"><button class=\"b1\" id=\"psave\">Save</button>\n <p class=\"fine\" style=\"margin:8px 0 0\" id=\"pdelw\"><a id=\"pdel\" href=\"#\">Remove from crew</a></p>\n <div id=\"prm\" hidden><p class=\"sm\" id=\"prmt\"></p><div class=\"fd\"><input id=\"rpin\" type=\"password\" inputmode=\"numeric\" maxlength=\"8\" placeholder=\"Your PIN\" autocomplete=\"current-password\"></div><button class=\"b2 sb\" id=\"prmgo\">Remove</button></div></div>\n</div>\n</div>\n\n<script>\nvar R=%%RJSON%%,cur='s-wel';\nfunction go(id,back){if(id===cur)return;if(id==='s-wel'&&window.welcome)setTimeout(welcome,0);var a=document.getElementById(cur),b=document.getElementById(id);a.classList.remove('show');a.classList.toggle('back',!back);b.classList.remove('back');if(back)b.classList.add('back');b.offsetWidth;b.classList.add('show');b.classList.remove('back');b.querySelectorAll('.a').forEach(function(e){e.style.animation='none';e.offsetWidth;e.style.animation=''});cur=id}\ndocument.addEventListener('click',function(e){var t=e.target.closest('[data-go],[data-back]');if(!t)return;e.preventDefault();if(t.dataset.go)go(t.dataset.go);else go(t.dataset.back,true)});\n/* save orb: 7 room-colour marbles burst out of the orb, then orbit it like a planet ring (behind & in front) with comet tails.\n   They lean toward your finger. Tap one (or wait): it charges up (swells + shakes), then dives in like a drop -> ripple,\n   splash, jelly squish, and a shockwave knocks the others outward. Each catch speeds the ring up; the last marble glows,\n   pulses and takes a slow, big arc. The orb fills in the colour of the room you're in (--ac). Full = blop-blop jelly bounces + liquid slosh, bubbles and a holo scan line, then breathes + pings\n   (\"press me\"); tapping it empties it and the marbles burst out again (a little game). */\n(function(){var N=['vale','atlas','kai','bella','scarlett','kaeden','max'],ring=document.getElementById('ring'),fx=document.getElementById('fx'),wv=document.getElementById('wv'),sr=document.getElementById('cnt'),ow=document.getElementById('ow'),orb=document.getElementById('orb'),fill=document.getElementById('fill'),n=0,tm,RM=matchMedia('(prefers-reduced-motion: reduce)').matches,\n  tl=document.createElement('canvas'),tx,ph=0,lastT=performance.now(),spawnT=performance.now(),ptr=null;\n tl.width=tl.height=600;tl.className='tl';ow.insertBefore(tl,fx);tx=tl.getContext('2d');tx.scale(2,2);\n var G=N.map(function(k,i){var g=document.createElement('button');g.className='gm';g.style.setProperty('--c',R[k]);g.style.setProperty('--d',i*.37);g.setAttribute('aria-label','Collect the '+k+' marble');g.innerHTML='<i></i>';ring.appendChild(g);\n   var o={k:k,i:i,el:g,a:i*Math.PI*2/7,st:'orbit',x:0,y:0,d:0,push:0,tail:[]};g.onpointerdown=function(e){e.preventDefault();take(o);clearTimeout(tm);tm=setTimeout(auto,2600)};return o});\n var TILT=-10*Math.PI/180,ct=Math.cos(TILT),stl=Math.sin(TILT);\n function back(p){var c=1.9;p-=1;return 1+p*p*((c+1)*p+c)}\n function cl(v){return v<0?0:v>1?1:v}\n function pos(o,t){var th=o.a+ph,sp=RM?1:back(cl((t-spawnT-o.i*70)/650)),ex=Math.cos(th)*134,ey=Math.sin(th)*66,bob=Math.sin(t*.0031+o.a*3)*5,\n   x=ex*ct-ey*stl,y=ex*stl+ey*ct-6,r=Math.sqrt(x*x+y*y)||1;x+=x/r*o.push;y+=y/r*o.push;x*=sp;y=y*sp+bob*sp;\n   if(ptr){var dx=ptr.x-x,dy=ptr.y-y,dd=Math.sqrt(dx*dx+dy*dy);if(dd<110){var f=(1-dd/110)*18;x+=dx/dd*f;y+=dy/dd*f}}\n   return {x:x,y:y,d:Math.sin(th),sp:sp}}\n function spark(x,y,c,dx,dy,dur,star,sz){var p=document.createElement('span');p.className='sp'+(star?' st':'');p.style.setProperty('--c',c);if(sz){p.style.width=p.style.height=sz+'px';p.style.margin=(-sz/2)+'px'}fx.appendChild(p);\n  var an=p.animate([{transform:'translate('+x+'px,'+y+'px) scale(1)',opacity:1},{transform:'translate('+(x+dx)+'px,'+(y+dy)+'px) scale(0) rotate(90deg)',opacity:0}],{duration:dur,easing:'cubic-bezier(.2,.7,.3,1)'});an.onfinish=function(){p.remove()}}\n function loop(t){var dt=Math.min(50,t-lastT);lastT=t;if(window.orbAwake&&!orbAwake()){requestAnimationFrame(loop);return}if(!RM)ph+=dt*.00045*(1+n*.28);\n  tx.clearRect(0,0,300,300);var left=G.filter(function(o){return o.st==='orbit'}).length;\n  G.forEach(function(o){o.push*=.9;\n   if(o.st==='orbit'){var p=pos(o,t),f=(p.d+1)/2,last=left===1&&n===6,pu=last?1+.18*Math.sin(t*.012):1;o.x=p.x;o.y=p.y;o.d=p.d;\n    o.el.style.transform='translate('+p.x.toFixed(1)+'px,'+p.y.toFixed(1)+'px) scale('+((.7+.5*f)*pu*(.4+.6*cl(p.sp))).toFixed(3)+')';o.el.style.zIndex=p.d>0?3:1;o.el.style.opacity=(.5+.5*f).toFixed(2);o.el.style.filter=p.d>0?(last?'brightness(1.3) drop-shadow(0 0 10px '+R[o.k]+')':''):'blur('+(1.2*(1-f)).toFixed(1)+'px)';\n    o.tail.unshift([p.x,p.y,f]);if(o.tail.length>10)o.tail.pop()}\n   else if(o.tail.length)o.tail.pop();\n   if(!RM&&o.tail.length>2){tx.lineCap='round';for(var j=1;j<o.tail.length;j++){var a=o.tail[j-1],b=o.tail[j],q=1-j/o.tail.length;tx.strokeStyle=R[o.k];tx.globalAlpha=.45*q*(.35+.65*a[2]);tx.lineWidth=(2+5*a[2])*q;tx.beginPath();tx.moveTo(150+a[0],150+a[1]);tx.lineTo(150+b[0],150+b[1]);tx.stroke()}tx.globalAlpha=1}});\n  if(!RM&&Math.random()<.08){var o=G[Math.random()*7|0];if(o.st==='orbit')spark(o.x,o.y,R[o.k],(Math.random()-.5)*20,(Math.random()-.5)*20,700,true,7)}\n  requestAnimationFrame(loop)}\n requestAnimationFrame(loop);\n ow.addEventListener('pointermove',function(e){var r=ow.getBoundingClientRect();ptr={x:e.clientX-r.left-150,y:e.clientY-r.top-150}});\n ow.addEventListener('pointerleave',function(){ptr=null});ow.addEventListener('pointerup',function(e){if(e.pointerType!=='mouse')ptr=null});\n function take(o){if(o.st!=='orbit')return;o.st='charge';var x0=o.x,y0=o.y,c=R[o.k],last=n===6,t0=performance.now(),CH=RM?0:200;\n  o.el.style.zIndex=5;o.el.style.filter='brightness(1.35) drop-shadow(0 0 12px '+c+')';o.el.style.opacity=1;if(navigator.vibrate)navigator.vibrate(8);\n  if(!RM){spark(x0,y0,c,0,0,420,false,34);for(var j=0;j<6;j++){var a=j*Math.PI/3;spark(x0+Math.cos(a)*26,y0+Math.sin(a)*26,c,-Math.cos(a)*22,-Math.sin(a)*22,CH+60,true,6)}}\n  (function chg(t){var p=Math.min(1,(t-t0)/(CH||1)),sh=(1-p)*0+p*3*Math.sin(t*.09);\n   o.el.style.transform='translate('+(x0+sh).toFixed(1)+'px,'+(y0+sh*.6).toFixed(1)+'px) scale('+(1+.55*Math.sin(p*Math.PI/2)).toFixed(3)+')';\n   if(p<1)requestAnimationFrame(chg);else fly(o,x0,y0,c,last)})(t0)}\n function fly(o,x0,y0,c,last){o.st='fly';var t0=performance.now(),D=RM?1:last?1050:620,k=0,px=x0,py=y0,ty=82-164*n/7-4,cx=x0*(last?-.4:.35),cy=Math.min(y0,-60)-(last?175:110);\n  (function fl(t){var p=Math.min(1,(t-t0)/D),e=Math.pow(p,last?1.9:1.5),u=1-e,x=u*u*x0+2*u*e*cx,y=u*u*y0+2*u*e*cy+e*e*ty,dx=x-px,dy=y-py,sp=Math.sqrt(dx*dx+dy*dy),st=1+Math.min(sp*.045,.75),ang=Math.atan2(dy,dx)*180/Math.PI,sz=(last?1.5:1.25)-.5*p;px=x;py=y;\n   o.el.style.transform='translate('+x.toFixed(1)+'px,'+y.toFixed(1)+'px) rotate('+ang.toFixed(1)+'deg) scale('+(sz*st).toFixed(3)+','+(sz/st).toFixed(3)+')';\n   if(!RM&&(k++%(last?1:2)===0))spark(x,y,k%5===0?'#fff':c,-dx*2+(Math.random()-.5)*8,-dy*2+(Math.random()-.5)*8,last?620:420,last&&k%4===0,3+Math.random()*(last?5:3));\n   if(p<1)requestAnimationFrame(fl);else land(o,last)})(t0)}\n function land(o,last){var sy0=82-164*n/7,ch=2*Math.sqrt(Math.max(0,82*82-sy0*sy0))*.85;if(!RM&&ch>10){var r=document.createElement('div');r.className='rip';fx.appendChild(r);var an=r.animate([{width:'10px',height:'4px',margin:(sy0-2)+'px 0 0 -5px',opacity:1},{width:ch+'px',height:'14px',margin:(sy0-7)+'px 0 0 '+(-ch/2)+'px',opacity:0}],{duration:650,easing:'cubic-bezier(.2,.7,.3,1)'});an.onfinish=function(){r.remove()}}\n  o.st='in';o.el.style.opacity=0;o.el.style.filter='';n++;var lv=n*100/7,sy=82-164*n/7;\n  fill.style.height=lv+'%';wv.style.bottom=lv+'%';wv.style.color='color-mix(in srgb,var(--ac) 80%,#fff)';\n  orb.classList.remove('bump');void orb.offsetWidth;orb.classList.add('bump');\n  G.forEach(function(g){if(g.st==='orbit')g.push=last?0:26});\n  if(!RM){var sw=document.createElement('div');sw.className='shock';fx.appendChild(sw);sw.animate([{transform:'scale(.9)',opacity:.65},{transform:'scale(2.1)',opacity:0}],{duration:600,easing:'cubic-bezier(.2,.7,.3,1)'}).onfinish=function(){sw.remove()};\n   for(var j=0;j<9;j++){var a=-Math.PI*(.15+.7*Math.random());spark((Math.random()-.5)*60,sy,j%3?'var(--ac)':R[o.k],Math.cos(a)*(20+Math.random()*30),Math.sin(a)*(30+Math.random()*30),600+Math.random()*300,j%4===0,5)}}\n  sr.textContent=n+' of 7 collected';if(navigator.vibrate)navigator.vibrate(12);\n  if(n===7)setTimeout(saved,last?120:350)}\n function saved(){orb.classList.add('full');\n  if(!RM){orb.classList.remove('blop');fill.classList.remove('slosh');void orb.offsetWidth;orb.classList.add('blop');fill.classList.add('slosh');\n   if(navigator.vibrate)setTimeout(function(){navigator.vibrate([10,140,10,150,6])},140);\n   var sc=document.getElementById('scan');setTimeout(function(){sc.classList.remove('go');void sc.offsetWidth;sc.classList.add('go')},1250);\n   for(var b=0;b<12;b++)(function(b){setTimeout(function(){var e=document.createElement('i'),z=3+Math.random()*7;e.className='bub';e.style.width=e.style.height=z+'px';e.style.left=(18+Math.random()*64)+'%';document.getElementById('oin').appendChild(e);\n    e.animate([{transform:'translate(0,0)',opacity:0},{opacity:.9,offset:.15},{transform:'translate('+((Math.random()-.5)*16)+'px,-150px)',opacity:0}],{duration:1100+Math.random()*700,easing:'cubic-bezier(.3,.1,.6,1)'}).onfinish=function(){e.remove()}},200+b*110)})(b)}\n  setTimeout(function(){orb.classList.remove('blop');fill.classList.remove('slosh');ow.classList.add('ready');orb.tabIndex=0},RM?300:2200);wv.style.color='transparent';sr.textContent='Saved. One save for all 7 rooms.';ow.classList.remove('saved');void ow.offsetWidth;ow.classList.add('saved');if(navigator.vibrate)navigator.vibrate([12,50,24]);\n  if(!RM)for(var j=0;j<42;j++){var a=Math.random()*Math.PI*2,r=90+Math.random()*80;spark(Math.cos(a)*70,Math.sin(a)*70,R[N[j%7]],Math.cos(a)*r,Math.sin(a)*r,900+Math.random()*600,j%3===0,j%3?6:12)}}\n function auto(){clearTimeout(tm);(function nx(){var o=G.filter(function(o){return o.st==='orbit'});if(!o.length)return;\n  o.sort(function(a,b){return b.d-a.d});tm=setTimeout(function(){take(o[0]);nx()},n?(n===5?1300:700):1700)})()}\n function reset(){clearTimeout(tm);n=0;spawnT=performance.now();fill.style.height='0';wv.style.bottom='0';wv.style.color='transparent';sr.textContent='0 of 7 collected';orb.classList.remove('full','blop');fill.classList.remove('slosh');ow.classList.remove('saved','ready');G.forEach(function(o){o.st='orbit';o.push=0;o.tail=[];o.el.style.opacity=1})}\n var lp=null,lpDone=false;orb.addEventListener('pointerdown',function(){if(n===7)return;lpDone=false;orb.classList.add('chg');lp=setTimeout(function(){lpDone=true;orb.classList.remove('chg');clearTimeout(tm);if(navigator.vibrate)navigator.vibrate([20,30,20]);\n   var left=G.filter(function(o){return o.st==='orbit'});left.forEach(function(o,i){setTimeout(function(){take(o)},i*110)})},480)});\n ['pointerup','pointerleave','pointercancel'].forEach(function(ev){orb.addEventListener(ev,function(){clearTimeout(lp);orb.classList.remove('chg')})});\n orb.onclick=function(){if(lpDone){lpDone=false;return}if(n===7&&ow.classList.contains('ready')){orb.classList.add('press');if(navigator.vibrate)navigator.vibrate(15);setTimeout(function(){orb.classList.remove('press');reset();auto()},160)}};\n orb.onkeydown=function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();orb.onclick()}};\n window.saveOrb={reset:reset,auto:auto};auto();})();\n/* welcome buttons flip between the game words and plain sign up / log in */\n(function(){if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;var w=[].slice.call(document.querySelectorAll('#s-wel .sw')),a=false;setInterval(function(){a=!a;w.forEach(function(e,i){setTimeout(function(){e.classList.toggle('alt',a)},i*140)})},2000)})();\n/* ---- motion helpers ---- */\nvar RMx=matchMedia('(prefers-reduced-motion: reduce)').matches;\nfunction stagger(sec){var items=[],kids=[].slice.call(sec.children);kids.forEach(function(k){if(k.matches('.nl,.pls')){[].slice.call(k.children).forEach(function(li){items.push(li)})}else items.push(k)});\n items.forEach(function(el,i){el.classList.remove('ent');el.style.setProperty('--i',i);void el.offsetWidth;el.classList.add('ent')})}\nfunction countUp(sec){sec.querySelectorAll('.cnt').forEach(function(el){var to=+el.dataset.to,t0=null;if(RMx){el.textContent=to;return}\n function f(ts){if(!t0)t0=ts;var p=Math.min(1,(ts-t0-350)/700);if(p<0)p=0;el.textContent=Math.round(to*(1-Math.pow(1-p,3)));if(p<1)requestAnimationFrame(f)}requestAnimationFrame(f)})}\nvar _go=go;go=function(id,back){_go(id,back);var s=document.getElementById(id);stagger(s);countUp(s);\n if(id==='s-in'){var c=document.getElementById('incard');c.classList.remove('flip');void c.offsetWidth;c.classList.add('flip')}\n s.querySelectorAll('.stp i.on').forEach(function(i){i.classList.remove('on');void i.offsetWidth;i.classList.add('on')})};\nstagger(document.getElementById('s-wel'));\n/* ripple on every pill button */\ndocument.addEventListener('pointerdown',function(e){var b=e.target.closest('.b1,.b2');if(!b||RMx)return;var r=b.getBoundingClientRect(),d=Math.max(r.width,r.height)*2.2,s=document.createElement('span');s.className='rp';s.style.width=s.style.height=d+'px';s.style.left=(e.clientX-r.left-d/2)+'px';s.style.top=(e.clientY-r.top-d/2)+'px';b.appendChild(s);setTimeout(function(){s.remove()},650)});\n/* cards tilt toward your finger */\ndocument.querySelectorAll('.tilt').forEach(function(c){function m(e){var r=c.getBoundingClientRect(),x=(e.clientX-r.left)/r.width-.5,y=(e.clientY-r.top)/r.height-.5;if(c._drag)return;c.style.transform='perspective(700px) rotateY('+(x*22)+'deg) rotateX('+(-y*22)+'deg)'}\n c.addEventListener('pointermove',m);c.addEventListener('pointerdown',m);['pointerleave','pointerup','pointercancel'].forEach(function(n){c.addEventListener(n,function(){if(!c._drag)c.style.transform=''})})});\n/* tap a card to flip it over: the back has a signature strip with a random line */\n(function(){var L=['Sup homie','GG, see you next round','Press start to continue','Player 2 has entered the chat','No rage quits','Respawn at Round2','Achievement unlocked: regular','One more game?','Main character energy','Snacks first, games after','Your couch misses you','Don\\'t forget to save!','Certified night owl','Pause? Never heard of it'],last=-1,RM=matchMedia('(prefers-reduced-motion: reduce)').matches;\n function pick(){var i;do{i=Math.random()*L.length|0}while(i===last);last=i;return L[i]}\n document.querySelectorAll('.cd').forEach(function(c){var busy=false;\n  function flip(){if(busy)return;busy=true;var toBack=!c.classList.contains('back');if(toBack){c.querySelector('.sg').textContent=pick();faces(c)}if(navigator.vibrate)navigator.vibrate(8);\n   if(RM){c.classList.toggle('back');busy=false;return}\n   c.animate([{transform:'perspective(800px) rotateY(0)'},{transform:'perspective(800px) rotateY(90deg) scale(.97)'}],{duration:200,easing:'cubic-bezier(.5,0,.9,.5)'}).onfinish=function(){\n    c.classList.toggle('back');c.animate([{transform:'perspective(800px) rotateY(-90deg) scale(.97)'},{transform:'perspective(800px) rotateY(8deg)',offset:.75},{transform:'perspective(800px) rotateY(0)'}],{duration:420,easing:'cubic-bezier(.2,.7,.3,1)'}).onfinish=function(){busy=false}}}\n  /* swipe left or right: the card follows your finger and flips over past the halfway point */\n  var sx=0,sy=0,dx=0,on=false,moved=false,pid=null;\n  c.addEventListener('pointerdown',function(e){if(busy)return;on=true;moved=false;sx=e.clientX;sy=e.clientY;dx=0;pid=e.pointerId});\n  c.addEventListener('pointermove',function(e){if(!on||e.pointerId!==pid)return;dx=e.clientX-sx;var dy=e.clientY-sy;\n   if(!moved){if(Math.abs(dx)<8)return;if(Math.abs(dy)>Math.abs(dx)){on=false;return}moved=true;c._drag=true;c.classList.add('drag');try{c.setPointerCapture(pid)}catch(_){}}\n   var a=Math.max(-80,Math.min(80,dx*.4));c.style.transform='perspective(1200px) rotateY('+a+'deg)'});\n  function end(){if(!on)return;on=false;if(!moved)return;var a=Math.max(-80,Math.min(80,dx*.4)),dir=dx>0?1:-1;c.classList.remove('drag');\n   if(Math.abs(dx)>70){busy=true;var toBack=!c.classList.contains('back');if(toBack){c.querySelector('.sg').textContent=pick();faces(c)}if(navigator.vibrate)navigator.vibrate(8);\n    c.animate([{transform:'perspective(1200px) rotateY('+a+'deg)'},{transform:'perspective(1200px) rotateY('+(90*dir)+'deg)'}],{duration:Math.max(140,320*(1-Math.abs(a)/90)),easing:'cubic-bezier(.4,0,.6,1)'}).onfinish=function(){\n     c.classList.toggle('back');c.style.transform='';c.animate([{transform:'perspective(1200px) rotateY('+(-90*dir)+'deg)'},{transform:'perspective(1200px) rotateY(0)'}],{duration:560,easing:'cubic-bezier(.22,1,.36,1)'}).onfinish=function(){busy=false;c._drag=false}}}\n   else{c.animate([{transform:'perspective(1200px) rotateY('+a+'deg)'},{transform:'perspective(1200px) rotateY(0)'}],{duration:450,easing:'cubic-bezier(.22,1,.36,1)'});c.style.transform='';c._drag=false}\n   c._sw=Date.now()}\n  c.addEventListener('pointerup',end);c.addEventListener('pointercancel',end);\n  c.addEventListener('click',function(e){if(c._sw&&Date.now()-c._sw<350)return;flip()});c.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();flip()}})})})();\n/* the phone frame never scrolls (focusing inputs in sheets used to push it) */\n(function(){var ph=document.querySelector('.ph');ph.addEventListener('scroll',function(){if(ph.scrollTop||ph.scrollLeft){ph.scrollTop=0;ph.scrollLeft=0}})})();\n/* pull a sheet down to close it (drag the handle/title, or anywhere when it's scrolled to the top) */\n(function(){var bd=document.getElementById('shb');\n document.querySelectorAll('.sheet').forEach(function(sh){var y0=0,x0=0,dy=0,t0=0,st=0,drag=false;\n  function start(x,y,tg){if(tg.closest('input,select,textarea'))return false;x0=x;y0=y;dy=0;t0=Date.now();st=0;drag=false;return true}\n  function move(x,y,e){var d=y-y0;if(!drag){if(Math.abs(d)<8)return;if(Math.abs(x-x0)>Math.abs(d)||d<0||sh.scrollTop>0){y0=1e9;return}drag=true;sh.classList.add('drag')}\n   if(e&&e.cancelable)e.preventDefault();dy=Math.max(0,d);sh.style.transform='translateY('+(dy<40?dy:40+(dy-40)*.9)+'px)';bd.style.opacity=Math.max(0,1-dy/400)}\n  function end(){if(!drag)return;drag=false;sh.classList.remove('drag');var v=dy/Math.max(1,Date.now()-t0);sh.style.transform='';bd.style.opacity='';\n   if(dy>110||v>.6){if(navigator.vibrate)navigator.vibrate(6);bd.click()}sh._dragged=Date.now()}\n  sh.addEventListener('touchstart',function(e){if(!start(e.touches[0].clientX,e.touches[0].clientY,e.target))y0=1e9},{passive:true});\n  sh.addEventListener('touchmove',function(e){if(y0===1e9)return;move(e.touches[0].clientX,e.touches[0].clientY,e)},{passive:false});\n  sh.addEventListener('touchend',end);sh.addEventListener('touchcancel',end);\n  sh.addEventListener('mousedown',function(e){if(!start(e.clientX,e.clientY,e.target))return;function mm(ev){move(ev.clientX,ev.clientY)}function mu(){document.removeEventListener('mousemove',mm);document.removeEventListener('mouseup',mu);end()}document.addEventListener('mousemove',mm);document.addEventListener('mouseup',mu)});\n  sh.addEventListener('click',function(e){if(sh._dragged&&Date.now()-sh._dragged<300){e.stopPropagation();e.preventDefault()}},true)})})();\n/* 6 the crew's faces on the back of the card */\nfunction faces(c){var f=c.querySelector('.cf');if(!f)return;f.innerHTML='';var av=document.querySelectorAll('#pls .pl:not(.padd) .av'),n=0;\n [].slice.call(av,0,5).reverse().forEach(function(a){n++;var b=document.createElement('b'),im=a.querySelector('img');if(im)b.innerHTML='<img src=\"'+im.src+'\" alt=\"\">';else{b.textContent=a.textContent;if(a.style.background)b.style.background=a.style.background}f.appendChild(b)});\n var i=document.createElement('i');i.textContent=n+' PLAYERS';f.appendChild(i)}\nfunction toast(t){var ph=document.querySelector('.ph'),e=document.createElement('div');e.className='toast';e.textContent=t;ph.appendChild(e);e.animate([{opacity:0,transform:'translate(-50%,-8px)'},{opacity:1,transform:'translate(-50%,0)',offset:.12},{opacity:1,offset:.85},{opacity:0}],{duration:2600}).onfinish=function(){e.remove()}}\n/* ===== Round2 member page v3 \u2013 real data (engine /m/api, same calls as v2) ===== */\nvar $=function(i){return document.getElementById(i)},T=null,M=null,PICS=[],AV={all:[],lapy:[]},RS=null,TICK={},JAV='',SH=null,SHAV='',LIVE=false;\nvar QS=new URLSearchParams(location.search),ROOM=QS.get('room')||'',KEY=QS.get('k')||'',RK='%%ROOMKEY%%',RNM=%%RNJSON%%,RAV='%%RAV%%';\ntry{T=localStorage.getItem('r2.mem')}catch(e){}\nfunction esc(s){return String(s==null?'':s).replace(/[&<>\"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]})}\nfunction avu(n){return '/m/av/'+n+'.png'}\nfunction api(o){if(T)o.tok=T;return fetch('/m/api',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json()}).catch(function(){return{error:'No connection \u2013 try again.'}})}\nfunction keep(t){T=t;try{localStorage.setItem('r2.mem',t)}catch(e){}}\nfunction memo(v){try{if(v===undefined)return localStorage.getItem('r2crew');if(v)localStorage.setItem('r2crew',v);else localStorage.removeItem('r2crew')}catch(e){return null}}\nfunction msg(id,t,ok){var e=$(id);if(!e)return;e.textContent=t||'';e.style.color=ok?'#3fe0a0':''}\nfunction shake(el){if(!el)return;el.classList.remove('shake');void el.offsetWidth;el.classList.add('shake');if(navigator.vibrate)navigator.vibrate([10,40,10])}\nfunction bad(id,m,eid){var q=$(id);if(q){shake(q.closest('.fd')||q);q.focus({preventScroll:true})}if(eid)msg(eid,m)}\nfunction busy(b,on,t){b.disabled=!!on;if(t)b.textContent=t}\nfunction st(e,s,w){e.setAttribute('data-st',s);e.textContent=w}\nfunction nice(n){return String(n||'').replace(/(^|\\s)(\\S)/g,function(m,a,b){return a+b.toUpperCase()})}\nfunction mmyy(t){var d=new Date(t||Date.now());return ('0'+(d.getMonth()+1)).slice(-2)+'/'+String(d.getFullYear()).slice(-2)}\nfunction setCrew(n){var t=nice(n||'your crew');document.querySelectorAll('[data-crewn]').forEach(function(e){e.textContent=t});document.querySelectorAll('[data-crewu]').forEach(function(e){e.textContent=String(n||'YOUR CREW').toUpperCase()})}\nfunction face(p){return p&&p.av?'<img src=\"'+avu(p.av)+'\" alt=\"\">':esc(String((p&&p.shown)||'?').charAt(0).toUpperCase())}\nvar COLS=['#4aa8ff','#9b7cff','#ff8a5c','#3fd0c9'];\n\n/* welcome: a phone that logged in before sees \"Welcome back\" with Load my save first */\nfunction welcome(){var c=T?memo():null,wb=$('wb'),b1=$('wjoin'),b2=$('wload');\n if(c){setCrew(c);$('wt').textContent='Welcome back';$('wl').textContent='Hey, '+nice(c)+'! Your save is ready.';b1.className='b2';b2.className='b1';wb.classList.add('back-first');$('wnot').hidden=false}\n else{$('wt').textContent='Welcome';$('wl').textContent='7 rooms. One save. Pick up in any of them.';b1.className='b1';b2.className='b2';wb.classList.remove('back-first');$('wnot').hidden=true}}\n$('wload').onclick=function(){if(T&&M){show({me:M});return}if(T){api({act:'me'}).then(function(r){if(r.ok)show(r);else{out();go('s-log')}});return}go('s-log')};\n$('wforget').onclick=function(e){e.preventDefault();out()};\n\n/* join step 1: phone (+ claim code) */\n$('jxl').onclick=function(e){e.preventDefault();$('jxw').hidden=false;$('jx').focus()};\n$('jgo').onclick=function(){var d=$('jp').value.replace(/\\D/g,'');if(d.length!==8){bad('jp','Enter your 8-digit phone number.','e1');return}msg('e1');go('s-next')};\n$('jp').oninput=function(){msg('e1')};\n/* join step 2: crew name lands on the card as you type; first player + picture + PIN; one \"join\" call */\n(function(){var inp=$('cnm'),nm=$('mkname'),card=$('mkcard'),done=null;\n function draw(){var v=inp.value.trim();if(card.classList.contains('back'))card.click();\n  if(!v){nm.textContent='YOUR CREW';nm.classList.add('ph0');return}nm.classList.remove('ph0');\n  var old=nm.textContent,nu=v.toUpperCase(),h='';for(var i=0;i<nu.length;i++){var ch=nu[i]===' '?'&nbsp;':esc(nu[i]);h+=(i>=old.length||old[i]!==nu[i]||nm.classList.contains('ph0'))&&i===nu.length-1?'<span class=\"ch\">'+ch+'</span>':ch}nm.innerHTML=h}\n nm.classList.add('ph0');inp.addEventListener('input',draw);\n $('mkgo').onclick=function(){var b=this;msg('e3');if(done){show(done);return}\n  if(inp.value.trim().length<2){bad('cnm','Give your crew a name (2 to 16 letters).','e3');return}\n  if($('jn').value.trim().length<2){bad('jn','Type your name for the PS4 (2 to 16 letters or numbers).','e3');return}\n  if(!/^\\d{4,8}$/.test($('jk').value)){bad('jk','The PIN must be 4 to 8 numbers.','e3');return}\n  if($('jk').value!==$('jk2').value){bad('jk2','The two PINs are not the same.','e3');return}\n  busy(b,1,'Creating\u2026');api({act:'join',crew:inp.value,name:$('jn').value,phone:$('jp').value,pin:$('jk').value,av:JAV,claim:$('jx').value}).then(function(r){busy(b,0,'Create my save');\n   if(r.error){if(r.login){$('lp').value=$('jp').value;go('s-log');msg('e2',r.error);$('lk').focus();return}\n    if(r.field==='jp'||r.field==='jx'){go('s-join',true);if(r.field==='jx')$('jxw').hidden=false;bad(r.field,r.error,'e1');return}\n    bad({jc:'cnm',jn:'jn',jk:'jk'}[r.field]||'jn',r.error,'e3');return}\n   keep(r.tok);M=r.me;memo(M.crew);done=r;setCrew(M.crew);card.querySelectorAll('[data-since]').forEach(function(e){e.textContent=mmyy(M.since)});\n   if(!card.classList.contains('back'))card.click();$('mkhint').textContent=r.claimed?'Saved! '+r.claimed+'\u2019s saves came with you.':'Saved! Tap the card to flip it back.';b.textContent='Load my save';if(navigator.vibrate)navigator.vibrate([10,60,16])})}})();\n$('jav').onclick=function(){openSheet('join')};\nfunction paintJav(){var b=$('jav');b.innerHTML=JAV?'<img src=\"'+avu(JAV)+'\" alt=\"\">':'?'}\n\n/* log in */\n$('lgo').onclick=function(){var b=this,p=$('lk').value.replace(/\\D/g,'');msg('e2');\n if($('lp').value.replace(/\\D/g,'').length!==8){bad('lp','Enter your 8-digit phone number.','e2');return}\n if(p.length<4){bad('lk','Your PIN is 4 to 8 numbers.','e2');return}\n busy(b,1,'Loading\u2026');api({act:'login',phone:$('lp').value,pin:$('lk').value}).then(function(r){busy(b,0,'Load my save');\n  if(r.error){if(r.join){$('jp').value=$('lp').value;go('s-join');msg('e1',r.error);return}$('lk').value='';bad('lk',r.error,'e2');return}\n  keep(r.tok);show(r)})};\n$('lp').oninput=function(){$('wa').href='https://wa.me/6591625767?text='+encodeURIComponent('Hi Round2, I forgot my member PIN. My phone number is '+$('lp').value.trim())};\n\n/* logged in */\nfunction show(r,stay){if(r.pics)PICS=r.pics;M=r.me;memo(M.crew);setCrew(M.crew);\n $('tierlab').textContent=M.staff?'ROUND2 STAFF':'ROUND2 CREW';st($('mst'),'active',M.staff?'Staff':'Member');\n document.querySelectorAll('#incard .tn').forEach(function(e){e.textContent=M.staff?'ROUND2 STAFF':'ROUND2 CREW'});\n $('incard').querySelectorAll('[data-since]').forEach(function(e){e.textContent=mmyy(M.since)});\n $('ph').textContent='Phone '+M.phone;var G=M.gone||[];$('goneb').hidden=!G.length;\n $('gonel').innerHTML=G.map(function(g){return '<p class=\"sm\"><b>'+esc(g.shown)+'</b> \u2013 code <b class=\"code\">'+esc(g.code)+'</b> until '+new Date(g.until).toLocaleDateString('en-SG',{day:'numeric',month:'short'})+'</p>'}).join('');\n $('clmb').hidden=M.players.length>=M.max;paintPassport();v5card();rows();roomst();if(!stay)go('s-in')}\nfunction canLoad(){return !!(ROOM&&KEY)}\nfunction rows(){LIVE=canLoad();var mainok=!RS||RS.mainok!==false;$('plh').innerHTML=ROOM&&RNM?'Who\u2019s playing in <span data-rnn>'+esc(RNM)+'</span>?':'Your players';\n var out='';if(TICK.main==null)TICK.main=1;\n if(LIVE&&mainok&&RNM)out+='<div class=\"pl rm'+(TICK.main?'':' off')+'\" data-s=\"main\"><div class=\"av pic\">'+(RAV?'<img src=\"'+RAV+'\" alt=\"\">':esc(RNM.charAt(0)))+'</div><b>'+esc(RNM)+' profile</b>'+badge('main')+'</div>';\n M.players.forEach(function(p,i){if(TICK[p.slot]==null)TICK[p.slot]=1;out+='<div class=\"pl pe'+(LIVE&&!TICK[p.slot]?' off':'')+'\" data-s=\"'+esc(p.slot)+'\" data-n=\"'+esc(p.shown)+'\" role=\"button\" tabindex=\"0\" aria-label=\"Edit '+esc(p.shown)+'\"><div class=\"av g\"'+(p.av?'':' style=\"background:'+COLS[i%4]+'\"')+'>'+face(p)+'</div><b>'+esc(p.shown)+'</b>'+badge(p.slot)+'</div>'});\n if(M.players.length<M.max)out+='<button class=\"pl padd\" id=\"padd\" type=\"button\"><div class=\"av g\">+</div><b>Add a player</b><span class=\"sm\" style=\"margin:0\">'+M.players.length+' of '+M.max+'</span></button>';\n $('pls').innerHTML=out;$('ldb').hidden=!LIVE;$('plt').hidden=!LIVE;$('nokey').hidden=!(ROOM&&!KEY);$('routw').hidden=!LIVE}\nfunction badge(s){if(!LIVE)return '';return TICK[s]?'<button type=\"button\" class=\"bd\" data-st=\"waiting\" data-p data-k=\"'+esc(s)+'\" aria-label=\"Will load \u2013 tap to skip\">Waiting</button>':'<button type=\"button\" class=\"bd sk\" data-st=\"waiting\" data-p data-k=\"'+esc(s)+'\" aria-label=\"Skipped \u2013 tap to load\">Skip</button>'}\n$('pls').addEventListener('click',function(e){var b=e.target.closest('[data-k]');if(b){e.stopPropagation();if(LD)return;var k=b.dataset.k;TICK[k]=TICK[k]?0:1;rows();return}\n if(e.target.closest('#padd')){openSheet('new');return}var r=e.target.closest('.pe');if(r)openSheet(r.dataset.s)});\n$('pls').addEventListener('keydown',function(e){if((e.key==='Enter'||e.key===' ')&&e.target.classList.contains('pe')){e.preventDefault();openSheet(e.target.dataset.s)}});\n/* another crew in this room this session: their profiles stay, the room profile row hides when it's theirs */\nfunction roomst(){if(!canLoad()||!M)return;api({act:'loadst',room:ROOM,k:KEY}).then(function(r){if(!r.ok)return;RS=r;mcPhone(r);var o=(r.others||[]).join(' and '),n=$('rshare');n.hidden=!o;n.textContent=o?o+(r.others.length>1?' are':' is')+' also playing in this room. Your players go on the free Player profiles \u2013 theirs stay as they are.':'';if(r.mainok===false)TICK.main=0;if(!LD)rows()})}\n\n/* room passport: rooms this crew has loaded saves in (Kaeden counts while it's being renovated) */\nvar RN=['vale','atlas','kai','bella','scarlett','kaeden','max'];\nfunction cap(k){return k==='max'?'Maximillion':k.charAt(0).toUpperCase()+k.slice(1)}\nfunction paintPassport(){var r=$('ppr'),V=((M&&M.rooms)||[]).map(function(k){return k==='maximillion'?'max':k}).concat(['kaeden']).filter(function(k,i,a){return RN.indexOf(k)>-1&&a.indexOf(k)===i}),here=RK==='maximillion'?'max':RK;r.innerHTML='';\n RN.forEach(function(k){var b=document.createElement('button');b.type='button';b.className='ppi'+(V.indexOf(k)>-1?' on':'')+(k===here?' here':'');b.style.setProperty('--c',R[k]);b.innerHTML='<i></i><span>'+(k==='max'?'Max':cap(k))+'</span>';b.setAttribute('aria-label',cap(k)+(V.indexOf(k)>-1?', played':', not played yet'));\n  b.onclick=function(){$('pps').textContent=k==='kaeden'?'Kaeden is closed for a makeover, so it\\'s stamped for you.':V.indexOf(k)>-1?'You\\'ve played in '+cap(k)+'.':'Not played in '+cap(k)+' yet. Try it next time?'};r.appendChild(b)});\n $('ppn').textContent=V.length+' of 7 rooms';var all=V.length===7,s=$('stamp'),cd=$('incard');\n if(all){var sd=s.querySelector('.sdots');if(!sd.children.length)RN.forEach(function(k){var d=document.createElement('i');d.style.setProperty('--c',R[k]);sd.appendChild(d)});s.classList.add('on');cd.classList.add('ed');$('pps').textContent='All 7 rooms played. Black edition unlocked!'}\n else{s.classList.remove('on');cd.classList.remove('ed');$('pps').textContent='Play in all 7 rooms to stamp your card.'}}\n\n/* the sheet: edit a player (name + picture), add a player, rename the crew, your picture when joining; remove asks for the PIN */\nfunction openSheet(mode){SH=mode;var crew=mode==='crew',join=mode==='join',p=null;msg('e5');$('prm').hidden=true;\n if(!crew&&!join){p=mode==='new'?{shown:'',av:''}:M.players.filter(function(x){return x.slot===mode})[0];if(!p)return}\n $('psht').textContent=crew?'Rename your crew':join?'Your picture':mode==='new'?'Add a player':'Edit player';\n $('pnw').hidden=join;$('ppw').hidden=crew||!AV.all.length;$('pprw').hidden=crew;$('pnl').textContent=crew?'Crew name':'Name on the TV';\n $('pdelw').hidden=crew||join||mode==='new'||M.players.length<2;$('psave').textContent=mode==='new'?'Add player':join?'Use this picture':'Save';\n $('pnm').value=crew?M.crew:join?'':p.shown;$('pnm').maxLength=16;SHAV=join?JAV:crew?'':(p.av||(mode==='new'?(AV.lapy[Math.floor(Math.random()*AV.lapy.length)]||''):''));\n if(!crew&&AV.all.length)shuffle(true);paintPrev();$('psh').classList.add('on');$('shb').classList.add('on');setTimeout(function(){if(!join)$('pnm').focus({preventScroll:true})},350)}\nfunction closeSheet(){$('psh').classList.remove('on');$('shb').classList.remove('on');SH=null}\n$('shb').onclick=closeSheet;\nfunction paintPrev(){var a=$('pav');if(SHAV)a.innerHTML='<img src=\"'+avu(SHAV)+'\" alt=\"\">';else a.textContent=(($('pnm').value||'?').trim().charAt(0)||'?').toUpperCase();\n [].forEach.call($('pgrid').children,function(b){b.classList.toggle('on',b.dataset.a===SHAV)})}\n$('pnm').addEventListener('input',paintPrev);\nfunction shuf(a){for(var i=a.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1)),t=a[i];a[i]=a[j];a[j]=t}return a}\nfunction fillGrid(L){$('pgrid').innerHTML=L.map(function(a,i){return '<button type=\"button\" data-a=\"'+esc(a)+'\" aria-label=\"Picture '+(i+1)+'\"><img loading=\"lazy\" src=\"'+avu(a)+'\" alt=\"\"></button>'}).join('');paintPrev()}\nvar PG=-1,PP=18;function shuffle(keep){PG=-1;$('pnav').hidden=true;$('pgrid').classList.remove('many');var L=shuf(AV.lapy.slice()).slice(0,7).concat(shuf(AV.all.filter(function(x){return AV.lapy.indexOf(x)<0})).slice(0,5));if(SHAV&&L.indexOf(SHAV)<0)L=[SHAV].concat(L.slice(0,11));fillGrid(shuf(L))}\nfunction browse(d){var n=Math.max(1,Math.ceil(AV.all.length/PP));if(PG<0){var ix=AV.all.indexOf(SHAV);PG=ix<0?0:Math.floor(ix/PP)}else PG=(PG+d+n)%n;$('pnav').hidden=false;$('pgrid').classList.add('many');$('ppg').textContent='Page '+(PG+1)+' of '+n;fillGrid(AV.all.slice(PG*PP,PG*PP+PP))}\n$('pshuf').onclick=function(){shuffle();$('pgrid').animate([{transform:'rotate(-2deg) scale(.97)'},{transform:'rotate(2deg)'},{transform:'none'}],{duration:350})};\n$('pbrw').onclick=function(){PG=-1;browse(0)};$('pprv').onclick=function(){browse(-1)};$('pnxt').onclick=function(){browse(1)};\n$('pgrid').onclick=function(e){var b=e.target.closest('[data-a]');if(b){SHAV=b.dataset.a;paintPrev()}};\n$('psave').onclick=function(){var b=this,t=b.textContent,o,v=$('pnm').value.trim();msg('e5');\n if(SH==='join'){JAV=SHAV;paintJav();closeSheet();return}\n if(v.length<2){bad('pnm',SH==='crew'?'The crew name needs 2 to 16 characters.':'Give this player a name (2 to 16 letters or numbers).','e5');return}\n if(SH==='crew')o={act:'crew',crew:v};else if(SH==='new')o={act:'addp',shown:v};else{o={act:'player',slot:SH,shown:v};if(SHAV)o.av=SHAV}\n var mode=SH,av=SHAV;busy(b,1,'Saving\u2026');api(o).then(function(r){if(r.error){busy(b,0,t);bad('pnm',r.error,'e5');if(r.out)out();return}\n  if(mode==='new'&&av){var np=r.me.players[r.me.players.length-1];return api({act:'player',slot:np.slot,shown:np.shown,av:av}).then(function(r2){busy(b,0,t);closeSheet();show(r2.error?r:r2,1);if(navigator.vibrate)navigator.vibrate(10)})}\n  busy(b,0,t);closeSheet();show(r,1);if(navigator.vibrate)navigator.vibrate(10)})};\n$('pdel').onclick=function(e){e.preventDefault();var p=M.players.filter(function(x){return x.slot===SH})[0];if(!p)return;$('prmt').textContent='Remove '+p.shown+' from your crew? You\u2019ll get a code to give them \u2013 with it, they take their saves to their own Round2 account.';$('prmgo').textContent='Remove '+p.shown;$('prm').hidden=false;$('rpin').value='';$('rpin').focus()};\n$('prmgo').onclick=function(){var pin=$('rpin').value,b=this;if(!pin){bad('rpin','Type your PIN to remove this player.','e5');return}busy(b,1);api({act:'delp',slot:SH,pin:pin}).then(function(r){busy(b,0);if(r.error){$('rpin').value='';bad('rpin',r.error,'e5');if(r.out)out();return}closeSheet();show(r,1);$('s-in').querySelector('.more').open=true;$('goneb').scrollIntoView({block:'center',behavior:'smooth'})})};\n$('ren').onclick=function(e){e.preventDefault();openSheet('crew')};\n$('cb').onclick=function(){var b=this;msg('e7');busy(b,1,'Adding\u2026');api({act:'claim',code:$('cx').value}).then(function(r){busy(b,0,'Add with their saves');if(r.error){bad('cx',r.error,'e7');if(r.out)out();return}$('cx').value='';show(r,1);msg('e7',r.claimed+' joined your crew with their saves.',1)})};\n$('pb').onclick=function(){msg('e6');if($('pin2').value!==$('pin3').value){bad('pin3','The new PINs don\\u2019t match.','e6');return}api({act:'pin',old:$('pio').value,pin:$('pin2').value}).then(function(r){if(r.error){msg('e6',r.error);if(r.out)out();return}keep(r.tok);$('pio').value=$('pin2').value=$('pin3').value='';msg('e6','PIN changed. Other phones are logged out.',1)})};\n$('rout').onclick=function(e){e.preventDefault();api({act:'roomout',room:ROOM,k:KEY}).then(function(r){if(r.error){msg('e8',r.error);return}msg('e8','Logged out of '+(RNM||ROOM).toUpperCase()+'. The TV shows the code again for the next members.',1)})};\nfunction out(){T=null;M=null;memo(null);try{localStorage.removeItem('r2.mem')}catch(e){}closeSheet();welcome();go('s-wel',true)}\n$('lo').onclick=function(e){e.preventDefault();out()};\n\n/* load: the ticked profiles \u2192 the TV; each row's badge follows the PS4 (Waiting \u2192 Loading \u2192 Ready), then the TV finale */\nvar LD=false,PT=null,PN=0,PSEEN=0;\nfunction ldReset(t){LD=false;busy($('ldb'),0,t||'Load saves on the TV')}\n$('ldb').onclick=function(){msg('e4');var sl=Object.keys(TICK).filter(function(k){return TICK[k]&&(k==='main'?!!document.querySelector('#pls [data-s=main]'):M.players.some(function(p){return p.slot===k}))});\n if(!sl.length){msg('e4','Pick at least one profile first.');shake(this);return}var b=this;LD=true;busy(b,1,'Sending\u2026');\n api({act:'play',room:ROOM,slots:sl,k:KEY}).then(function(r){if(r.error){ldReset('Try again');msg('e4',r.error);shake(b);if(r.out)out();return}\n  if(M){M.rooms=(M.rooms||[]).concat([RK]);paintPassport()}b.textContent='Loading\u2026';PN=0;PSEEN=0;prog()})};\nfunction rowFor(bd){var w=String(bd.who||''),g=String(bd.tgt||'');if(/profile$/i.test(bd.cur||'')||(M&&w&&w===M.crew&&!M.players.some(function(p){return p.shown===w})))return document.querySelector('#pls [data-s=main]');\n var p=M.players.filter(function(x){return x.shown===w||x.shown===g})[0];return p?document.querySelector('#pls [data-s=\"'+p.slot+'\"]'):null}\nfunction prog(){clearTimeout(PT);if(++PN>90){ldReset('Try again');msg('e4','The TV didn\u2019t answer. Check it\u2019s showing the Round2 screen, then try again.');return}\n api({act:'loadst',room:ROOM,k:KEY}).then(function(r){if(r.error){if(r.rescan){ldReset();msg('e4',r.error);return}PT=setTimeout(prog,4000);return}\n  var B=(r.board||'').split('|').filter(Boolean).map(function(x){var f=x.split('~');return{st:f[0],cur:f[1],tgt:f[2]||f[1],who:f[3]||''}}),pl=B.filter(function(b){return 'wldf'.indexOf(b.st)>=0}),nd=pl.filter(function(b){return b.st==='d'||b.st==='f'}).length,fail=pl.filter(function(b){return b.st==='f'}).length;\n  B.forEach(function(bd){var row=rowFor(bd),e=row&&row.querySelector('[data-p]');if(!e)return;var m={w:['waiting','Waiting'],l:['loading','Loading'],c:['loading','Clearing'],d:['ready','Ready'],f:['expired','Ask staff']}[bd.st];if(m&&e.getAttribute('data-st')+e.textContent!==m[0]+m[1])st(e,m[0],m[1])});\n  if(r.status==='loading')PSEEN=1;var fin=r.status==='done'&&(PSEEN||(pl.length&&nd===pl.length));\n  if(fin){document.querySelectorAll('#pls [data-p]').forEach(function(e){if(!e.closest('.off')&&e.getAttribute('data-st')!=='expired')st(e,'ready','Ready')});$('dfail').hidden=!fail;setTimeout(finale,450);return}\n  if(/^Sorry/.test(r.title||'')){ldReset('Try again');msg('e4',r.title+' '+(r.line||''));return}\n  PT=setTimeout(prog,3000)})}\n\n function finale(){var tva=document.getElementById('tva');tva.innerHTML='';\n  document.querySelectorAll('#pls .pl:not(.padd):not(.off) .av').forEach(function(av,k){var r=av.getBoundingClientRect(),c=av.cloneNode(true);c.classList.add('fly');c.style.left=r.left+'px';c.style.top=r.top+'px';c.style.width=r.width+'px';c.style.height=r.height+'px';c.style.margin=0;document.body.appendChild(c);\n   c.animate([{transform:'none',opacity:1},{transform:'translate('+((k-1)*40)+'px,'+(-r.top-60)+'px) scale(.6)',opacity:.2}],{duration:620,delay:k*90,easing:'cubic-bezier(.5,0,.2,1)',fill:'forwards'}).onfinish=function(){c.remove()};\n   var t=av.querySelector('img')?'<img src=\"'+av.querySelector('img').src+'\" alt=\"\">':'<span>'+av.textContent+'</span>';setTimeout(function(){tva.insertAdjacentHTML('beforeend',t);var last=tva.lastElementChild;last.style.animationDelay=(.7+k*.17)+'s, '+(1.6+k*.17)+'s';if(navigator.vibrate)setTimeout(function(){navigator.vibrate(6)},(700+k*170+250)+300)},0)});\n  setTimeout(function(){var tw=document.getElementById('tvw'),sd=document.getElementById('s-done');tw.classList.remove('pwr');sd.classList.remove('anim');void tw.offsetWidth;tw.classList.add('pwr');sd.classList.add('anim');go('s-done');ldReset();\n   if(navigator.vibrate)setTimeout(function(){navigator.vibrate([10,120,10,120,20])},250);\n   var b=document.getElementById('tvb');b.innerHTML='';if(!matchMedia('(prefers-reduced-motion: reduce)').matches)for(var j=0;j<36;j++){var p=document.createElement('i'),a=Math.random()*Math.PI*2,d=70+Math.random()*90,z=4+Math.random()*5;p.style.cssText='position:absolute;left:110px;top:68px;width:'+z+'px;height:'+z+'px;border-radius:50%;background:'+(j%3?'var(--ac)':R[RN[j%7]])+';box-shadow:0 0 8px currentColor';b.appendChild(p);\n    p.animate([{transform:'translate(0,0) scale(0)',opacity:0},{transform:'translate(0,0) scale(1)',opacity:1,offset:.05},{transform:'translate('+Math.cos(a)*d+'px,'+Math.sin(a)*d+'px) scale(0)',opacity:0}],{duration:900+Math.random()*600,delay:1650,easing:'cubic-bezier(.2,.7,.3,1)',fill:'both'})}},700)}\n/* 3 pull down to refresh on the logged-in screen: a mini save orb fills up */\n(function(){var sc=document.getElementById('s-in'),po=document.getElementById('po'),fl=po.querySelector('i'),y0=null,d=0,busy=false;\n function mv(y,e){if(y0===null||busy)return;d=y-y0;if(d<=0||sc.scrollTop>0){po.style.opacity=0;return}if(e&&e.cancelable)e.preventDefault();var p=Math.min(1,d/90);po.style.marginTop=(-40+p*70)+'px';po.style.opacity=p;fl.style.height=(p*100)+'%';if(p===1&&!po._b){po._b=1;if(navigator.vibrate)navigator.vibrate(6)}}\n function up(){if(y0===null)return;y0=null;var ok=d>=90;po._b=0;d=0;\n  if(!ok){po.animate([{marginTop:po.style.marginTop,opacity:po.style.opacity},{marginTop:'-40px',opacity:0}],{duration:250});po.style.marginTop='-40px';po.style.opacity=0;fl.style.height=0;return}\n  busy=true;po.classList.add('spin');api({act:'me'}).then(function(r){if(r.ok)show(r,1);else if(r.out)out();po.classList.remove('spin');po.animate([{marginTop:'30px',opacity:1},{marginTop:'-40px',opacity:0}],{duration:300});po.style.marginTop='-40px';po.style.opacity=0;fl.style.height=0;busy=false;toast(r.ok?'Up to date':(r.error||'Try again'))})}\n sc.addEventListener('touchstart',function(e){if(sc.scrollTop<=0&&!e.target.closest('.cd'))y0=e.touches[0].clientY},{passive:true});\n sc.addEventListener('touchmove',function(e){mv(e.touches[0].clientY,e)},{passive:false});sc.addEventListener('touchend',up);\n sc.addEventListener('mousedown',function(e){if(sc.scrollTop>0||e.target.closest('.cd,button,a,input'))return;e.preventDefault();y0=e.clientY;function m(ev){mv(ev.clientY)}function u(){document.removeEventListener('mousemove',m);document.removeEventListener('mouseup',u);up()}document.addEventListener('mousemove',m);document.addEventListener('mouseup',u)})})();\n/* badges pop when they change; the loading row pulses */\nnew MutationObserver(function(ms){ms.forEach(function(m){var b=m.target;if(b.classList&&b.classList.contains('bd')&&m.attributeName==='data-st'){b.classList.remove('bump');void b.offsetWidth;b.classList.add('bump');var row=b.closest('.pl');if(row&&b.dataset.st==='loading'){row.classList.remove('go');void row.offsetWidth;row.classList.add('go')}}})}).observe(document.body,{subtree:true,attributes:true,attributeFilter:['data-st']});\nwindow.orbAwake=function(){return cur==='s-wel'&&!document.hidden};\ndocument.addEventListener('click',function(e){var a=e.target.closest('a[href=\"#\"]');if(a)e.preventDefault()},true);\nwelcome();paintJav();\nfetch('/m/av/list').then(function(r){return r.json()}).then(function(r){AV=r;if(!JAV){JAV=AV.lapy[Math.floor(Math.random()*AV.lapy.length)]||AV.all[0]||'';paintJav()}}).catch(function(){});\nif(T)api({act:'me'}).then(function(r){if(r.ok){M=r.me;if(r.pics)PICS=r.pics;memo(M.crew);setCrew(M.crew);welcome()}else if(r.out||r.error==='Please log in again.')out()});\n</script></body></html>";
/* 27 Nov 11:50pm: the member page's memory-card script lives in worker/web/member-card.js (function-owned, NOT design/) and is
   fetched from GitHub; the engine only uses it when its SHA-256 matches MEM3_MC_SHA (so only a deploy can change what runs). If it
   can't be fetched, the page gets the do-nothing fallback (the old crew card stays). To update: push the file, deploy the new hash. */
const MEM3_MC_SHA = '86c6b35d89247c0e98147d8f93b5f8d0f9cda97c1857e9603c89125296664847', MEM3_MC_FALLBACK = '\nfunction v5card(){}function mcPhone(){}\n';
let MEM3_MC_C = null;
async function memCardJs() {
  const now = Date.now(); if (MEM3_MC_C && (MEM3_MC_C.v || now - MEM3_MC_C.t < 60e3)) return MEM3_MC_C.v;
  let v = null; try { const r = await fetch(DESIGN_RAW + 'main/worker/web/member-card.js?t=' + Math.floor(now / 60e3), { headers: { 'User-Agent': 'round2-book' } });
    if (r.ok) { const t = await r.text(), h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((x) => x.toString(16).padStart(2, '0')).join(''); if (h === MEM3_MC_SHA) v = t; } } catch (e) { v = null; }
  MEM3_MC_C = { t: now, v }; return v;
}
/* 27 Nov 2:20am (owner: "allow my gf to change design and make it live"): the page's SCREENS and WORDS come from design/member-v3.html
   too (the markup between <body> and the script) – checked first: no scripts / event handlers / frames / forms / style blocks,
   ≤ 90 KB, and every id the page's script needs (MEM3_IDS) must still be there. Anything wrong = the built-in screens. */
const MEM3_IDS = ["cb", "clmb", "cnm", "cnt", "cx", "dfail", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "fill", "fx", "goneb", "gonel", "incard", "jav", "jgo", "jk", "jk2", "jn", "jp", "jx", "jxl", "jxw", "ldb", "lgo", "lk", "lo", "lp", "mkcard", "mkgo", "mkhint", "mkname", "mst", "nokey", "oin", "orb", "ow", "pav", "pb", "pbrw", "pdel", "pdelw", "pgrid", "ph", "pin2", "pin3", "pio", "plh", "pls", "plt", "pnav", "pnl", "pnm", "pnw", "pnxt", "po", "ppg", "ppn", "ppr", "pprv", "pprw", "pps", "ppw", "prm", "prmgo", "prmt", "psave", "psh", "psht", "pshuf", "ren", "ring", "rout", "routw", "rpin", "rshare", "s-ben", "s-done", "s-in", "s-join", "s-log", "s-next", "s-wel", "scan", "shb", "stamp", "tierlab", "tva", "tvb", "tvw", "wa", "wb", "wforget", "wjoin", "wl", "wload", "wnot", "wt", "wv"];
function mem3Body(h) {
  if (!h || h.length > 90000) return null; h = h.replace(/^\uFEFF?\s*<!--[\s\S]*?-->\s*/, '');
  if (/<script|<\/?(iframe|object|embed|link|meta|style|base|form|body|html|head)\b|\son[a-z]+\s*=|javascript:|srcdoc/i.test(h)) return null;
  if (!/class="ph"/.test(h) || MEM3_IDS.some((id) => !h.includes('id="' + id + '"'))) return null;
  return h;
}
async function memDesign3(u) {
  const br = u.searchParams.get('design') || 'main'; const [c0, b0, rooms, mc] = await Promise.all([designGet('member-v3.css', br), designGet('member-v3.html', br), designRooms(br), memCardJs()]); let css = c0;
  if (css && (/<\/|<script|@import|javascript:/i.test(css) || css.length > 120000)) css = null;   /* 28 Nov (Karen): 60k → 120k */
  return { css, body: mem3Body(b0), rooms, mc };
}
function memPage3(u, D) {
  const room = String(u.searchParams.get('room') || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12), rk = room === 'max' ? 'maximillion' : room;
  const RM = Object.assign({}, MEM_ROOMS, (D && D.rooms) || {}), R = RM[rk] || null, RN = R ? R[0] : '', col = {};
  for (const [k, v] of Object.entries(RM)) col[k === 'maximillion' ? 'max' : k] = v[1];
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const V = { AC: R ? R[1] : '#f5c400', INK: R ? R[2] : '#06050a', CSS: D && D.css ? D.css : MEM3_CSS, LOGO: MEM_LOGO, RN: esc(RN), RNU: esc(RN.toUpperCase() || 'ROUND2'),
    RNJSON: JSON.stringify(RN).replace(/</g, '\\u003c'), ROOMKEY: R ? rk : '', RJSON: JSON.stringify(col), RAV: R && R[3] ? MEM_WIX + R[3] + '/v1/fill/w_160,h_160,al_t,q_80/face.webp' : '' };
  const k1 = MEM3_HTML.indexOf('<body>\n') + 7, k2 = MEM3_HTML.indexOf('\n<script>'), page = D && D.body ? MEM3_HTML.slice(0, k1) + D.body + MEM3_HTML.slice(k2) : MEM3_HTML;
  const k3 = page.lastIndexOf('</script>'), page2 = k3 > 0 ? page.slice(0, k3) + ((D && D.mc) || MEM3_MC_FALLBACK) + page.slice(k3) : page;   /* 27 Nov: the memory card (worker/web/member-card.js) */
  return page2.replace(/%%([A-Z]+)%%/g, (m, k) => (V[k] != null ? V[k] : m));
}
/* 24 Nov 2026 (owner: "build functions and fix concerns" – design's membership pack, pricing on hold): member page v2 – crew
   name as the identity (header + crew card), 2-step join (phone → name your crew + first player + PIN → crew card reveal), short
   player rows with a slide-up Edit panel, the room profile as the first row, "Loading <crew>'s saves · <profile>…", WhatsApp
   link for a forgotten PIN. Tiers, prices, VALID TO and Extend wait for the owners (pricing on hold). Preview: /m?v=2 (with
   ?room=…&k=… from the tile). Its look: design/member-v2.css (built-in MEM2_CSS when missing or refused). Same API as v1. */
async function memDesign2(u) {
  const br = u.searchParams.get('design') || 'main'; let css = await designGet('member-v2.css', br);
  if (css && (/<\/|<script|@import|javascript:/i.test(css) || css.length > 60000)) css = null;
  return { css, rooms: await designRooms(br) };
}
function memPage2(u, D) {
  const room = String(u.searchParams.get('room') || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 12);
  const RM = Object.assign({}, MEM_ROOMS, (D && D.rooms) || {}), R = RM[room === 'max' ? 'maximillion' : room] || null, ac = R ? R[1] : '#f5c400', ink = R ? R[2] : '#06050a';
  const RN = R ? R[0] : '', CHK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';
  const card = (id, cls) => `<div class="cd${cls}" id="${id}"><div class="dots wipe"></div><div class="shine"></div><div class="edge"></div><div class="rw"><span class="tn" data-ct>ROUND2 CREW</span><img class="clogo" src="${MEM_LOGO}" alt=""></div><div class="chip"></div><div class="rw"><div><div class="cn" data-cn>YOUR CREW</div><div class="cs" data-cs>CREW SINCE --/--</div></div><span class="cs" data-cv></span></div></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Round2 members</title>
<link href="https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;600&family=Press+Start+2P&display=swap" rel="stylesheet">
<meta name="theme-color" content="#09080d"><style>:root{--ac:${ac};--ink:${ink}}${D && D.css ? D.css : MEM2_CSS}</style></head><body><div class="glow"></div><div class="tex"></div><main>
<section id="out" class="in"><img class="logo a" src="${MEM_LOGO}" alt="Round2">
<div class="kick px a" style="animation-delay:.05s">ROUND2 MEMBERS${R ? ` · <b>${R[0].toUpperCase()}</b>` : ''}</div>
<h1 class="a" id="hh" style="animation-delay:.1s">Pick up where you left off.</h1>
<div class="tabs a" id="tabs" style="animation-delay:.15s"><span class="pill"></span><button type="button" class="on" id="tJ" aria-pressed="true">Join</button><button type="button" id="tL" aria-pressed="false">Log in</button></div>
<div id="fJ"><div id="j1">
<div class="a" style="display:flex;justify-content:space-between;align-items:baseline;animation-delay:.2s"><span style="font-size:15px;font-weight:600">Your crew card</span><span style="font-size:12px;color:#bdb5d3">Step 1 of 2</span></div>
<div class="ccard a" style="animation-delay:.25s">${card('jcard', '')}</div>
<div class="sub a" style="animation-delay:.3s">Save your games here and carry on from any Round2 room. Your crew card shows on the TV every time you play.</div>
<label class="lb a" for="jp" style="animation-delay:.35s">Phone number</label><input class="fld a" id="jp" inputmode="tel" autocomplete="tel" placeholder="9123 4567" style="animation-delay:.35s">
<details id="jxw" class="note"><summary>Removed from a crew? Got a claim code?</summary><label class="lb" for="jx">Claim code – your saves come with you</label><input class="fld" id="jx" maxlength="9" autocapitalize="characters" autocomplete="off" placeholder="ABCD-2345"></details>
<p class="err" role="status" id="e1"></p>
<button type="button" class="btn a" id="jnext" style="animation-delay:.4s">Continue</button></div>
<div id="j2" hidden><div class="stepl">Step 2 of 2</div><div class="steps"><i class="on"></i><i class="on"></i></div>
<h2 style="font-size:28px;font-weight:400;line-height:1.1;margin:14px 0 0" id="j2h" tabindex="-1">Name your crew</h2>
<div class="sub">Your crew name goes on your card and shows on the TV every time you play.</div>
<label class="lb" for="jc">Crew name</label><input class="fld" id="jc" maxlength="16" placeholder="Your couple, group or squad name">
<div style="font-size:15px;font-weight:600;margin-top:22px">You, the first player</div>
<label class="lb" for="jn">Your name on the PS4 (2 to 16 letters or numbers)</label><input class="fld" id="jn" maxlength="16" autocomplete="nickname">
<div id="jpw" hidden><label class="lb" id="jpl" style="margin-top:16px">Your picture on the PS4</label><div class="grid" id="jpics" role="radiogroup" aria-labelledby="jpl"></div><div class="picbar" id="jpbar"></div></div>
<label class="lb" for="jk">Pick a PIN (4 to 8 numbers)</label><input class="fld" id="jk" type="password" inputmode="numeric" maxlength="8" autocomplete="new-password">
<label class="lb" for="jk2">PIN again</label><input class="fld" id="jk2" type="password" inputmode="numeric" maxlength="8" autocomplete="new-password">
<p class="err" role="status" id="e2"></p>
<button type="button" class="btn" id="jb">Done</button><div style="text-align:center;margin-top:14px"><button type="button" class="link dim" id="jback">Back</button></div></div></div>
<div id="fL" hidden><label class="lb" for="lp">Phone number</label><input class="fld" id="lp" inputmode="tel" autocomplete="tel" placeholder="9123 4567">
<label class="lb" for="lk">PIN</label><input class="fld" id="lk" type="password" inputmode="numeric" maxlength="8" autocomplete="current-password">
<p class="err" role="status" id="e3"></p><button type="button" class="btn" id="lb">Log in</button>
<div style="text-align:center;font-size:14px;color:#bdb5d3;margin-top:16px">Forgot your PIN? <a class="link" id="wa" target="_blank" rel="noopener" href="https://wa.me/6591625767?text=Hi%20Round2%2C%20I%20forgot%20my%20member%20PIN.%20My%20phone%20number%20is%20">WhatsApp us</a></div></div>
</section>
<section id="in" hidden><img class="logo a" src="${MEM_LOGO}" alt="Round2">
<div class="a" id="tierlab" style="font-size:12px;color:#bdb5d3;letter-spacing:.3em;margin-top:20px;animation-delay:.6s">ROUND2 CREW</div>
<h1 class="a px" id="hi" style="animation-delay:.7s;font-size:20px;margin-top:12px;word-break:break-word"></h1>
<div class="sub a" id="pc" style="animation-delay:.75s"></div>
<div class="ccard">${card('mc', ' rise')}</div>
<div class="a" style="text-align:right;animation-delay:.8s"><button type="button" class="link" id="ren">Rename crew</button></div>
<div class="box a" style="animation-delay:.9s"><div class="boxh" id="boxh"></div><p class="share" id="rshare" hidden></p>
<div class="pls" id="pls"></div>
<div style="margin-top:12px" id="addw"><button type="button" class="link" id="add">+ Add a player</button></div>
<div id="ldw"><button type="button" class="btn" id="ld">Load saves on the TV</button><div class="lbar" id="lbar" hidden><i id="lbi"></i></div><p class="lt" id="lt" aria-live="polite"></p></div>
<p class="note" id="nokey" hidden>To load your saves, open the Round2 tile on this room’s PS4 and scan its code.</p>
<p class="err" role="status" id="e5"></p>
<div id="routw" style="text-align:center;margin-top:8px" hidden><button type="button" class="link dim" id="rout"></button></div></div>
<div class="box" id="gonec" hidden tabindex="-1"><div class="boxh">Removed players</div><p class="note">Give each one their code. When they join Round2 with their own phone and type it, their saves move to their own account. Codes work once, for 30 days.</p><div id="gonel"></div></div>
<div class="more"><details id="clmc"><summary>Got a claim code?</summary><p class="note">Someone was removed from another crew and is joining yours – type their code and they come with their saves.</p><label class="lb" for="cx">Claim code</label><input class="fld" id="cx" maxlength="9" autocapitalize="characters" autocomplete="off" placeholder="ABCD-2345"><button type="button" class="btn ghost" id="cb">Add with their saves</button><p class="err" role="status" id="e7"></p></details>
<details><summary>Change PIN</summary><label class="lb" for="po">Current PIN</label><input class="fld" id="po" type="password" inputmode="numeric" maxlength="8" autocomplete="current-password">
<label class="lb" for="pn">New PIN (4 to 8 numbers)</label><input class="fld" id="pn" type="password" inputmode="numeric" maxlength="8" autocomplete="new-password"><button type="button" class="btn ghost" id="pb">Change PIN</button><p class="err" role="status" id="e4"></p></details>
<p class="note" id="ph"></p></div>
<div style="text-align:center;margin-top:18px"><button type="button" class="link dim" id="lo">Log out</button></div></section>
<div class="scrim" id="scrim"></div>
<div class="sheet" id="sheet" role="dialog" aria-modal="true" aria-labelledby="sht"><div class="grab"></div>
<div class="shh"><b id="sht"></b><button type="button" class="link dim" id="shx">Close</button></div>
<div id="shp"><label class="lb" for="en">Name on the PS4 (2 to 16 letters or numbers)</label><input class="fld" id="en" maxlength="16">
<div id="epw"><label class="lb" id="epl" style="margin-top:14px">Picture</label><div class="grid" id="g2" role="radiogroup" aria-labelledby="epl"></div><div class="picbar" id="g2bar"></div></div></div>
<div id="shc" hidden><label class="lb" for="ecr">Crew name</label><input class="fld" id="ecr" maxlength="16"></div>
<p class="err" role="status" id="ee"></p><button type="button" class="btn" id="sv">Save</button>
<div style="text-align:center;margin-top:14px" id="rmw"><button type="button" class="link dim" id="rm">Remove this player</button></div>
<div class="rmc" id="rmc" hidden><p class="note" id="rmt"></p><label class="lb" for="rpin">Your PIN</label><input class="fld" id="rpin" type="password" inputmode="numeric" maxlength="8" autocomplete="current-password"><button type="button" class="btn ghost" id="rmgo"></button></div></div>
<div class="rev" id="rev" hidden role="dialog" aria-modal="true" aria-labelledby="rtx"><div class="k">WELCOME TO ROUND2</div><div style="width:100%;max-width:330px;perspective:900px">${card('rc', '')}</div>
<div class="t" id="rtx" tabindex="-1">Your crew card is ready.</div><div style="font-size:14px;color:#bdb5d3;max-width:280px">It shows on the TV every time your crew plays at Round2.</div>
<button type="button" class="btn" id="rgo">Let’s play</button></div>
<div class="avb" id="avb" hidden role="dialog" aria-modal="true" aria-labelledby="avbh"><div class="in"><div class="top"><b id="avbh">All pictures</b><button type="button" class="btn ghost" id="avbx">Close</button></div>
<div class="grid" id="avbg" role="radiogroup" aria-labelledby="avbh"></div>
<div class="nav"><button type="button" class="btn ghost" id="avbp">‹ Back</button><span class="note" id="avbn" aria-live="polite" style="margin:0"></span><button type="button" class="btn ghost" id="avbnx">Next ›</button></div></div></div>
<script>
var $=function(i){return document.getElementById(i)},T=null,P=[],M=null,AV={all:[],lapy:[]},JAV='',SET={},BRW=null,ED=null,EAV='',TICK={},RS=null,RN=${JSON.stringify(RN)},CHK='${CHK}';
var ROOM=new URLSearchParams(location.search).get('room')||'',KEY=new URLSearchParams(location.search).get('k')||'';
try{T=localStorage.getItem('r2.mem')}catch(e){}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function avu(n){return '/m/av/'+n+'.png'}
function face(p){return p.av?'<img src="'+avu(p.av)+'" alt="">':'<span class="em">'+esc(P[p.pic]||'')+'</span>'}
function api(o){if(T)o.tok=T;return fetch('/m/api',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json()}).catch(function(){return{error:'No connection – try again.'}})}
function keep(t){T=t;try{localStorage.setItem('r2.mem',t)}catch(e){}}
function busy(b,on,t){b.disabled=on;if(t)b.textContent=t}
function msg(id,t,ok){var e=$(id);e.className='err'+(ok?' ok':'');e.textContent=t||''}
function bad(id){var q=$(id);if(q){q.setAttribute('aria-invalid','true');q.focus()}}
document.addEventListener('input',function(e){if(e.target&&e.target.removeAttribute)e.target.removeAttribute('aria-invalid')});
function mmyy(t){var d=new Date(t||Date.now());return ('0'+(d.getMonth()+1)).slice(-2)+'/'+String(d.getFullYear()).slice(-2)}
function setCard(id,crew,since,staff){var c=$(id);c.querySelector('[data-cn]').textContent=String(crew||'YOUR CREW').toUpperCase();c.querySelector('[data-cs]').textContent='CREW SINCE '+(since?mmyy(since):'--/--');c.querySelector('[data-ct]').textContent=staff?'ROUND2 STAFF':'ROUND2 CREW';c.classList.toggle('staff',!!staff)}
/* pictures: 12 random (7 Lapy + 5 from the pack) per place, Shuffle = 12 new, Browse all = pages of 24 (22 Nov) */
function shuf(a){for(var i=a.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1)),t=a[i];a[i]=a[j];a[j]=t}return a}
function pickSet(key){var old=SET[key]||[],L=shuf(AV.lapy.filter(function(x){return old.indexOf(x)<0})),A=shuf(AV.all.filter(function(x){return AV.lapy.indexOf(x)<0&&old.indexOf(x)<0}));if(L.length<7)L=L.concat(shuf(AV.lapy.slice()));SET[key]=shuf(L.slice(0,7).concat(A.slice(0,5)));return SET[key]}
function grid(cur,key){var list=(SET[key]||pickSet(key)).slice();if(cur&&list.indexOf(cur)<0)list=[cur].concat(list.slice(0,11));var on=list.indexOf(cur)<0?0:list.indexOf(cur);
return list.map(function(a,i){return '<button type="button" data-a="'+a+'" class="'+(a===cur?'on':'')+'" role="radio" aria-checked="'+(a===cur)+'" aria-label="Picture '+(i+1)+'" tabindex="'+(i===on?0:-1)+'"><img loading="lazy" src="'+avu(a)+'" alt=""></button>'}).join('')}
function picbar(key){return AV.all.length?'<button type="button" class="link" data-shuf="'+key+'">Shuffle</button><button type="button" class="link" data-brw="'+key+'">Browse all '+AV.all.length+'</button>':''}
function jp(){$('jpw').hidden=!AV.all.length;$('jpics').innerHTML=grid(JAV,'j');$('jpbar').innerHTML=picbar('j')}
function ep(){$('epw').hidden=!AV.all.length;$('g2').innerHTML=grid(EAV,'e');$('g2bar').innerHTML=picbar('e')}
function brw(key,page){var cur=key==='j'?JAV:EAV,per=24,n=Math.max(1,Math.ceil(AV.all.length/per));if(page==null){var ix=AV.all.indexOf(cur);page=ix<0?0:Math.floor(ix/per)}page=(page+n)%n;BRW={key:key,page:page};
var list=AV.all.slice(page*per,page*per+per);$('avbg').innerHTML=list.map(function(a,i){return '<button type="button" data-a="'+a+'" class="'+(a===cur?'on':'')+'" role="radio" aria-checked="'+(a===cur)+'" aria-label="Picture '+(page*per+i+1)+'" tabindex="'+((a===cur||(list.indexOf(cur)<0&&!i))?0:-1)+'"><img loading="lazy" src="'+avu(a)+'" alt=""></button>'}).join('');
$('avbn').textContent='Page '+(page+1)+' of '+n;$('avb').hidden=false;document.body.style.overflow='hidden';var f=$('avbg').querySelector('[tabindex="0"]');if(f)f.focus()}
function brwClose(){var k=BRW&&BRW.key;$('avb').hidden=true;if(!$('sheet').classList.contains('s'))document.body.style.overflow='';BRW=null;var b=document.querySelector('[data-brw="'+k+'"]');if(b)b.focus()}
$('avbx').onclick=brwClose;$('avbp').onclick=function(){brw(BRW.key,BRW.page-1)};$('avbnx').onclick=function(){brw(BRW.key,BRW.page+1)};
$('avbg').onclick=function(e){var d=e.target.closest('[data-a]');if(!d||!BRW)return;if(BRW.key==='j'){JAV=d.dataset.a;jp()}else{EAV=d.dataset.a;ep()}brwClose()};
$('jpics').onclick=function(e){var d=e.target.closest('[data-a]');if(d){JAV=d.dataset.a;jp();var g=$('jpics').querySelector('[data-a="'+JAV+'"]');if(g)g.focus()}};
$('g2').onclick=function(e){var d=e.target.closest('[data-a]');if(d){EAV=d.dataset.a;ep();var g=$('g2').querySelector('[data-a="'+EAV+'"]');if(g)g.focus()}};
document.addEventListener('click',function(e){var t=e.target.closest&&e.target.closest('[data-shuf],[data-brw]');if(!t)return;var k=t.dataset.shuf||t.dataset.brw;if(t.dataset.brw){brw(k);return}pickSet(k);if(k==='j')jp();else ep()});
document.addEventListener('keydown',function(e){var t=e.target;if(e.key==='Escape'){if(!$('avb').hidden){brwClose();return}if($('sheet').classList.contains('s')){closeSheet();return}}
if(!t||!t.closest)return;var r=t.closest('.grid [role=radio]');if(!r)return;var k={ArrowRight:1,ArrowDown:1,ArrowLeft:-1,ArrowUp:-1}[e.key];if(!k)return;e.preventDefault();var L=[].slice.call(r.parentNode.querySelectorAll('[role=radio]')),n=L[(L.indexOf(r)+k+L.length)%L.length];L.forEach(function(x){x.tabIndex=x===n?0:-1});n.focus()});
fetch('/m/av/list').then(function(r){return r.json()}).then(function(r){AV=r;if(!JAV)JAV=AV.lapy[Math.floor(Math.random()*AV.lapy.length)]||AV.all[0]||'';jp()}).catch(function(){});
/* join: step 1 phone (+ claim code) → step 2 crew, first player, picture, PIN → one "join" call → crew card */
function tab(l){$('tabs').classList.toggle('r',!!l);$('tJ').className=l?'':'on';$('tL').className=l?'on':'';$('tJ').setAttribute('aria-pressed',!l);$('tL').setAttribute('aria-pressed',!!l);$('fJ').hidden=!!l;$('fL').hidden=!l;$('hh').textContent=l?'Welcome back.':'Pick up where you left off.';msg('e1');msg('e3')}
$('tJ').onclick=function(){tab(0)};$('tL').onclick=function(){tab(1)};
function step(n){$('j1').hidden=n!==1;$('j2').hidden=n!==2;if(n===2){setCard('jcard',$('jc').value);$('j2h').focus()}else $('jp').focus()}
$('jnext').onclick=function(){var d=$('jp').value.replace(/[^0-9]/g,'');if(!(d.length===8||(d.length>=10&&d.length<=15))){msg('e1','Type your phone number (8 numbers).');bad('jp');return}msg('e1');step(2)};
$('jback').onclick=function(){step(1)};$('jc').oninput=function(){setCard('jcard',$('jc').value)};
$('jb').onclick=function(){msg('e2');if($('jc').value.trim().length<2){msg('e2','Give your crew a name (2 to 16 characters).');bad('jc');return}if($('jk').value!==$('jk2').value){msg('e2','The two PINs are not the same.');bad('jk2');return}
busy($('jb'),1,'Joining…');api({act:'join',crew:$('jc').value,name:$('jn').value,phone:$('jp').value,pin:$('jk').value,av:JAV,claim:$('jx').value}).then(function(r){busy($('jb'),0,'Done');
if(r.error){if(r.login){$('lp').value=$('jp').value;tab(1);msg('e3',r.error);$('lk').focus();return}if(r.field==='jp'||r.field==='jx'){step(1);if(r.field==='jx')$('jxw').open=true;msg('e1',r.error);bad(r.field);return}msg('e2',r.error);bad(r.field||'jn');return}
keep(r.tok);M=r.me;setCard('rc',M.crew,M.since||Date.now(),M.staff);$('rev').hidden=false;var c=$('rc');c.classList.remove('flip');void c.offsetWidth;c.classList.add('flip');$('rtx').focus();
$('rgo').onclick=function(){$('rev').hidden=true;show(r);if(r.claimed)msg('e5','Welcome! '+r.claimed+'’s saves are now on your account.',1)}})};
$('lb').onclick=function(){msg('e3');busy($('lb'),1,'Logging in…');api({act:'login',phone:$('lp').value,pin:$('lk').value}).then(function(r){busy($('lb'),0,'Log in');
if(r.error){msg('e3',r.error);if(r.join){$('jp').value=$('lp').value;tab(0);step(1)}else{$('lk').value='';$('lk').focus()}return}keep(r.tok);show(r)})};
$('lp').oninput=function(){$('wa').href='https://wa.me/6591625767?text='+encodeURIComponent('Hi Round2, I forgot my member PIN. My phone number is '+$('lp').value.trim())};
/* logged in */
function show(r){if(r.pics)P=r.pics;M=r.me;$('out').hidden=true;var s=$('in');s.hidden=false;s.classList.remove('in');void s.offsetWidth;s.classList.add('in');
$('hi').textContent=String(M.crew||'').toUpperCase();$('tierlab').innerHTML=M.staff?'ROUND2 CREW<span class="badge">STAFF</span>':'ROUND2 CREW';$('pc').textContent=M.players.length+' of '+M.max+' player'+(M.max===1?'':'s');
setCard('mc',M.crew,M.since,M.staff);$('ph').textContent='Phone '+M.phone;$('addw').hidden=M.players.length>=M.max;$('clmc').hidden=M.players.length>=M.max;
var G=M.gone||[];$('gonec').hidden=!G.length;$('gonel').innerHTML=G.map(function(g){return '<div class="gone"><b>'+esc(g.shown)+'</b> – code <span class="code">'+esc(g.code)+'</span> <span class="note">until '+new Date(g.until).toLocaleDateString('en-SG',{day:'numeric',month:'short'})+'</span></div>'}).join('');
rows();roomst()}
function canLoad(){return !!(ROOM&&KEY)}
function rows(){var live=canLoad(),h=$('boxh');h.innerHTML=ROOM&&RN?'Who’s playing in <b>'+esc(RN)+'</b>?':'Your players';
var out='',mainok=!RS||RS.mainok!==false;if(TICK.main==null)TICK.main=1;
if(live&&mainok&&RN)out+='<div class="pl'+(TICK.main?'':' off')+'" data-s="main"><button type="button" class="chk" role="checkbox" aria-checked="'+!!TICK.main+'" aria-label="Load the '+esc(RN)+' profile">'+CHK+'</button><span class="ri" aria-hidden="true">'+esc(RN.charAt(0))+'</span><span class="nm">'+esc(RN)+' profile<small>Everything played on the room profile</small></span></div><div class="plh">PLAYERS · PLAYER 1-4 PROFILES</div>';
out+=M.players.map(function(p){if(TICK[p.slot]==null)TICK[p.slot]=1;return '<div class="pl'+(live&&!TICK[p.slot]?' off':'')+'" data-s="'+p.slot+'">'+(live?'<button type="button" class="chk" role="checkbox" aria-checked="'+!!TICK[p.slot]+'" aria-label="Playing: '+esc(p.shown)+'">'+CHK+'</button>':'')+face(p)+'<span class="nm">'+esc(p.shown)+'</span><button type="button" class="link" data-ed="'+p.slot+'" aria-label="Edit '+esc(p.shown)+'">Edit</button></div>'}).join('');
$('pls').innerHTML=out;$('ldw').hidden=!live;$('nokey').hidden=!(ROOM&&!KEY);$('routw').hidden=!live;$('rout').textContent='Log out of '+(RN||ROOM).toUpperCase()}
$('pls').onclick=function(e){var ed=e.target.closest('[data-ed]');if(ed){openSheet(ed.dataset.ed);return}var c=e.target.closest('.chk');if(!c)return;var s=c.closest('[data-s]').dataset.s;TICK[s]=TICK[s]?0:1;c.setAttribute('aria-checked',!!TICK[s]);c.closest('.pl').classList.toggle('off',!TICK[s])};
/* another crew in this room this session (22 Nov): their profiles stay; the room profile row hides when it's theirs */
function roomst(){if(!canLoad()||!M)return;api({act:'loadst',room:ROOM,k:KEY}).then(function(r){if(!r.ok)return;RS=r;var o=(r.others||[]).join(' and '),n=$('rshare');n.hidden=!o;n.textContent=o?o+(r.others.length>1?' are':' is')+' also playing in this room. Your players go on the free Player profiles – theirs stay as they are.':'';if(r.mainok===false)TICK.main=0;rows()})}
/* edit panel (slide-up): a player's name + picture, add a player, rename the crew, remove with PIN */
var LASTF=null;
function openSheet(slot){LASTF=document.activeElement;ED=slot;var crew=slot==='crew',p=crew?null:slot==='new'?{shown:'',av:''}:M.players.filter(function(x){return x.slot===slot})[0];if(!crew&&!p)return;
$('shp').hidden=crew;$('shc').hidden=!crew;$('rmc').hidden=true;msg('ee');$('sht').textContent=crew?'Rename your crew':slot==='new'?'Add a player':'Edit '+p.shown;
$('sv').textContent=slot==='new'?'Add player':'Save';$('rmw').hidden=crew||slot==='new'||M.players.length<2;
if(crew)$('ecr').value=M.crew;else{$('en').value=p.shown;EAV=p.av||(slot==='new'?(AV.lapy[Math.floor(Math.random()*AV.lapy.length)]||''):'');SET.e=null;ep()}
$('scrim').classList.add('s');$('sheet').classList.add('s');document.body.style.overflow='hidden';setTimeout(function(){(crew?$('ecr'):$('en')).focus()},50)}
function closeSheet(){$('scrim').classList.remove('s');$('sheet').classList.remove('s');document.body.style.overflow='';ED=null;if(LASTF&&LASTF.focus)LASTF.focus()}
$('shx').onclick=closeSheet;$('scrim').onclick=closeSheet;$('add').onclick=function(){openSheet('new')};$('ren').onclick=function(){openSheet('crew')};
$('sv').onclick=function(){var b=$('sv'),o;msg('ee');if(ED==='crew')o={act:'crew',crew:$('ecr').value};else if(ED==='new')o={act:'addp',shown:$('en').value};else{o={act:'player',slot:ED,shown:$('en').value};if(EAV)o.av=EAV}
var t=b.textContent;busy(b,1,'Saving…');api(o).then(function(r){if(r.error){busy(b,0,t);msg('ee',r.error);bad(ED==='crew'?'ecr':'en');if(r.out)out();return}
if(ED==='new'&&EAV){var np=r.me.players[r.me.players.length-1];return api({act:'player',slot:np.slot,shown:np.shown,av:EAV}).then(function(r2){busy(b,0,t);closeSheet();show(r2.error?r:r2)})}busy(b,0,t);closeSheet();show(r)})};
$('rm').onclick=function(){var p=M.players.filter(function(x){return x.slot===ED})[0];$('rmt').textContent='Remove '+p.shown+' from your crew? You’ll get a code to give them – with it, they take their saves to their own Round2 account.';$('rmgo').textContent='Remove '+p.shown;$('rmc').hidden=false;$('rpin').value='';$('rpin').focus()};
$('rmgo').onclick=function(){var pin=$('rpin').value;if(!pin){msg('ee','Type your PIN to remove this player.');bad('rpin');return}busy($('rmgo'),1);api({act:'delp',slot:ED,pin:pin}).then(function(r){busy($('rmgo'),0);if(r.error){msg('ee',r.error);$('rpin').value='';bad('rpin');if(r.out)out();return}
LASTF=null;closeSheet();show(r);$('gonec').hidden=false;$('gonec').focus();$('gonec').scrollIntoView({block:'center'})})};
/* load: the room profile + ticked players → the TV; the phone follows like the tile (profiles ready, the bar, then what to do) */
$('ld').onclick=function(){msg('e5');var sl=Object.keys(TICK).filter(function(k){return TICK[k]&&(k==='main'?!!document.querySelector('[data-s=main]'):M.players.some(function(p){return p.slot===k}))});if(!sl.length){msg('e5','Tick at least one profile first.');return}
var b=$('ld');busy(b,1,'Sending…');api({act:'play',room:ROOM,slots:sl,k:KEY}).then(function(r){if(r.error){busy(b,0,'Load saves on the TV');msg('e5',r.error);if(r.out)out();return}b.textContent='Sent to the TV';prog(1)})};
var PT=null,PN=0,PSEEN=0;function prog(start){if(start){PN=0;PSEEN=0;$('lbar').hidden=false;$('lbi').style.width='3%';$('lt').textContent='Loading '+M.crew+'’s saves…'}clearTimeout(PT);if(++PN>80){busy($('ld'),0,'Load saves on the TV');return}
api({act:'loadst',room:ROOM,k:KEY}).then(function(r){if(r.error){if(r.rescan){$('lt').textContent=r.error;busy($('ld'),0,'Load saves on the TV');return}PT=setTimeout(prog,4000);return}
var B=(r.board||'').split('|').filter(Boolean).map(function(x){var f=x.split('~');return{st:f[0],cur:f[1],tgt:f[2]||f[1],who:f[3]||''}}),pl=B.filter(function(b){return 'wldf'.indexOf(b.st)>=0}),nd=pl.filter(function(b){return b.st==='d'||b.st==='f'}).length,li=pl.filter(function(b){return b.st==='l'})[0],cl=B.filter(function(b){return b.st==='c'}).length;
if(r.status==='loading')PSEEN=1;var nt=pl.length,fr=nt?(nd+(li&&r.total?Math.min(r.done/r.total,.95):0))/nt:0,fin=r.status==='done'&&(PSEEN||(nt&&nd===nt)),fail=pl.filter(function(b){return b.st==='f'}).length;
$('lbi').style.width=Math.max(3,Math.round((fin?1:fr)*100))+'%';
if(fin){$('lt').textContent=M.crew+' is all set. Press PS on your controller and pick your profile.'+(fail?' Some games didn’t load – staff will check.':'');busy($('ld'),0,'Load saves on the TV');return}
if(/^Sorry/.test(r.title||'')){$('lt').textContent=r.title+' '+(r.line||'');busy($('ld'),0,'Load saves on the TV');return}
var nm=li?(li.tgt||li.who):'';$('lt').textContent=li?(nd?nd+' of '+nt+' ready · loading '+nm+'…':'Loading '+M.crew+'’s saves · '+nm+'…'):cl?'Getting the profiles ready first…':nt?nd+' of '+nt+' ready':'Waiting for the PS4…';PT=setTimeout(prog,3500)})}
$('rout').onclick=function(){api({act:'roomout',room:ROOM,k:KEY}).then(function(r){if(r.error){msg('e5',r.error);return}msg('e5','Logged out of '+(RN||ROOM).toUpperCase()+'. The TV shows the code again for the next members.',1)})};
$('cb').onclick=function(){msg('e7');busy($('cb'),1,'Adding…');api({act:'claim',code:$('cx').value}).then(function(r){busy($('cb'),0,'Add with their saves');if(r.error){msg('e7',r.error);bad('cx');if(r.out)out();return}$('cx').value='';show(r);msg('e7',r.claimed+' joined your crew with their saves.',1)})};
$('pb').onclick=function(){msg('e4');api({act:'pin',old:$('po').value,pin:$('pn').value}).then(function(r){if(r.error){msg('e4',r.error);if(r.out)out();return}keep(r.tok);$('po').value=$('pn').value='';msg('e4','PIN changed. Other phones are logged out.',1)})};
function out(){T=null;M=null;try{localStorage.removeItem('r2.mem')}catch(e){}$('in').hidden=true;$('out').hidden=false;closeSheet()}
$('lo').onclick=out;
if(T)api({act:'me'}).then(function(r){if(r.ok)show(r);else out()});
</script></main></body></html>`;
}
/* 24 Nov 2026 (design concern "tile phase 2" + owner: "build functions and fix concerns"): the PS4 tile's words and timings come
   from round2sg-home design/tile.json, so the design team can change the tile without a new tile build. Tile 0.14+ asks
   GET /ps4/tilecfg once when it opens and every 10 min (no key: only screen words). Every text is made plain ASCII (the tile draws
   bytes, not UTF-8 – anything else showed as "?"), cut to its length, and a missing / wrong / empty value keeps the default below
   (the tile's own words before 0.14). Timings are clamped so a bad file can never strand guests: the ready burst 0.5–5 s, the
   "What happens next" screen 3–20 s. {crew} in a text = the crew's name. Prices: the scan screen's card notes and "foot" line are
   empty until the owners decide (pricing on hold, 24 Nov) – empty = not drawn. */
const TILE_CFG = {
  s_kick: ['ROUND2 MEMBERS', 24], s_title: ['Pick up where you left off.', 60], s_sub: ['Save your game here and carry on from any Round2 room.', 110],
  s_foot: ['', 80], s_qr1: ['Members scan to log in', 34], s_qr2: ['New guests scan to join', 34], s_ps: ['Not saving today? Press PS to play.', 50], s_url: ['book.round2.sg/m', 30],
  c1: ['ROUND2', 14], c1n: ['', 22], c2: ['ROUND2', 14], c2n: ['', 22], c3: ['ROUND2 CREW', 14], c3n: ['', 22],
  w_kick: ['ROUND2 CREW', 24], w_title: ['Welcome back, {crew}.', 60], w_sub: ["Your saves are loading onto this PS4. Please don't start a game yet.", 110], w_ready: ['{crew} is all set.', 60],
  w_ready2: ['Press PS on your controller and pick your profile.', 90],
  n_title: ['What happens next', 40], n1: ['1.  This screen closes by itself.', 90], n2: ['2.  Your TV shows "Press PS button".', 90], n3: ['3.  Press the PS button on your controller.', 90],
  n4: ['4.  Pick your profile - it has your name and picture.', 90], n5: ['5.  More players? Each one presses PS on their own controller and picks theirs.', 100],
  /* 27 Nov (design v4 – memory card + save deck): new words, current text as default – design can set them in design/tile.json */
  v_lab: ['MEMBER SAVE', 16], v_wait: ['Waiting for your phone', 34], v_conn: ['Phone connected', 34], v_load: ['Loading your save', 34],
  v_insert: ['INSERT SAVE', 16], v_hi: ['HI, {crew}!', 22], v_read: ['READING', 12], v_found: ['SAVE FOUND {n}/7', 18], v_all: ['ALL 7 ROOMS!', 16], v_saved: ['GAME SAVED', 16], v_press: ['PRESS', 10],
  t_burst: ['1.5', 0, 0.5, 5], t_next: ['6', 0, 3, 20]
};
const tileAscii = (v) => String(v == null ? '' : v).replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...').replace(/·/g, '-').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
async function ps4TileCfg(br) {
  let j = null; try { j = JSON.parse((await designGet('tile.json', br)) || 'null'); } catch (e) { j = null; }
  const flat = {}; if (j && typeof j === 'object') for (const g of Object.values(j)) if (g && typeof g === 'object' && !Array.isArray(g)) Object.assign(flat, g);
  const o = { ok: true, from: j ? 'design' : 'default' };
  for (const [k, d] of Object.entries(TILE_CFG)) {
    if (d.length === 4) { const n = +flat[k]; o[k] = String(Number.isFinite(n) && flat[k] !== '' && flat[k] != null ? Math.min(d[3], Math.max(d[2], n)) : +d[0]); continue; }
    const v = k in flat ? tileAscii(flat[k]).slice(0, d[1]) : null; o[k] = v === null || (v === '' && d[0] && !/^(s_foot|c\dn)$/.test(k)) ? d[0] : v;
  }
  return o;
}
/* 19 Nov 2026 11pm: the Round2 PS4 tile (fPKG RTWO00001, round2-tv-launcher ps4/tile) asks here every 8–20 s what its PS4 is
   doing: GET /ps4/tile?id=<the PS4's id>. No key (the answer is only the room's name and plain status text). One storage call,
   and the same answer is reused for 10 s per PS4 (in memory) so an idle tile can't eat the Durable Object budget.
   Text is plain ASCII on purpose: the tile draws bytes, not UTF-8. */
const TILE_MEMO = new Map();
/* 20 Nov 2:55am (owner: "regenerate qr code for particular session bcs guests who scan and leave can press load after their session
   ends"): the QR carries a code (&k=) that only works until the end of the session it was shown in (guest end + 15 min, from
   kv ps4awake – written every 10 min from tonight's calendar, no extra SimplyBook requests). No session (staff test, walk-in) =
   30 min. The tile shows the new code by itself; Load on the phone checks it. kv tiletok:<ps4 id> = { k, at, until, room }. */
function tileTokUntil(aw, room, now) { const W = ((aw || {})[room] || []).filter((w) => w[0] <= now && now < w[1]).sort((a, b) => a[1] - b[1])[0]; return W ? W[1] : now + 30 * 60e3; }
async function ps4Tile(env, u) {
  const id = ps4Id(u.searchParams.get('id')), now = Date.now(); if (!id) return J({ error: 'no id' }, 400);
  const m = TILE_MEMO.get(id); if (m && now - m.t < 3e3) return J(m.o);   /* 27 Nov: 3 s (was 10) – the v4 card reacts to a phone scan */
  const K = await book(env).kvMany(['ps4map', 'ps4:' + id, 'memplay:' + id, 'ps4look:' + id, 'tiletok:' + id, 'ps4awake', 'ps4busy:' + id], []), room = (K.ps4map || {})[id] || '', cl = (K['ps4:' + id] || {}).clean || {};
  let tk = K['tiletok:' + id];
  if (room && (!tk || !tk.k || now >= tk.until || tk.room !== room)) { tk = { k: memB64(crypto.getRandomValues(new Uint8Array(9))).replace(/[^A-Za-z0-9]/g, '').slice(0, 8), at: now, until: tileTokUntil(K.ps4awake, room, now), room }; await book(env).kvSet('tiletok:' + id, tk); }
  const o = { ok: true, room, url: room ? PUBLIC_BOOK + '/m?room=' + room + '&k=' + tk.k  : PUBLIC_BOOK + '/m', status: 'ready',   /* 24 Nov: Kaeden (test bench, no guests) opens the new member page */
    line: 'Members: log in on your phone and your saves load into this PS4.', line2: 'Not a member yet? Scan to join - your saves follow you to every Round2 room.' };
  if (!room) { o.status = 'off'; o.line = 'This PS4 is not linked to a room yet - please ask staff.'; o.line2 = ''; }
  else if (cl.state === 'running' || cl.state === 'paused') {
    const n = `${cl.done || 0} of ${cl.total || 0} games`;
    if (cl.kind === 'prep') { o.status = 'loading'; o.line = `Loading member saves: ${n}. Please don't start a game yet.`; o.line2 = 'This page updates by itself. It only takes a minute or two.'; }
    else { o.status = 'reset'; o.line = `This room is being reset (${n}). Member saves load right after.`; o.line2 = 'Please don\'t start a game yet - it only takes a minute or two.'; }
  }
  const mp = K['memplay:' + id], lk = K['ps4look:' + id];   /* 20 Nov: a member pressed Load on their phone (helper 1.1.90 /_memplay) */
  /* owner 20 Nov 8:01am ("reopening the round2 member app would not reset to the log in page"): a member who pressed Load is shown
     for the whole session (the QR code's window), not just 20 min – until they log out of the room on their phone */
  if (room && mp && !mp.out && now < Math.max(mp.at + 20 * 60e3, mp.until || 0)) {
    if (mp.fin) Object.assign(o, mp.fin); else {
    const res = lk && lk.at >= mp.at - 5e3 && lk.list ? lk.list : null, nm = mp.name, prep = cl.kind === 'prep' && (cl.state === 'running' || cl.state === 'paused');
    /* 21 Nov 10:40pm (owner: Karen bozz from a clean slate – the tile never showed "What happens next" and stayed open): with other
       profiles to release first (helper 1.1.124 "switch") the helper answers "memplay/loading … releasing" at once while a SWITCH
       clean slate runs – not "prep" – so this said Ready straight away and kept it (mp.fin); the tile never saw "loading" and never
       ran its ending. Now: any running clean slate = loading; Ready only from a report sent AFTER the Load answer that says the
       member prep is done; and at least 25 s of "loading" after Load, so the tile (asks every 20 s while idle) always sees it. */
    const clBusy = cl.state === 'running' || cl.state === 'paused', repT = (K['ps4:' + id] || {}).t || 0;
    const prepDone = cl.kind === 'prep' && cl.state === 'done' && !!lk && repT > lk.at, young = now - mp.at < 25e3 && !(res && (res['memplay/refused'] || res['memplay/error'] || res['memplay/waits']));
    /* 20 Nov 3:05am (owner: it said "all done" between players – ready only when EVERY ticked player is loaded): helper 1.1.101
       reports memq {left, of, now} while players wait in the queue */
    const mq = (K['ps4:' + id] || {}).memq, more = !!(mq && +mq.left > 0), who = mq && mq.now ? mq.now : nm;
    if (mq && +mq.of > 1) { o.pk = String(Math.max(1, +mq.of - (+mq.left || 0))); o.pn = String(+mq.of); o.pnow = String(who).slice(0, 24); }
    if (!res || prep || clBusy || more || young || (res['memplay/loading'] && !prepDone)) { o.status = 'loading'; o.title = 'Hi ' + nm + '!'; o.line = prep ? `Loading ${who}'s saves${o.pn ? ` (player ${o.pk} of ${o.pn})` : ''}: ${cl.done || 0} of ${cl.total || 0} games. Please don't start a game yet.` : more ? `Getting ${who}'s profile ready${o.pn ? ` (player ${o.pk} of ${o.pn})` : ''}...` : `Getting a profile ready for ${nm}...`; o.line2 = 'Please don\'t start a game yet - this screen updates by itself.'; }
    else if (res['memplay/loading'] && prepDone && cl.fails > 0) { o.status = 'off'; o.title = 'Sorry, ' + nm; o.line = `${cl.fails} of ${cl.total} games could not be loaded. Your saves are safe on your Round2 account.`; o.line2 = 'Please ask staff - they can load them again.'; }   /* 20 Nov 12:50am: the tile said Ready although Vampire Survivors failed */
    else if (res['memplay/loading'] || res['memplay/ready']) { o.status = 'done'; o.title = 'Ready, ' + nm + '!'; const onMain = /^main /.test(String(res['memplay/loading'] || res['memplay/ready'])), first = nm.split(' + ')[0], R = room.toUpperCase();   /* helper 1.1.95: the first ticked player goes into the main profile */
      o.line = `Your saves are back on the profiles you ticked - pick up where you left off.`; o.line2 = (mp.crews || []).length > 1 ? 'Two crews in one room: every player\'s saves go back to their own crew after the session. PS button > switch user to change profile.' : `The ${R} profile and Player 1-4 all save to your crew after the session. PS button > switch user to change profile.`; void onMain; void first; }
    else if (res['memplay/waits']) { o.status = 'reset'; o.title = 'Please wait'; o.line = `The room is being reset first. Press Load for ${nm} on your phone again in a minute.`; o.line2 = ''; }
    else if (res['memplay/refused'] || res['memplay/error']) { o.status = 'off'; o.title = 'Sorry, ' + nm; o.line = String(res['memplay/refused'] || res['memplay/error']).replace(/^- /, ''); o.line2 = 'Please ask staff.'; }
    /* 22 Nov 12am (owner: profile cards on the tile while loading): helper 1.1.148 reports the load board – each room profile and
       what the load does to it – during a member load and 3 min after; tile 0.12 draws it. Not kept in mp.fin (a reopened tile
       shows the QR again for switching players). */
    { const bd = (K['ps4:' + id] || {}).board; if (bd && (o.status === 'loading' || o.status === 'done' || (o.status === 'off' && o.title))) o.board = String(bd).slice(0, 600); }
    /* the result is kept with the session (later look jobs replace ps4look), so a reopened tile still says Ready / Sorry */
    if (res && !prep && !clBusy && !more && !young && (o.status === 'done' || (o.status === 'off' && o.title))) { mp.fin = { status: o.status, title: o.title, line: o.line, line2: o.line2 };
      if (o.status === 'done') o.line2 = mp.fin.line2 = 'Signed in for this session. Switch players or log out of this room on your phone.';
      await book(env).kvSet('memplay:' + id, mp); }
    }
  }
  /* helper 1.1.112+: the PS4 is busy with a job (its check-in thread said so in the last 75 s) – say so instead of looking stuck */
  { const bz = K['ps4busy:' + id]; if (room && bz && now - bz.at < 75e3 && o.status === 'ready') o.line2 = 'One moment – this PS4 is finishing a job. Loading works again in a minute.'; }
  /* 20 Nov 2:40am (owner: the tile themed like the member page + loading bars for guests): room colour + name, and the counts
     for the tile's progress bar (strings – the tile reads "key":"value" only) */
  { const R = Object.assign({}, MEM_ROOMS, await designRooms('main'))[room === 'max' ? 'maximillion' : room]; if (R) { o.color = R[1].slice(1); o.rname = R[0]; } }   /* 22 Nov: colours from design/rooms.json */
  if (o.status === 'loading' || o.status === 'reset') { const busy = cl.state === 'running' || cl.state === 'paused'; o.done = String(busy ? cl.done || 0 : 0); o.total = String(busy ? cl.total || 0 : 0); }
  /* 24 Nov (design: "Welcome back, <crew>" + the crew card on the TV): the crew(s) loaded this session – plain ASCII, with a fallback */
  if (room && mp && !mp.out && now < Math.max(mp.at + 20 * 60e3, mp.until || 0)) { const cs = (mp.crews && mp.crews.length ? mp.crews : [{ crew: mp.name }]), me = cs.find((x) => x.mid === mp.mid) || cs[cs.length - 1];
    o.crew = cs.map((x) => tileAscii(x.crew).slice(0, 20)).filter(Boolean).join(' + ').slice(0, 44) || 'your crew'; if (me && me.since) { const d = new Date(me.since + 8 * 3600e3); o.since = String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + String(d.getUTCFullYear()).slice(-2); } }
  /* 27 Nov (design v4 – memory card + save deck): a phone with this room's code is signed in (loadst) → crew name, passport blocks,
     seconds since the scan and since the swipe-up (insert). Only a scan newer than the last Load. The loaded crew's passport for Ready. */
  if (room && tk && tk.scan && now - tk.scan.at < 15 * 60e3 && !(mp && !mp.out && mp.at >= tk.scan.at)) { o.scrw = tk.scan.crew || ''; o.spass = tk.scan.pass || 'kaeden'; o.sago = String(Math.max(0, Math.round((now - tk.scan.at) / 1e3))); if (tk.scan.ins) o.siago = String(Math.max(0, Math.round((now - tk.scan.ins) / 1e3))); }
  if (room && mp && !mp.out && mp.pass) o.pass = mp.pass;
  /* 22 Nov (design kit): the tile draws any non-ASCII character as "?" – "One moment – this PS4…" showed "One moment ??? this PS4" */
  for (const k of ['title', 'line', 'line2', 'rname', 'pnow']) if (typeof o[k] === 'string') o[k] = o[k].replace(/[\u2013\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u2026/g, '...').replace(/\u00b7/g, '-').replace(/[^\x20-\x7e]/g, '');
  TILE_MEMO.set(id, { t: now, o }); if (TILE_MEMO.size > 50) TILE_MEMO.delete(TILE_MEMO.keys().next().value);
  return J(o);
}
/* the room's character for the tile (same picture as the TV home screen / member page), as a PNG the tile decodes itself
   (no picture work here – the free plan's CPU limit). Kept in R2 saves/lib/tileart/<room>.png after the first fetch. */
async function ps4TileArt(env, u) {
  const room = String(u.searchParams.get('room') || '').toLowerCase().replace(/[^a-z]/g, ''), R = MEM_ROOMS[room === 'max' ? 'maximillion' : room];
  if (!R || !env.SAVES) return new Response('no', { status: 404 });
  const k = 'saves/lib/tileart/' + room + '-480.png', hd = { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' };
  const c = await env.SAVES.get(k); if (c) return new Response(c.body, { headers: hd });
  const b = await fetch(MEM_WIX + R[3] + '/v1/fill/w_480,h_640,al_c/a.png').then((r) => r.ok ? r.arrayBuffer() : null).catch(() => null);
  if (!b || b.byteLength < 100) return new Response('no', { status: 502 });
  await env.SAVES.put(k, b); return new Response(b, { headers: hd });
}
/* 19 Nov 11:30pm (owner: the helper keeps the tile up to date): the tile's newest version = branch ps4-tile of round2-tv-launcher
   (round2_tile.json {v, sha256, size} + round2_tile.pkg). Helper 1.1.87+ asks /ps4/tileinfo every 30 min and downloads
   /ps4/tilepkg when its PS4 doesn't have that version yet. No storage calls; the json is reused for 5 min. */
let TILE_REL = null;
async function ps4TileRel() {
  const now = Date.now(); if (TILE_REL && now - TILE_REL.at < 5 * 60e3) return TILE_REL.info;
  const info = await fetch(PS4_REL + 'ps4-tile/round2_tile.json?t=' + Math.floor(now / 300e3), { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.json() : null).catch(() => null);
  const ok = info && /^\d+\.\d+$/.test(info.v || '') && /^[0-9a-f]{64}$/.test(info.sha256 || '') && +info.size > 1024 && +info.size < 32 * 1024 * 1024 ? { v: info.v, sha: info.sha256, size: String(+info.size) } : null;
  TILE_REL = { at: now, info: ok }; return ok;
}
/* 20 Nov 5:10am (owner: build the menu add-on – proper log-out, PS-button lock, no profile picker during a load): Round2 add-ons that
   the helper loads into the PS4's system menu (SceShellUI) live on branch ps4-shell of round2-tv-launcher as <name>.prx + <name>.json
   {v, sha256, size}. Helper 1.1.109+ fetches them here (key needed), so an add-on change needs no helper update. No storage calls. */
async function ps4Prx(env, req, u) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  const name = String(u.searchParams.get('name') || ''); if (!/^round2_[a-z0-9_]{1,24}$/.test(name)) return J({ error: 'bad name' }, 400);
  const t = Math.floor(Date.now() / 60e3), info = await fetch(PS4_REL + 'ps4-shell/' + name + '.json?t=' + t, { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!info || !/^[0-9a-f]{64}$/.test(info.sha256 || '')) return J({ error: 'no such add-on' }, 404);
  const b = await fetch(PS4_REL + 'ps4-shell/' + name + '.prx?v=' + encodeURIComponent(info.v || '') + '&t=' + t, { headers: { 'User-Agent': 'round2-book' } }).then((x) => x.ok ? x.arrayBuffer() : null).catch(() => null);
  if (!b) return J({ error: 'download failed' }, 502);
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sha !== info.sha256 || b.byteLength !== +info.size) return J({ error: 'file check failed' }, 502);
  return new Response(b, { headers: { 'content-type': 'application/octet-stream', 'x-r2-v': String(info.v || ''), 'x-r2-sha': sha } });
}
/* 29 Nov 2026 10pm (owner: "launch v1.0.1 for the member theme ps4 profile on kaeden only"): Round2 member PS4 theme packages live on
   branch ps4-theme of round2-tv-launcher as round2_theme_<room>[_static].pkg + .json {v, sha256, size, content_id}. Helper 1.1.162
   /_thdl.<name> fetches them here (key needed). Size + SHA checked before sending. No storage calls. Auto-update comes later. */
async function ps4Theme(env, req, u) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  const name = String(u.searchParams.get('name') || ''); if (!/^round2_theme_[a-z0-9_]{1,27}$/.test(name)) return J({ error: 'bad name' }, 400);
  const t = Math.floor(Date.now() / 60e3), info = await fetch(PS4_REL + 'ps4-theme/' + name + '.json?t=' + t, { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!info || !/^[0-9a-f]{64}$/.test(info.sha256 || '') || !(+info.size > 4096 && +info.size < 64 * 1048576)) return J({ error: 'no such theme' }, 404);
  const b = await fetch(PS4_REL + 'ps4-theme/' + name + '.pkg?v=' + encodeURIComponent(info.v || '') + '&t=' + t, { headers: { 'User-Agent': 'round2-book' } }).then((x) => x.ok ? x.arrayBuffer() : null).catch(() => null);
  if (!b) return J({ error: 'download failed' }, 502);
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sha !== info.sha256 || b.byteLength !== +info.size) return J({ error: 'file check failed' }, 502);
  return new Response(b, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(b.byteLength), 'x-r2-v': String(info.v || ''), 'x-r2-sha': sha } });
}
/* 29 Nov 2026 11:15pm (owner: "set it so that this function is modular … aliff may have 1 theme and karen may have another … theme
   selection when they create or edit their profile in the phone members page"): PER-PLAYER PS4 THEMES. The theme list lives in
   round2-tv-launcher branch ps4-theme `catalog.json` – {defaults:{<room>:<key>}, themes:{<key>:{name, rooms:{<room>:{cid, v, pkg}}}}}
   (one package per theme × room, the room card is baked in) – so a new theme = a new package + one catalog line, no code. A player's
   pick is p.theme on the member ('' = the room's default member theme, 'none' = the plain room colour). Load (act play) writes
   memtheme:<console> = {<member id>: {<slot>: content id or ''}}; helper 1.1.163 asks /ps4/memtheme for each profile it loads. */
let THEME_CAT = null;
async function ps4ThemeCat() {
  const now = Date.now(); if (THEME_CAT && now - THEME_CAT.at < 5 * 60e3) return THEME_CAT.c;
  const c = await fetch(PS4_REL + 'ps4-theme/catalog.json?t=' + Math.floor(now / 300e3), { headers: { 'User-Agent': 'round2-book' } }).then((r) => r.ok ? r.json() : null).catch(() => null);
  THEME_CAT = { at: now, c: c && c.themes && typeof c.themes === 'object' ? c : { themes: {}, defaults: {} } }; return THEME_CAT.c;
}
function themeRoom(rk) { rk = String(rk || '').toLowerCase(); return rk === 'maximillion' ? 'max' : rk; }
function themeCid(cat, key, rk) {   /* the content id a player's pick means in this room ('' = plain room colour) */
  rk = themeRoom(rk); if (key === 'none') return ''; const k = key || (cat.defaults || {})[rk] || '', t = (cat.themes || {})[k], r = t && t.rooms && t.rooms[rk];
  if (r && /^[A-Z0-9_-]{36}$/.test(r.cid || '')) return r.cid; const d = (cat.themes || {})[(cat.defaults || {})[rk]], dr = d && d.rooms && d.rooms[rk];
  return dr && /^[A-Z0-9_-]{36}$/.test(dr.cid || '') ? dr.cid : '';
}
async function memThemes(u) {   /* public: the themes a player can pick in this room (phone member page) */
  const rk = themeRoom(String(u.searchParams.get('room') || '').replace(/[^a-z]/gi, '').slice(0, 12)), cat = await ps4ThemeCat(), def = (cat.defaults || {})[rk] || '';
  const L = Object.entries(cat.themes || {}).filter(([k, t]) => t && t.rooms && t.rooms[rk]).map(([k, t]) => ({ key: k, name: String(t.name || k).slice(0, 30), def: k === def }));
  return J({ ok: true, room: rk, themes: L.length ? [{ key: 'none', name: 'Room colour', def: false }].concat(L) : [] });
}
async function ps4MemTheme(env, req) {   /* helper 1.1.163: which theme does this player's profile get? {cid} or {plain:1} or {none:1} (no pick known) */
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  let r; try { r = await req.json(); } catch (e) { return J({ error: 'bad body' }, 400); }
  const id = ps4Id(r.id), mid = String(r.mid || '').slice(0, 40), sl = String(r.sl || '').slice(0, 8); if (id.length < 16 || !mid || !sl) return J({ error: 'bad' }, 400);
  const T = (await book(env).kvGet('memtheme:' + id)) || {}, m = T[mid]; if (!m || !(sl in m)) return J({ ok: true, none: 1 });
  return J(m[sl] ? { ok: true, cid: m[sl] } : { ok: true, plain: '1' });
}
async function ps4TileInfo(env, req) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  const r = await ps4TileRel(); return r ? J(r) : J({ error: 'no tile release' }, 404);
}
async function ps4TilePkg(env, req) {
  if (!env.PS4_KEY || req.headers.get('x-r2-ps4') !== env.PS4_KEY) return J({ error: 'no' }, 403);
  const r = await ps4TileRel(); if (!r) return J({ error: 'no tile release' }, 404);
  const b = await fetch(PS4_REL + 'ps4-tile/round2_tile.pkg?v=' + r.v, { headers: { 'User-Agent': 'round2-book' } }).then((x) => x.ok ? x.arrayBuffer() : null).catch(() => null);
  if (!b) return J({ error: 'download failed' }, 502);
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sha !== r.sha || b.byteLength !== +r.size) { TILE_REL = null; return J({ error: 'file check failed' }, 502); }
  return new Response(b, { headers: { 'content-type': 'application/octet-stream', 'x-r2-v': r.v } });
}
/* ===== PHONE WIDGETS (owner, 20 Nov: "useful iOS lock screen and home screen widgets – improve my day to day") =====
   iPhone widgets need an installed app, so they run in the free Scriptable app: control centre › Tests & systems › Phone setup
   gives the script with the key in it. The widget asks GET /w?k=<key> (every ~5–15 min, iOS decides) → ONE Durable Object call.
   Nothing here reads SimplyBook: the "now" timer's 10-minute tick already reads tonight + tomorrow (Auto wrap-up, noise rule) and
   widgetSnap keeps a small copy of it (kv wsum); the "side" timer copies each TV's last check-in every 10 min (kv wtv). The
   answer is worked out at ask time (who's in now, cleaning, next, turnover gaps, TVs quiet), so it's current to the minute. */
const WIDGET_URL = 'https://round2-book.donttelldadyet.workers.dev/w';
const W_ORDER = [5, 7, 8, 9, 10, 12, 11];
/* the TV's front app in plain words (Android package, LG app id or Sony input) */
function wApp(h) {
  const f = String(h.f || ''), L = [[/tvhome/, 'Round2 menu'], [/netflix/i, 'Netflix'], [/youtube/i, 'YouTube'], [/disney/i, 'Disney+'], [/primevideo|amazon/i, 'Prime Video'], [/spotify/i, 'Spotify'],
    [/hdmi|tvx|tvinput|livetv|dtv\.tvx/i, 'PS4 / HDMI'], [/webos\.app\.home|launcher|tvlauncher/i, 'TV home'], [/hbo|max\b/i, 'HBO'], [/viu/i, 'Viu'], [/iqiyi/i, 'iQIYI'], [/twitch/i, 'Twitch']];
  for (const [re, n] of L) if (re.test(f)) return n;
  return f ? f.split('.').pop().slice(0, 14) : '';
}
function wName(S) { const t = String(S.name || '').split(' · ')[0].replace(/\s*\d+\s*(?:pax|ppl|pp)\b.*$/i, '').trim(); return t.slice(0, 18) || (S.k === 'n' ? 'note' : 'guest'); }
async function widgetSnap(env, hb) {
  const t = sgDay(Date.now() - SHADOW_TILL * 60e3), [D, D2] = await Promise.all([sessDay(env, t), sessDay(env, addDays(t, 1))]);
  const d0 = sgMs0(t + ' 00:00') + SHADOW_TILL * 60e3, seen = new Set(), ss = [];
  for (const S of D.sessions.concat(D2.sessions)) {
    if (S.sys || seen.has(S.key) || S.end <= d0 - 3600e3 || S.s >= d0 + 2 * 86400e3) continue; seen.add(S.key);
    ss.push({ u: S.unit, s: S.s, e: S.guestEnd, c: S.end, n: wName(S), x: S.ext && S.ext.length ? 1 : 0 });
  }
  ss.sort((a, b) => a.s - b.s);
  /* TV messages coming up (20 Nov, owner: "a glance of notifs upcoming for each room"): from the message list the timer's own
     jobs keep fresh (__LIST__, 15 min) – read only, never a new request from here */
  let ms = null;
  try { const L = await hb.gmGet('__LIST__'), raw = L && L.link && L.link.raw;
    if (raw) ms = (JSON.parse(raw).links || []).filter((x) => x.data && x.data.status === 'approved' && +x.data.at > Date.now() - 20 * 60e3 && +x.data.at < d0 + 30 * 3600e3)
      .map((x) => ({ r: String(x.data.room || ''), at: +x.data.at, k: String(x.data.kind || (/^R2/.test(x.key) ? 'auto' : 'guest')), ti: String(x.data.title || '').slice(0, 40), tx: String(x.data.text || '').slice(0, 400), fr: String(x.data.from || '').slice(0, 40), tv: x.data.onTv === 'yes' ? 1 : 0, id: String(x.data.id || ''), ak: x.data.ack !== false ? 1 : 0 }))   /* tx/fr (25 Nov, owner: "show the whole message details … on the context window") – the Mac board's room details */
      .sort((a, b) => a.at - b.at).slice(0, 60); } catch (e) {}
  const prev = ms ? null : await hb.kvGet('wsum');
  await hb.kvSet('wsum', { t: Date.now(), night: t, d0, ss, ms: ms || (prev && prev.ms) || [] });
}
/* today's bookings and money (from the "New booking" alerts the phones already get – each says paid / NOT PAID / price) and
   the health light's inputs. Shop day: from 7am. Runs in the side timer every 10 min (kv wday). */
async function widgetDay(env, hb) {
  const now = Date.now(), t = sgDay(now - SHADOW_TILL * 60e3), d0 = sgMs0(t + ' 00:00') + SHADOW_TILL * 60e3, cal = sgDay(now);
  const o = await hb.kvMany(['alog', 'human', 'cronNet', 'sbn:' + cal], []);
  const seen = new Set(), made = [], gone = new Set();
  for (const x of o.alog || []) {   /* newest first */
    const c = x.ctx || {}; if (x.kind !== 'booking' || c.type !== 'booking' || c.preview || x.t < d0 || !c.bid) continue;
    if (c.change === 'cancel') { gone.add(c.bid); continue; }
    if (c.change !== 'create' && c.change !== 'new') continue;
    if (seen.has(c.bid)) continue; seen.add(c.bid);
    const m = String(c.money || ''), v = +((m.match(/S\$([\d.]+)/) || [])[1] || 0);
    made.push({ bid: c.bid, t: x.t, r: String(c.room || '').replace(/^Maximillion$/, 'Max'), s: +c.s || 0, h: +c.hours || 0, n: String(c.name || '').slice(0, 18), v, p: /\bpaid\b/.test(m) && !/NOT PAID/.test(m) ? 1 : /NOT PAID/.test(m) ? -1 : 0 });
  }
  const live = made.filter((x) => !gone.has(String(x.bid)));
  const money = { n: live.length, cx: gone.size, paid: 0, unpaid: 0, nUnpaid: 0, list: 0, last: live[0] || null };
  for (const x of live) { if (x.p === 1) money.paid += x.v; else if (x.p === -1) { money.unpaid += x.v; money.nUnpaid++; } else money.list += x.v; }
  const human = (o.human || []).filter((x) => !x.sorted && x.t > now - 3 * 86400e3);
  const lanes = {}; for (const k of ['now', 'side', 'sweep']) { const L = ((o.cronNet || {}).lanes || {})[k]; lanes[k] = L && L.last ? L.last.t : 0; }
  await hb.kvSet('wday', { t: now, day: t, money, human: human.slice(0, 5).map((x) => ({ t: x.t, ti: String(x.title || '').slice(0, 60) })), nHuman: human.length, lanes, sb: +o['sbn:' + cal] || 0 });
  return { n: live.length };
}
async function widgetApi(env, u) {
  const k = String(u.searchParams.get('k') || '');
  if (k.length < 16) return J({ error: 'no key' }, 403);
  const o = await book(env).kvMany(['wkey', 'wsum', 'wtv', 'wps4', 'wday', 'acks'], []);
  if (!o.wkey || o.wkey !== k) return J({ error: 'wrong key' }, 403);
  const now = Date.now(), W = o.wsum || { ss: [] }; W.ss = (W.ss || []).sort((a, b) => a.s - b.s); const d0 = W.d0 || 0, d1 = d0 + 86400e3, tv = (o.wtv && o.wtv.r) || {};
  const rooms = [], warn = [];
  for (const u0 of W_ORDER) {
    const L = W.ss.filter((x) => x.u === u0), cur = L.find((x) => x.s <= now && now < x.e), cl = L.find((x) => x.e <= now && now < x.c), nx = L.find((x) => x.s > now);
    const r = { r: ROOMS[u0][0], st: cur ? 'in' : cl ? 'clean' : nx && nx.s < d1 ? 'next' : 'free' };
    if (cur) Object.assign(r, { till: cur.e, n: cur.n, since: cur.s, x: cur.x });
    if (cl) r.till = cl.c;
    if (nx) Object.assign(r, { next: nx.s, nn: nx.n });
    if (u0 === 7 && !L.length) r.st = 'closed';   /* Kaeden: under renovation – shown closed until it has sessions again */
    /* what's on the room's TV and PS4 right now, and its next TV messages (20 Nov) */
    const h0 = tv[GM_ROOM[u0]], p0 = ((o.wps4 && o.wps4.r) || {})[GM_ROOM[u0]];
    if (h0 && h0.t) r.tv = { app: wApp(h0), off: /suspend|standby|off/i.test(h0.pw || ''), at: h0.fa || 0, quiet: now - h0.t > 20 * 60e3 };
    if (p0 && p0.t) r.ps4 = { on: now - p0.t < 12 * 60e3, g: p0.g || '' };
    /* (20 Nov, owner: "turn a different colour when acknowledged") – the last 15 min too, with the TV's OK (acks, from msgAck) */
    const AK = o.acks || {}, M = ((W.ms) || []).filter((m) => m.r === GM_ROOM[u0] && m.at > now - 15 * 60e3).slice(0, 5);
    if (M.length) r.msgs = M.map((m) => ({ at: m.at, k: m.k, ti: m.ti, tx: m.tx || '', fr: m.fr || '', tv: m.tv, ok: m.id && AK[m.id] ? AK[m.id].t : 0, ak: m.ak === 0 ? 0 : 1 }));
    /* turnover: from this guest's end (+15 min cleaning) to the next start */
    const prev = cur || cl; if (prev && nx) r.gap = Math.round((nx.s - prev.e) / 60e3);
    rooms.push(r);
    /* a room with someone in it (or due within 45 min) whose TV hasn't checked in for 20 min */
    const h = tv[GM_ROOM[u0]];
    if (o.wtv && (cur || (nx && nx.s - now < 45 * 60e3)) && h && h.t && now - h.t > 20 * 60e3) warn.push(ROOMS[u0][0] + ' TV quiet ' + Math.round((now - h.t) / 60e3) + ' min');
  }
  const night = W.ss.filter((x) => x.s >= d0 && x.s < d1);
  const counts = { total: night.length, done: night.filter((x) => x.e <= now).length, in: rooms.filter((x) => x.st === 'in').length, left: night.filter((x) => x.s > now).length, open: rooms.filter((x) => x.st !== 'closed').length };
  const nextStart = W.ss.filter((x) => x.s > now)[0] || null, ends = W.ss.filter((x) => x.s <= now && x.e > now).sort((a, b) => a.e - b.e)[0] || null;
  const age = Math.round((now - (W.t || 0)) / 60e3); if (age > 25) warn.unshift('Widget data ' + age + ' min old');
  /* tonight's starts and ends still to come, in time order (widget "times") */
  const events = [];
  for (const x of W.ss) { if (x.s > now && x.s < d1) events.push({ r: ROOMS[x.u][0], at: x.s, t: 'in', n: x.n }); if (x.e > now && x.s < d1) events.push({ r: ROOMS[x.u][0], at: x.e, t: 'out', n: x.n }); }
  events.sort((a, b) => a.at - b.at);
  /* (4) tomorrow – once tonight is over: nobody in or cleaning and nothing more to come before 7am (late-night bookings
     count as tonight, so this waits for the last of them) */
  const busy = W.ss.some((x) => x.c > now && x.s < d1), T = W.ss.filter((x) => x.s >= d1 && x.s < d1 + 86400e3);
  const tomorrow = { over: !busy, n: T.length, first: T[0] ? { r: ROOMS[T[0].u][0], at: T[0].s, n: T[0].n } : null,
    rooms: [...new Set(T.map((x) => ROOMS[x.u][0]))], last: T.length ? Math.max(...T.map((x) => x.e)) : 0, list: T.slice(0, 10).map((x) => ({ r: ROOMS[x.u][0], at: x.s, e: x.e, n: x.n })) };
  /* (3) money today and (5) the health light */
  const D = o.wday && o.wday.day === W.night ? o.wday : null, health = [];
  if (D) {
    if (D.sb > 9000) health.push({ lv: 2, t: 'SimplyBook ' + D.sb + ' requests today (stop ~10,000)' }); else if (D.sb > 5000) health.push({ lv: 1, t: 'SimplyBook ' + D.sb + ' requests today (over 5,000)' });
    for (const k of ['now', 'side', 'sweep']) if (D.lanes && D.lanes[k] && now - D.lanes[k] > (k === 'sweep' ? 30 : 15) * 60e3) health.push({ lv: 2, t: 'Timer "' + k + '" quiet ' + Math.round((now - D.lanes[k]) / 60e3) + ' min' });
    for (const x of D.human || []) health.push({ lv: 2, t: x.ti });
    if (now - D.t > 25 * 60e3) health.push({ lv: 1, t: 'Money/health copy ' + Math.round((now - D.t) / 60e3) + ' min old' });
  }
  if (age > 25) health.push({ lv: 1, t: 'Board copy ' + age + ' min old' });
  for (const x of warn) if (/TV quiet/.test(x)) health.push({ lv: 1, t: x });   /* only rooms with guests in or due within 45 min (an idle room's TV is often just off) */
  const lv = health.reduce((a, x) => Math.max(a, x.lv), 0);
  return J({ ok: true, now, night: W.night, counts, rooms, warn, events: events.slice(0, 16), tomorrow,
    money: D ? Object.assign({ t: D.t }, D.money) : null, health: { lv, list: health.sort((a, b) => b.lv - a.lv).slice(0, 6), sb: D ? D.sb : null, toSort: D ? D.nHuman : 0 },
    nextStart: nextStart && { r: ROOMS[nextStart.u][0], at: nextStart.s, n: nextStart.n }, nextEnd: ends && { r: ROOMS[ends.u][0], at: ends.e, n: ends.n }, age });
}
const HANDLER = {
  /* THREE TIMERS (14 Nov, owner: "let's try 1" – split the one timer). Until today one 5-minute timer did everything in one
     run, and one run may make only 50 outside requests (free plan): at 10am the 1-hour reminders lost to the sweeps. Each
     Cloudflare timer (Triggers) starts its OWN run with its own 50, so the jobs are now three separate "lanes", picked by the
     minute the run was scheduled for:
       now   – minutes 0, 5, 10 …  (every 5 min)              what staff and guests are waiting for: the 1-hour reminder,
               alert re-sends, and on the 10-minute ticks tonight's calendar work that shares ONE read of today + tomorrow
               (Auto wrap-up, left-over wrap-up messages, link heads-up, hold notes, noise rule for tonight + tomorrow)
       side  – minutes 1, 6, 11 …  (1,6,11,…,56)              nothing to do with tonight's calendar: TVs' OKs (Firebase),
               paid-but-not-booked and paid-but-not-moved (HitPay), the daily key check, staff questions left in KV
       sweep – minutes 3, 13, 23 … (3,13,…,53)                slow look-aheads: after-midnight notes, noise rule for the
               days after tomorrow, one far day each half hour
     Rule for anything new (PS4 daily prep and parked-save clean-up, membership reminders, Madd payout …): it goes in side or
     sweep, or gets its own timer (5 allowed on the account, 3 used) – never in "now" unless it needs tonight's calendar AND
     is small. Work a PS4 or a page asks for arrives as its own request and has its own allowance anyway.
     Safety: the "now" run looks at when the other two last ran (kv cronNet.lanes). If one hasn't for a while (its trigger was
     removed, or the code is live before the triggers are added) "now" does that lane's jobs itself, as before the split, and
     says so in its record (`fb`) – the System check flags it. */
  async scheduled(ev, env0, ctx) {
    const mm = new Date(ev.scheduledTime || Date.now()).getUTCMinutes(), lane = mm % 5 === 0 ? 'now' : mm % 5 === 1 ? 'side' : mm % 10 === 3 ? 'sweep' : 'now';
    const base = envFor(env0, 'live'), env = Object.assign(Object.create(base), base, { __tick: new Map() }), hb = book(env); sbWho = lane === 'now' ? 'cron' : 'cron ' + lane;
    const ten = mm % 10 < 5, quarter = mm % 15 < 5, jobs = [], fb = [];
    const go = (p) => { const q = p.catch(() => null); jobs.push(q); ctx.waitUntil(q); };
    const net0 = NET.n, by0 = Object.assign({}, NET.by), t0 = Date.now();
    const cn0 = (await hb.kvGet('cronNet').catch(() => null)) || {}, LN = cn0.lanes || {};
    const stale = (k, ms) => !(LN[k] && LN[k].last && LN[k].last.t > t0 - ms);
    const side = () => {
      if (env.TV_KEY) go(Promise.all(['vale', 'kaeden', 'scarlett', 'bella', 'kai', 'atlas', 'max'].map((r) => fetch(FB_BASE + env.TV_KEY + '/' + r + '/msgAck.json').then((x) => x.json()).then((k) => hb.ackNote(r, k)).catch(() => null))));   /* every OK, kept per message */
      go(paidSweep(env).catch(() => null));   /* paid at HitPay but not booked? book it (every 5 min) */
      if (env.TV_KEY && mm % 10 === 1) { const R7 = ['vale', 'kaeden', 'scarlett', 'bella', 'kai', 'atlas', 'max'];   /* phone widgets: each TV's last check-in (20 Nov) */
        go(Promise.all(R7.map((r) => fetch(FB_BASE + env.TV_KEY + '/' + r + '/helper.json').then((x) => x.json()).catch(() => null)))
          .then((H) => hb.kvSet('wtv', { t: Date.now(), r: Object.fromEntries(R7.map((r, i) => [r, H[i] ? { t: +H[i].t || 0, pw: H[i].pw || '', tv: H[i].tv || '', f: String(H[i].front || '').slice(0, 60), fa: +H[i].frontAt || 0 } : null])) })).catch(() => null)); }
      /* phone widgets: today's bookings and money, and the health light (owner, 20 Nov: "add 3, 4, 5, 6") – one storage read
         of what the engine already keeps (the alert log, "needs a human", timer records, SimplyBook count), one write */
      if (mm % 10 === 1) go(widgetDay(env, hb).catch(() => null));
      /* phone widgets: each PS4's game right now (20 Nov) – two storage calls, no outside requests */
      go((async () => { const m = (await hb.kvGet('ps4map')) || {}, ids = Object.keys(m); if (!ids.length) return;
        const P = await hb.kvMany(ids.map((id) => 'ps4:' + id), []), r = {};
        for (const id of ids) { const x = P['ps4:' + id]; if (x && m[id]) r[m[id]] = { t: +x.t || 0, g: String(x.runName || '').slice(0, 30) }; }
        await hb.kvSet('wps4', { t: Date.now(), r }); })().catch(() => null));
      /* paid moves that never ran (HitPay's message missed and the guest closed the page): finish them, or alert staff */
      go((async () => { for (const m of await hb.mvRecent(Date.now() - 48 * 3600e3)) if (m.status === 'pending' && Date.now() - m.t > 60e3) {
        const r = await mvComplete(env, m.ref, 'sweep').catch((e) => ({ error: String(e.message || e) }));
        { const m1 = await hb.kvGet('mv:' + m.ref), over = m1 && m1.guest && m1.status === 'pending' && Date.now() > (m1.hold ? m1.hold.exp : m1.t + 30 * 60e3);
          if (over && !(await mvPayStatus(env, m1).catch(() => ({ paid: true }))).paid) { await mvHoldRelease(env, m1, 'expired').catch(() => null); continue; } }   /* unpaid and its 10 minutes are over: closed, slot free */
        /* paid but still not moved after 15 min (any reason) → a Round2 alert, once */
        const m2 = await hb.kvGet('mv:' + m.ref);
        if (m2 && m2.status === 'pending' && Date.now() - m.t > 15 * 60e3 && (await mvPayStatus(env, m2).catch(() => ({}))).paid && !(await hb.kvGet('mvstuck:' + m.ref))) {
          await hb.kvSet('mvstuck:' + m.ref, 1);
          await humanAlert(env, 'move-' + m.ref, 'Paid move not done yet', `${m.from.name || 'Guest'} paid $${(+m.total).toFixed(2)} to move ${m.from.room} ${m.from.date} ${m.from.time} → ${m.to.room} ${m.to.date} ${m.to.time}, still not moved after 15 min (${(r && (r.error || (r.busy ? 'busy' : ''))) || 'no answer'}). Bookings › Rescheduling, or ask Claude (mvfinish ${m.ref}).`).catch(() => null);
        }
      } })());
      go(diagReq(env).catch(() => null));   /* staff questions left in KV (diag:req → diag:res) */
      go(keyDaily(env));
    };
    const sweep = () => {
      const t = sgDay(Date.now() - SHADOW_TILL * 60e3);
      /* after-midnight notes: twice an hour (:13 and :43) */
      if ((mm >= 10 && mm < 20) || (mm >= 40 && mm < 50)) go(shadowSync(env, [t, addDays(t, 1)]));
      /* noise rule, the days after tomorrow up to a week ahead: hourly (:43). Tonight + tomorrow are done by "now" every 10 min */
      if (mm >= 40 && mm < 50) go(noiseSync(env, Array.from({ length: 5 }, (_, i) => addDays(t, i + 2)), 'cron week'));
      /* ...and further ahead, one day every half hour, 8–91 days out (owner, 10 Nov: Anisah's 6 pax on 11 Dec hadn't blocked
         Bella – bookings made before the rule started, or a change SimplyBook didn't tell us about, were only caught a week
         before). The whole 12 weeks are gone through every ~42 hours, about one SimplyBook day per half hour. */
      if ((mm >= 20 && mm < 30) || mm >= 50) go(noiseSync(env, [addDays(t, 7 + Math.floor(Date.now() / 1800e3) % 84)], 'cron far'));
    };
    if (lane === 'side') side();
    else if (lane === 'sweep') sweep();
    else {
      go((async () => { const prev = await hb.kvGet('cronLast'); await hb.kvSet('cronPrev', prev || 0); await hb.kvSet('cronLast', Date.now()); })());
      /* the reminder only needs the 10-min ticks plus :15 and :45 (bookings start on the quarter hour) */
      /* 14 Nov: if that read fails (SimplyBook down, or the run out of outside requests) the next 5-minute tick tries once more –
         55 min before is still inside the window, and a reminder is only ever sent once (soonMark) */
      if (ten || quarter) go(soonRun(env));
      else go((async () => { if (await hb.kvGet('soonAgain')) { await hb.kvSet('soonAgain', 0); await soonRun(env); } })());
      /* resend alerts a phone hasn't shown (in the store: its own allowance of outside requests); hourly: drop sign-ups silent
         for a week; delivery report copy (KV diag:push) */
      go(book(env).pushRetryRun().catch(() => pushRetry(env)).then(() => (mm >= 25 && mm < 30 ? book(env).pushPrune() : null)).catch(() => null).then(() => pushDiag(env)).catch(() => null));
      /* a SimplyBook change a few minutes ago: Auto wrap-up looks again on the next 5-min tick (owner, 3 Nov: a quick fix was
         only picked up after a refresh); the 10-min ticks run it anyway */
      go((async () => { const na = await hb.kvGet('noiseAgain'); if (na && na.at && Date.now() >= na.at) { await hb.kvSet('noiseAgain', null); await noiseSync(env, na.days || [], 'recheck'); } })().catch(() => null));
      go((async () => { const ag = await hb.kvGet('autoAgain'); if (ag && Date.now() >= ag) { await hb.kvSet('autoAgain', 0); if (!ten) await autoRun(env, 'recheck'); } })());
      if (ten) {
        go((async () => { await autoRun(env, 'cron').catch(() => null); await msgOrphans(env, 'cron'); })());   /* one after the other (20 Nov) */ go(waitWarn(env)); go(holdSweep(env));
        go(ps4ResetRun(env).catch(() => null));   /* 17 Nov: PS4 reset after each guest session (same calendar read; kv ps4resetAuto) */
        { const t = sgDay(Date.now() - SHADOW_TILL * 60e3); go(noiseSync(env, [t, addDays(t, 1)], 'cron')); }   /* noise rule: tonight + tomorrow */
        go(widgetSnap(env, hb).catch(() => null));   /* phone widgets (20 Nov): a copy of the same two reads – no extra requests */
      }
      /* the other two timers missing? do their jobs here, as before the split */
      if (stale('side', 12 * 60e3)) { fb.push('side'); side(); }
      if (ten && stale('sweep', 25 * 60e3)) { fb.push('sweep'); sweep(); }
    }
    ctx.waitUntil(Promise.all(jobs).then(() => sbFlush(env)).catch(() => null));
    /* how many outside requests this run made (see NET), per lane: its last run, its biggest of the last 24 h, and any refused */
    ctx.waitUntil(Promise.all(jobs).then(async () => {
      const by = {}; for (const h in NET.by) { const d = NET.by[h] - (by0[h] || 0); if (d > 0) by[h] = d; }
      const run = { t: t0, mm, lane, n: NET.n - net0, by, ms: Date.now() - t0 }, fails = NET.fails.splice(0, NET.fails.length);
      if (fb.length) run.fb = fb;
      const c = (await hb.kvGet('cronNet')) || {}, big = (m) => (m && m.t > t0 - 86400e3 && m.n >= run.n ? m : run);
      const lanes = c.lanes || {}; lanes[lane] = { last: run, max: big((lanes[lane] || {}).max) };
      const fl = (c.fails || []).concat(fails).filter((x) => x.t > t0 - 3 * 86400e3).slice(-60);
      await hb.kvSet('cronNet', { last: run, max: big(c.max), fails: fl, limit: 50, lanes });
    }).catch(() => null));
  },
  async fetch(req, env0, ctx) { try { return await HANDLER.fetch0(req, env0, ctx); } finally { ctx.waitUntil(sbFlush(rawEnv(env0)).catch(() => null)); } },
  async fetch0(req, env0, ctx) {
    const u = new URL(req.url); sbWho = u.pathname.slice(0, 24);
    const env = envFor(env0, 'live');   /* default for anything not tied to a hold/order: live once the live key is in */
    try {
      if (req.method === 'OPTIONS') return J({});
      if (u.pathname === '/ph') return J([...(await holidays())].sort());
      if (u.pathname === '/w') return await widgetApi(env, u);   /* phone widgets (20 Nov) */
      /* one clock for everything (owner, 2 Nov): every TV and page sets its time from here, not from its own clock */
      if (u.pathname === '/time') { const t = Date.now(); return J({ t, sg: sgStr(t), today: sgDay(t), night: sgDay(t - SHADOW_TILL * 60e3) }); }
      /* control centre › Systems / Test bench: which mode the engine is in and what's switched on (yes/no only, never a secret) */
      /* booking switch (control centre › Systems): GET /mode for the booking page; POST {pass, pin, booking, by} to switch.
         Two separate secrets must both match (SWITCH_PASS + SWITCH_PIN, set in Cloudflare); 5 wrong tries locks it for 30 min. */
      if (u.pathname === '/mode') {
        const hb = book(env);
        if (req.method !== 'POST') return J(await hb.getMode());
        const f = await req.json().catch(() => ({}));
        if (!env0.SWITCH_PASS || !env0.SWITCH_PIN || /paste/.test(env0.SWITCH_PASS + env0.SWITCH_PIN)) return J({ error: 'The switch passwords aren’t set up in Cloudflare yet' }, 403);
        const ip = req.headers.get('cf-connecting-ip') || '?';
        if (!(await hb.lockOk('sw:' + ip)) || !(await hb.lockOk('sw:all'))) return J({ error: 'Locked for 30 minutes after too many wrong tries' }, 429);
        if (String(f.pass || '') !== env0.SWITCH_PASS || String(f.pin || '') !== env0.SWITCH_PIN) {
          await hb.lockFail('sw:' + ip); await hb.lockFail('sw:all');
          return J({ error: 'Password or PIN is wrong' }, 403);
        }
        const cur = await hb.getMode(), by = String(f.by || '').slice(0, 30), nm = Object.assign({}, cur, { t: Date.now(), by });
        if (f.booking !== undefined) { if (!['new', 'simplybook'].includes(f.booking)) return J({ error: 'booking must be new or simplybook' }, 400); nm.booking = f.booking; }
        if (f.pay !== undefined) return J({ error: 'Payments aren’t switched: guests always pay live, test tools always use the sandbox' }, 400);
        const m = await hb.setMode(nm);
        const said = (f.booking !== undefined && f.booking !== cur.booking ? (f.booking === 'simplybook' ? '🛟 Online booking switched to SAFE MODE (SimplyBook page)' : '✅ Online booking switched back to the NEW booking page') : '') +
'';
        if (said) await staffAlert(env, said + (by ? ' · by ' + by : '')).catch(() => null);
        return J(m);
      }
      if (u.pathname === '/status') {
        const st = { payments: liveReady(env0) ? 'live' : 'test', testCode: !!env0.TEST_CODE, dryRun: env.DRY_RUN === '1', simplybook: !!(env.SB_COMPANY && env.SB_USER && env.SB_PASS),
          sbSecret: !!env.SB_SECRET && !/paste/.test(env.SB_SECRET), kitchenBot: !!env.TG_BOT_TOKEN, staffAlerts: !!env.STAFF_CHAT, guestMessages: !!env.GM_STAFF,
          menuSheet: !!env.MENU_MAKE_K, tvKey: !!env.TV_KEY, pushAlerts: !!env.VAPID_JWK, liveKeys: liveReady(env0), switchSet: !!env0.SWITCH_PASS && !/paste/.test(env0.SWITCH_PASS + env0.SWITCH_PIN), booking: (await book(env).getMode()).booking, t: Date.now() };
        if (u.searchParams.get('deep')) {
          st.sbLogin = await admin(env, true).then(() => 'ok').catch((e) => 'failed: ' + String(e.message || e).slice(0, 80));
          st.sbPublic = await pub(env).then(() => 'ok').catch((e) => 'failed: ' + String(e.message || e).slice(0, 80));
          st.timerQueue = await book(env).qList().then((l) => l.length).catch(() => null);
          st.follow = await book(env).fStat().catch((e) => ({ error: String(e.message || e).slice(0, 80) }));
          if (st.follow && st.follow.links) { const fd = await book(env).follow(true).catch((e) => ({ error: String(e.message || e).slice(0, 80) })); st.follow.check = { seen: fd.seen && fd.seen.n, error: fd.error, would: (fd.acts || []).map((x) => x.a + (x.room ? ' ' + x.room : '')) }; if (u.searchParams.get('deep') === '2') st.follow.check.sb = fd.seen; }   /* messages follow their booking (no codes here) */
        }
        return J(st);
      }
      if (u.pathname === '/day') return J(await dayBoard(env, u.searchParams.get('date')));
      if (u.pathname === '/quote' && req.method === 'POST') { const b = await req.json(); const q = await quote(env, b); q.free = await isFree(env, q); return J(q); }
      if (u.pathname === '/checkout' && req.method === 'POST') return J(await checkout(env, await req.json(), u.origin));
      if (u.pathname === '/agree' && req.method === 'POST') { const { ref } = await req.json(); return J({ ok: await book(env).agree(String(ref || '').replace(/[^A-Z0-9]/g, '')) }); }
      if (u.pathname === '/release' && req.method === 'POST') { const { ref, why } = await req.json(); const r = await safeRelease(env, String(ref || '').replace(/[^A-Z0-9]/g, ''), ['payback', 'cancel', 'timeout'].includes(why) ? why : 'left'); return J(r); }
      /* guest rescheduling (owner, 12 Nov): the page (round2sg-home move/index.html), its rules (the engine's own gLogic) and API */
      if (u.pathname === '/move/logic.js') return new Response('/* Round2 rescheduling rules – the same code the engine charges with */\n' + gLogic.toString(), { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
      /* booking feedback (Karen 30 Nov, owner chose the control centre): one answer per booking ref – {ref, room, v 1 hard / 2 okay /
         3 easy, t optional text ≤500}; a later call for the same ref may only add the text once. 2 DO calls per answer. */
      if (u.pathname === '/move/fb' && req.method === 'POST') {
        const b = await req.json().catch(() => ({})), ref = String(b.ref || '').replace(/[^A-Z0-9]/g, '').slice(0, 14), v = +b.v;
        if (!ref || ![1, 2, 3].includes(v)) return J({ error: 'bad' }, 400);
        const rooms = Object.values(ROOMS).map((r) => r[0]), room = rooms.includes(String(b.room)) ? String(b.room) : '';
        const t = String(b.t || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 500), hb = book(env), L = (await hb.kvGet('fb').catch(() => null)) || [];
        const old = L.find((x) => x.ref === ref);
        if (old) { if (t && !old.t) { old.t = t; await hb.kvSet('fb', L); } return J({ ok: true, kept: true }); }
        L.unshift({ ref, room, v, t, at: Date.now() }); await hb.kvSet('fb', L.slice(0, 400)); return J({ ok: true });
      }
      if (u.pathname === '/move/api') { const f = req.method === 'POST' ? await req.json().catch(() => ({})) : Object.fromEntries(u.searchParams); try { return J(await gApi(env, f, u.origin)); } catch (e) { return J({ error: 'Something went wrong – try again, or WhatsApp us.', detail: String(e.message || e).slice(0, 160) }); } }
      if (u.pathname === '/move' || u.pathname === '/move/') {
        const c = caches.default, key = new Request('https://r2-cache/move-page'), hit = await c.match(key);
        if (hit) return new Response(hit.body, hit);
        const r = await fetch('https://raw.githubusercontent.com/donttelldadyet-prog/round2sg-home/main/move/index.html', { cf: { cacheTtl: 60 } });
        if (!r.ok) return H(PAGE('<h1>Reschedule</h1><p>This page didn’t load – try again in a minute, or <a href="https://wa.me/6591625767">WhatsApp us</a>.</p>'));
        const out = new Response(await r.text(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60', 'access-control-allow-origin': '*' } });
        ctx.waitUntil(c.put(key, out.clone()));
        return out;
      }
      if (u.pathname === '/move/hitpay' && req.method === 'POST') {   /* a staff move paid by PayNow QR or link */
        const raw = await req.text(), sig = req.headers.get('Hitpay-Signature') || '';
        if ((await hmacHex(envFor(env, 'live').HITPAY_SALT, raw)) !== sig && (await hmacHex(envFor(env, 'test').HITPAY_SALT, raw)) !== sig) return J({ error: 'bad signature' }, 401);
        const p = JSON.parse(raw), ref = String(p.reference_number || '').replace(/[QLG]$/, '');
        if (p.status === 'completed' && /^MV[A-Z0-9]{8}$/.test(ref)) return J(await mvComplete(env, ref, 'webhook'));
        return J({ ignored: p.status });
      }
      if (u.pathname === '/hitpay' && req.method === 'POST') {
        const raw = await req.text(), sig = req.headers.get('Hitpay-Signature') || '';
        if ((await hmacHex(envFor(env, 'live').HITPAY_SALT, raw)) !== sig && (await hmacHex(envFor(env, 'test').HITPAY_SALT, raw)) !== sig) return J({ error: 'bad signature' }, 401);
        const p = JSON.parse(raw);
        if (p.status === 'completed' && p.reference_number) return J(await finalize(env, p.reference_number, 'webhook'));
        return J({ ignored: p.status });
      }
      if (u.pathname === '/done') {
        const ref = (u.searchParams.get('ref') || '').replace(/[^A-Z0-9]/g, '');
        const h = await book(env).get(ref); if (!h) return H(PAGE('<h1>Booking not found</h1>'));
        if (h.status === 'cancelled') return H(PAGE('<h1>This booking was cancelled</h1><p>It’s no longer in our calendar. If that’s not right, message us on <a href="https://wa.me/6591625767">WhatsApp</a>.</p>'));
        if (h.status !== 'paid' && h.status !== 'booking') {
          const pp = await hpPaid(env, h);
          if (!pp.paid) {
            /* PayNow can take a while to confirm at HitPay: keep checking for ~2 minutes before giving the time up */
            const n = Math.max(0, Math.min(99, +u.searchParams.get('n') || 0));
            if (h.status === 'pending' && n < 40) return H(PAGE(`<h1>Checking your payment…</h1><p>PayNow can take a few seconds to confirm. This page checks again by itself – please keep it open and <b>don’t pay again</b>.</p><meta http-equiv="refresh" content="3;url=/done?ref=${ref}&n=${n + 1}">`));
            const r = h.status === 'pending' ? await safeRelease(env, ref, 'payback') : h.status === 'released' && pp.err && !pp.none ? { unknown: true } : { released: true };
            if (r.unknown && pp.inflight) return H(PAGE(`<h1>Your payment is going through…</h1><p>The bank is still confirming it. This page checks again by itself – please keep it open and <b>don’t pay again</b>. Ref <b>${esc(ref)}</b>.</p><meta http-equiv="refresh" content="5;url=/done?ref=${ref}&n=${n + 1}">`));
            if (r.unknown) return H(PAGE(`<h1>Checking your payment…</h1><p>We can’t reach the payment service right now. If you paid, you’re covered – we’ll confirm by email or WhatsApp. Please <b>don’t pay again</b>. Ref <b>${esc(ref)}</b>.</p><meta http-equiv="refresh" content="10;url=/done?ref=${ref}&n=${n + 1}">`));
            if (!r.paid && r.released) return Response.redirect((h.data.ret || u.origin + '/test') + '?released=1', 302);   /* paid/booking in the meantime → on to the booking below (review 5 Nov) */
          }
        }
        const f = await finalize(env, ref, 'redirect');
        const q = f.h.q;
        /* one booking page everywhere (owner, 12 Nov): a real booking goes to the 4-button page; test runs that never reach SimplyBook keep this one */
        if (f.ok && f.h.done && (f.h.done.bookingId || f.h.done.dryRun) && !u.searchParams.has('classic')) return Response.redirect(u.origin + '/move?ref=' + ref + (Date.now() - (+f.h.done.at || 0) < 30 * 60e3 && !(f.h.moves || []).length ? '&new=1' : ''), 302);
        if (f.ok) return H(bookedPage(env, ref, f.h, u.origin));
        return H(PAGE(f.ok ? `<h1>You're booked 🎉</h1><p><b>${esc(q.room)}</b>, ${esc(q.date)}, ${esc(q.time)}–${esc(q.end)} (${q.hours}h) · $${q.total.toFixed(2)} paid.</p><p>Ref ${esc(ref)}${f.h.done && f.h.done.dryRun ? ' · <span class="tag">TEST – not put in calendar</span>' : ''}</p><p>A confirmation email is on its way.</p>${f.h.done && f.h.done.tv && f.h.done.tv.code ? `<p>Your message pops up on the TV ${f.h.msg.after ? f.h.msg.after + ' minutes after you start' : 'when you start'}. Want to change it? <a style="color:#F2C21B" href="https://cue.round2.sg/${esc(f.h.done.tv.code)}">cue.round2.sg/${esc(f.h.done.tv.code)}</a></p>` : ''}${f.h.ret ? `<a class="btn" href="${esc(f.h.ret)}">Back to Round2</a>` : ''}<script>try{sessionStorage.clear()}catch(e){}</script>`
          : f.pending ? `<h1>Confirming your booking…</h1><p>Your payment came through. We’re putting the booking into our calendar – this page refreshes by itself.</p><meta http-equiv="refresh" content="4">`
          : `<h1>Payment received</h1><p>We couldn’t confirm your booking automatically, so our team has been alerted and will WhatsApp you on <b>${esc(f.h.phone || '')}</b> shortly to sort it out.</p><p>Please keep this reference: <b>${esc(ref)}</b>. Questions? <a href="https://wa.me/6591625767">WhatsApp us</a>.</p>`));
      }
      /* the receipt line in SimplyBook's confirmation email: /r/<booking code> → that booking's receipt */
      if (u.pathname.startsWith('/r/')) {
        const code = u.pathname.slice(3).replace(/[^a-z0-9]/gi, '').slice(0, 20), r = code ? await book(env).byCode(code) : null;
        if (r) return Response.redirect(u.origin + '/receipt?ref=' + r.ref, 302);
        return H(PAGE(`<h1>Receipt</h1><p>This booking was paid with us directly, so its receipt is with our team. Message us on WhatsApp and we’ll send it.</p><a class="btn" href="https://wa.me/6591625767?text=${encodeURIComponent('Hi Round2, could I have the receipt for my booking ' + code + '?')}" target="_top">WhatsApp us</a>`));
      }
      /* SimplyBook's confirmation email links here with its booking code → that booking's page (see it, add/change the TV message) */
      if (u.pathname.startsWith('/c/')) return await notePage(env, u);   /* a note's confirmation page (16 Nov) */
      if (u.pathname.startsWith('/b/')) {
        const code = u.pathname.slice(3).replace(/[^a-z0-9]/gi, '').slice(0, 20), r = code ? await book(env).byCode(code) : null;
        if (r) return Response.redirect(u.origin + '/move?ref=' + r.ref, 302);   /* the 4-button booking page (owner, 12 Nov) */
        return H(PAGE(`<h1>Your booking</h1><p>We can’t show this booking here. For anything about it – its details, a change, or a message on the big screen in your Round2 room – message us on WhatsApp and we’ll sort it out.</p><a class="btn" href="https://wa.me/6591625767?text=${encodeURIComponent('Hi Round2, about my booking ' + code)}">WhatsApp us</a>`));
      }
      /* "Find my booking": email + mobile → the confirmation page again (to see it or add/change the TV message) */
      if (u.pathname === '/find') {
        const form = (err, em = '') => H(PAGE(`<h1>View your booking</h1><p>Enter the email and mobile number you booked with to see your booking and add or change your TV message.</p>
<form method="post"><label>Email</label><input name="email" type="email" required value="${esc(em)}"><label>Mobile</label><input name="phone" type="tel" required placeholder="8123 4567"><button>Show my booking</button></form>${err ? `<p class="err">${err}</p>` : ''}
<p style="font-size:14px;margin-top:18px">Booked with us on WhatsApp? Open the booking link we sent you – or enter the email and mobile you gave us. No link, or a late-night session? Message us on <a href="https://wa.me/6591625767">WhatsApp</a>.</p>`));
        if (req.method !== 'POST') return form();
        const f = new URLSearchParams(await req.text()), em = String(f.get('email') || '').trim().toLowerCase(), p8 = String(f.get('phone') || '').replace(/\D/g, '').slice(-8);
        if (!em || p8.length < 8) return form('Please enter your email and full mobile number.', em);
        const hb = book(env);
        if (!(await hb.gmRate('find:' + (req.headers.get('cf-connecting-ip') || '?'), 10))) return form('Too many tries. Please wait 10 minutes, or WhatsApp us.', em);
        const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
        let list = await hb.find(em, p8, today);
        const bids = list.map((r) => r.bid).filter((x) => x && x !== 'null');
        if (bids.length) {
          try {
            const a = await admin(env), to = list.reduce((m, r) => (r.date > m ? r.date : m), today);
            const gone = new Set(Object.values((await a('getBookings', [{ booking_type: 'cancelled', date_from: today, date_to: to }])) || {}).map((b) => String(b.id)));
            for (const b of bids) if (gone.has(b)) await hb.cancelBid(b);
            list = list.filter((r) => !gone.has(r.bid));
          } catch (e) {}
        }
        if (!list.length) return form('We couldn’t find an upcoming online booking with that email and mobile. Check for typos, or WhatsApp us.', em);
        if (list.length === 1) return Response.redirect(u.origin + '/move?ref=' + list[0].ref, 303);
        const rows = [];
        for (const r of list) { const h = await hb.get(r.ref), q = h.data.q; rows.push(`<a class="btn ghost" style="margin-top:10px" href="/move?ref=${r.ref}">${esc(q.unit === 11 ? 'Maximillion' : q.room)} · ${esc(q.date)} · ${esc(q.time)}</a>`); }
        return H(PAGE(`<h1>Your bookings</h1><p>Pick one:</p>${rows.join('')}`));
      }
      /* "Add a message for the TV" on the confirmation page: make the guest-message link only when it's wanted */
      /* the payment receipt (owner, 11 Nov: guests got the booking email but no receipt) – from HitPay's own record */
      if (u.pathname === '/receipt') {
        const ref = (u.searchParams.get('ref') || '').replace(/[^A-Z0-9]/g, ''), h = ref ? await book(env).get(ref) : null;
        if (!h || h.status !== 'paid' || !h.pr) return H(PAGE('<h1>Receipt not found</h1><p>WhatsApp us on +65 9162 5767 and we’ll send it.</p>'));
        return H(await receiptPage(env, ref, h));
      }
      if (u.pathname === '/done/message') {
        const ref = (u.searchParams.get('ref') || '').replace(/[^A-Z0-9]/g, ''), hb = book(env), h = ref ? await hb.get(ref) : null;
        if (!h || h.status !== 'paid' || !h.data.done || h.data.done.problem) return H(PAGE('<h1>Booking not found</h1>'));
        let tv = h.data.done.tv;
        if (!tv || !tv.code) {
          const q = h.data.q, start = Date.UTC(+q.date.slice(0, 4), +q.date.slice(5, 7) - 1, +q.date.slice(8, 10), +q.time.slice(0, 2), +q.time.slice(3, 5)) - 8 * 3600e3;
          const r = await gmFwd(env, { action: 'create', staff: env.GM_STAFF, room: GM_ROOM[q.unit], start, label: 'Online · ' + h.data.name.slice(0, 30) }).then((x) => JSON.parse(x)).catch(() => ({}));
          if (!r.code) return H(PAGE('<h1>Couldn’t open the message page</h1><p>Please try again in a minute, or WhatsApp us on +65 9162 5767.</p>'));
          tv = { code: r.code }; await hb.setTv(ref, tv); await hb.gmDrop('__LIST__'); await hb.lSet(r.code, GM_ROOM[q.unit], start, start + 3 * 3600e3, h.data.done.bookingId).catch(() => null);
        }
        return Response.redirect('https://cue.round2.sg/' + tv.code, 302);
      }
      if (u.pathname === '/m' || u.pathname === '/m/') return H(u.searchParams.get('v') === '1' ? memPage(u, await memDesign(u)) : u.searchParams.get('v') === '2' ? memPage2(u, await memDesign2(u)) : memPage3(u, await memDesign3(u)));   /* 27 Nov 1:30am (owner: "use my gf latest design for member save … make it live"): v3 = Karen's welcome flow; ?v=2 / ?v=1 = the older pages (fallback) */   /* 24 Nov 5:21pm (owner: "ok release them live"): the new member page for every room; ?v=1 = the old page (fallback) */   /* 19 Nov: member join / log in (phone + PIN) */
      if (u.pathname === '/m/api' && req.method === 'POST') return await memApi(env, req);
      if (u.pathname === '/ps4/tileart') return await ps4TileArt(env, u);   /* 20 Nov: the tile's room character */
      if (u.pathname === '/m/themes') return await memThemes(u);   /* 29 Nov: PS4 themes a player can pick in this room */
      if (u.pathname === '/m/av/list') { const L = await memAvIndex(env); return new Response(JSON.stringify(L), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' } }); }   /* 20 Nov: Lapy's avatars */
      { const am = u.pathname.match(/^\/m\/av\/(\d{4})\.png$/); if (am) return await memAvPng(env, am[1]); }
      if (u.pathname === '/ps4/in' && req.method === 'POST') return await ps4In(env, req);
      if (u.pathname === '/ps4/resetok' && req.method === 'POST') return await ps4ResetOk(env, req);   /* 17 Nov: last check before a reset */   /* room PS4 check-ins (13 Nov) */
      if (u.pathname === '/ps4/games') return await ps4Games(env);
      if (u.pathname === '/ps4/tile') return await ps4Tile(env, u);   /* 19 Nov: the Round2 PS4 tile's status */
      if (u.pathname === '/ps4/tilecfg') return J(await ps4TileCfg(u.searchParams.get('design') || 'main'));   /* 24 Nov: the tile's words + timings from design/tile.json */
      if (u.pathname === '/ps4/tileinfo') return await ps4TileInfo(env, req);   /* helper 1.1.87: newest tile version */
      if (u.pathname === '/ps4/tilepkg' && req.method === 'POST') return await ps4TilePkg(env, req);
      if (u.pathname === '/ps4/prx') return await ps4Prx(env, req, u);
      if (u.pathname === '/ps4/theme') return await ps4Theme(env, req, u);
      if (u.pathname === '/ps4/memtheme' && req.method === 'POST') return await ps4MemTheme(env, req);   /* helper 1.1.163: a player's own theme (29 Nov) */   /* helper 1.1.162: member theme packages (29 Nov) */   /* helper 1.1.109: Round2 system-menu add-ons */   /* helper 1.1.87: the tile .pkg */
      if (u.pathname === '/ps4/cmd' && req.method === 'POST') return await ps4Cmd(env, req);   /* helper: waiting command? (every minute) */
      if (u.pathname === '/ps4/alive' && req.method === 'POST') return await ps4Alive(env, req);   /* helper 1.1.112: on, but busy (only while busy, ≤1/min) */
      if (u.pathname === '/ps4/done' && req.method === 'POST') return await ps4Done(env, req);
      if (u.pathname === '/ps4/app' && req.method === 'POST') return await ps4App(env, req);
      if (u.pathname === '/ps4/plugin' && req.method === 'POST') return await ps4Plugin(env, req);
      if (u.pathname === '/ps4/dnsini' && req.method === 'POST') return await ps4DnsIni(env, req);   /* helper 1.1.16: blocker settings for its dns job */
      if (u.pathname === '/ps4/sput' && req.method === 'POST') return await ps4SPut(env, req, u);   /* helper: one piece of a save backup (1.1.4) */
      if (u.pathname === '/ps4/sgetm' && req.method === 'POST') return await ps4SGetM(env, req);   /* helper 1.1.81: many pieces at once */
      if (u.pathname === '/ps4/sget' && req.method === 'GET') return await ps4SGet(env, req, u);   /* helper: a piece back, to restore */   /* helper: download the newest version */   /* helper: command result */
      if (u.pathname === '/gm' && req.method === 'POST') return await gm(env, req);
      if (u.pathname === '/gh' && req.method === 'POST') return await ghProxy(env, req);
      if (u.pathname.startsWith('/push/')) return await pushApi(env, req, u.pathname);
      /* SimplyBook's callback (Custom features › API › callback URL) = /sb/notify/<SB_NOTIFY_KEY>. Passed on unchanged to
         Make's mirror-rooms scenario (secret MIRROR_HOOK_URL), then: cancelled → off "View your booking"; any change →
         guest messages follow at once. The key keeps strangers from triggering Make. */
      if (u.pathname.startsWith('/sb/notify/') && req.method === 'POST') {
        if (!env.SB_NOTIFY_KEY || u.pathname.slice(11) !== env.SB_NOTIFY_KEY) return J({ error: 'no' }, 404);
        const raw = await req.text(), ct = req.headers.get('content-type') || 'application/json';
        let j = {}; try { j = JSON.parse(raw); } catch (e) { j = Object.fromEntries(new URLSearchParams(raw)); }
        const bid = String(j.booking_id || '').replace(/\D/g, ''), type = String(j.notification_type || '');
        const mirE = (await book(env).getMode()).mirror === 'engine';   /* Vale ↔ Atlas: the engine (owner, 11 Nov) or still Make */
        if (!mirE && env.MIRROR_HOOK_URL) ctx.waitUntil(fetch(env.MIRROR_HOOK_URL, { method: 'POST', headers: { 'content-type': ct }, body: raw }).catch(() => null));
        if (mirE && bid) ctx.waitUntil(mirrorOnSb(env, bid, type).catch((e) => console.log('[mirror] ' + String(e.message || e).slice(0, 160))));
        ctx.waitUntil(book(env).kvSet('gapc', {}).catch(() => null)); ctx.waitUntil(book(env).kvSet('gcal', null).catch(() => null));   /* the booking board asks SimplyBook afresh */
        if (bid) ctx.waitUntil(book(env).onSb(bid, type).catch(() => null));
        if (bid) ctx.waitUntil(bookingPush(env, bid, type).catch(() => null));   /* staff phones: New booking / changed / cancelled */
        if (bid) ctx.waitUntil(paidLengthCheck(env, bid, type).catch(() => null));   /* an online booking cut shorter than paid */
        if (bid) ctx.waitUntil(noiseOnSb(env, bid, type).catch((e) => console.log('[noise] ' + String(e.message || e).slice(0, 160))));   /* noise rule: Max/Atlas 4+ → Bella, Bella 4 → Atlas */
        ctx.waitUntil(book(env).kvSet('autoAgain', Date.now() + 2 * 60e3).catch(() => null));   /* look again in ~2–5 min (a quick second edit) */
        /* auto end messages follow straight away, THEN a cancelled booking's other wrap-up messages go – never at the same time
           (20 Nov: reanne moved Bella → Max; the sweep cancelled the wrap the auto run had just moved to Max) */
        ctx.waitUntil((async () => { await autoRun(env, 'simplybook ' + type).catch(() => null); await msgOrphans(env, 'simplybook ' + type).catch(() => null); })());
        await book(env).gmDrop('__LIST__').catch(() => null);
        return J({ ok: true });
      }
      if (u.pathname === '/menu/checkout' && req.method === 'POST') return await menuCheckout(env, req, u.origin);
      if ((u.pathname === '/menu/hitpay' || u.pathname === '/menu/return') && req.method === 'POST') {
        const f = new URLSearchParams(await req.text()), ref = String(f.get('reference_number') || f.get('order') || '').replace(/[^A-Za-z0-9-]/g, '');
        return J(ref ? await menuPaid(env, ref) : { ok: false });
      }
      /* HitPay's per-payment webhook: never trusted – the payment is checked with HitPay before booking */
      if (u.pathname === '/booking/hitpay' && req.method === 'POST') {
        const ref = String(new URLSearchParams(await req.text()).get('reference_number') || '').replace(/[^A-Z0-9]/g, '');
        const h = ref ? await book(env).get(ref) : null; if (!h || !h.pr) return J({ ok: false });
        const pr = await hitpay(envFor(env, h.data.pay), 'GET', '/payment-requests/' + h.pr).catch(() => ({}));
        if (pr.status !== 'completed') return J({ ok: false, status: pr.status || '?' });
        const f = await finalize(env, ref, 'webhook'); return J({ ok: f.ok });
      }
      if (u.pathname === '/test') return !liveReady(env0) ? H(testForm()) : J({ error: 'test page is off while payments are live' }, 404);
      if (u.pathname === '/selftest') { const a = await admin(env, true); const units = await a('getUnitList', []); return J({ sbLogin: true, rooms: Object.values(units).map((x) => x.name), dryRun: env.DRY_RUN === '1' }); }
      return J({ ok: true, svc: 'round2-book' });
    } catch (e) { return J({ error: String(e.message || e) }, 400); }
  },
};
export default HANDLER;
