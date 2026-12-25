// Show Up 게이트 알림 서버 (Cloudflare Worker, 의존성 없음)
//
// 하는 일
//   - 웹앱이 등록한 ICN 출발 편을 보관한다 (KV).
//   - 5분마다(cron) STD − 3:30이 된 편의 출발 게이트를 인천공항 API로 조회해 휴대폰에 Web Push를 보낸다.
//   - 그 뒤 STD − 0:30까지 10분마다 다시 확인해, 게이트가 새로 배정되거나 바뀌면 한 번 더 보낸다.
//
// 필요한 설정 (Cloudflare 대시보드 > Worker > Settings)
//   - KV 바인딩:   SHOWUP_KV
//   - Secret:      API_KEY   (공공데이터포털 일반 인증키, Decoding 키)
//   - Cron:        */5 * * * *
//   - (선택) Variable: API_URL      인천공항 출발편 API 주소 (기본: 여객기 운항 현황 상세 조회 서비스 출발편)
//   - (선택) Variable: ALLOW_ORIGIN 웹앱 주소 (기본 https://boeing00.github.io)
//   - (선택) Variable: CONTACT      VAPID 연락처 (기본 mailto:moonsikyim@gmail.com)
//
// VAPID 키는 처음 호출될 때 서버가 스스로 만들어 KV에 저장한다 (설정할 것 없음).

const DEFAULT_API_URL = 'https://apis.data.go.kr/B551177/StatusOfPassengerFlightsDeOdp/getPassengerDeparturesDeOdp';
const LEAD_MIN = 210;          // 첫 알림: STD − 3:30
const FOLLOW_UNTIL_MIN = 30;   // 게이트 변경 확인: STD − 0:30까지
const RECHECK_MIN = 10;        // 변경 확인 간격
const KEEP_AFTER_MIN = 60;     // STD 지난 뒤 이 시간이 지나면 기록 삭제
const TERMINALS = { P01: 'T1', P02: 'T1 탑승동', P03: 'T2' };

// ------------------------------------------------------------------ helpers
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const sha = async s => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s))).slice(0, 24);
const p2 = n => String(n).padStart(2, '0');
// KST wall clock "YYYY-MM-DDTHH:MM" <-> UTC ms
const kstToUtc = s => { const [d, t] = s.split('T'); const [y, m, dd] = d.split('-').map(Number); const [h, mi] = t.split(':').map(Number); return Date.UTC(y, m - 1, dd, h - 9, mi); };
const utcToKst = ms => { const d = new Date(ms + 9 * 3600e3); return { ymd: `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}`, hm: `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` }; };

function cors(env, req) {
  const allow = (env.ALLOW_ORIGIN || 'https://boeing00.github.io').split(',').map(s => s.trim());
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': allow.includes(o) ? o : allow[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
const json = (h, data, status = 200) => new Response(JSON.stringify(data, null, 1), { status, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8' } });

// ------------------------------------------------------------------ VAPID keys (made once, kept in KV)
async function vapid(env) {
  let v = await env.SHOWUP_KV.get('vapid', 'json');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
    await env.SHOWUP_KV.put('vapid', JSON.stringify(v));
  }
  return v;
}

async function vapidAuth(env, endpoint) {
  const v = await vapid(env);
  const key = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.CONTACT || 'mailto:moonsikyim@gmail.com',
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}

// ------------------------------------------------------------------ Web Push payload encryption (RFC 8291, aes128gcm)
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encryptPayload(sub, text) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);   // record size 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function sendPush(env, sub, msg) {
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: '3600', Urgency: 'high',
    },
    body: await encryptPayload(sub, JSON.stringify(msg)),
  });
  return res.status;   // 201 ok; 404/410 = subscription gone
}

// ------------------------------------------------------------------ Incheon Airport API
function items(data) {
  const it = data?.response?.body?.items;
  const list = Array.isArray(it) ? it : Array.isArray(it?.item) ? it.item : it?.item ? [it.item] : [];
  return list;
}
const pick = (o, re) => { for (const k of Object.keys(o)) if (re.test(k)) return o[k]; return undefined; };

// 인천국제공항공사_여객기 운항 현황 상세 조회 서비스 (출발편). ymd = 출발 예정일 YYYYMMDD (KST)
async function callApi(env, flightNo, ymd, tries = 3) {
  const u = new URL(env.API_URL || DEFAULT_API_URL);
  if (ymd) { u.searchParams.set('searchday', ymd); u.searchParams.set('from_time', '0000'); u.searchParams.set('to_time', '2400'); }
  u.searchParams.set('inqtimechcd', 'S');   // 예정시간 기준
  u.searchParams.set('lang', 'K');
  u.searchParams.set('serviceKey', /%[0-9A-F]{2}/i.test(env.API_KEY) ? decodeURIComponent(env.API_KEY.trim()) : env.API_KEY.trim());
  u.searchParams.set('type', 'json');
  u.searchParams.set('numOfRows', '50');
  u.searchParams.set('pageNo', '1');
  u.searchParams.set('flight_id', flightNo);
  // data.go.kr sometimes doesn't answer Cloudflare (522 after ~20 s): give up after 8 s and try again, up to 3 times
  let last = { status: 0, data: null, text: '' };
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(u, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      const text = await res.text();
      let data = null; try { data = JSON.parse(text); } catch {}
      last = { status: res.status, data, text, attempt };
      if (res.status === 200 && data) return last;
      if (res.status < 500 && res.status !== 429) return last;   // a real answer (bad key etc.): no point retrying
    } catch (e) { last = { status: 0, data: null, text: `fetch failed: ${e?.name || ''} ${e?.message || e}`, attempt }; }
    if (attempt < tries) await new Promise(r => setTimeout(r, 1500));
  }
  return last;
}

// returns { found, gate, terminal, status, estimated } for the flight leaving at stdUtc
async function lookupFlight(env, flightNo, stdUtc, cache) {
  const want = utcToKst(stdUtc), wantStamp = want.ymd + want.hm.replace(':', '');
  const ck = flightNo + want.ymd;
  if (!cache.has(ck)) cache.set(ck, callApi(env, flightNo, want.ymd)
    .then(r => r.status === 200 && r.data ? { list: items(r.data) } : { err: `API ${r.status} ${r.text.slice(0, 120)}` })
    .catch(e => ({ err: `API fetch ${String(e?.message || e)}` })));
  const res = await cache.get(ck);
  if (res.err) return { error: res.err };
  const list = res.list;
  const norm = s => String(s || '').toUpperCase().replace(/\s/g, '');
  const cands = list.filter(x => norm(pick(x, /^flight_?id$/i)) === norm(flightNo));
  const f = cands.find(x => String(pick(x, /^schedule_?date_?time$/i) || '').startsWith(wantStamp))
         || cands.find(x => String(pick(x, /^schedule_?date_?time$/i) || '').startsWith(want.ymd))
         || (cands.length === 1 ? cands[0] : null);
  if (!f) return { found: false };
  const gate = String(pick(f, /^gate_?number$/i) ?? pick(f, /gate/i) ?? '').trim();
  const term = String(pick(f, /^terminal_?id$/i) ?? pick(f, /terminal/i) ?? '').trim();
  return {
    found: true, gate,
    terminal: TERMINALS[term] || term,
    status: String(pick(f, /^remark$/i) ?? '').trim(),
    estimated: String(pick(f, /^estimated_?date_?time$/i) ?? '').trim(),
  };
}

// Gates the same flight used on the last 3 days (the API keeps D-3), newest first: ['12/26 250', ...]. Never throws.
async function recentGates(env, flightNo, stdUtc) {
  const norm = x => String(x || '').toUpperCase().replace(/\s/g, '');
  const days = [1, 2, 3].map(n => utcToKst(stdUtc - n * 864e5).ymd);
  const got = await Promise.all(days.map(async ymd => {
    try {
      const r = await callApi(env, flightNo, ymd, 1);
      const f = items(r.data).find(x => norm(pick(x, /^flight_?id$/i)) === norm(flightNo)
        && String(pick(x, /^schedule_?date_?time$/i) || '').startsWith(ymd));
      const g = f ? String(pick(f, /^gate_?number$/i) ?? '').trim() : '';
      return g ? `${ymd.slice(4, 6)}/${ymd.slice(6)} ${g}` : '';
    } catch { return ''; }
  }));
  return got.filter(Boolean);
}

// ------------------------------------------------------------------ event log (KV log:YYYY-MM-DD, kept 14 days; view only in the Cloudflare dashboard: KV > showup)
async function logEvent(env, ev) {
  const t = utcToKst(Date.now()), rec = { at: `${t.ymd.slice(4, 6)}/${t.ymd.slice(6)} ${t.hm}`, ...ev };
  console.log('showup', JSON.stringify(rec));
  try {
    const key = `log:${t.ymd}`, list = (await env.SHOWUP_KV.get(key, 'json')) || [];
    list.push(rec);
    await env.SHOWUP_KV.put(key, JSON.stringify(list.slice(-300)), { expirationTtl: 14 * 86400 });
  } catch (e) { console.log('showup log failed', String(e)); }
}

// ------------------------------------------------------------------ messages
function message(fl, info, kind) {
  const std = utcToKst(kstToUtc(fl.std)).hm;
  const route = `${fl.no} ICN→${fl.arr || ''}`.trim();
  const est = info.estimated && info.estimated.length >= 12 ? `${info.estimated.slice(8, 10)}:${info.estimated.slice(10, 12)}` : '';
  const delay = est && est !== std ? ` · 변경 ${est}` : '';
  const term = info.terminal ? ` (${info.terminal})` : '';
  if (/결항|CANCEL/i.test(info.status)) return { title: `${route} 결항 표시`, body: `인천공항 운항정보에 '${info.status}'로 나옵니다. STD ${std}` };
  if (info.gate) {
    const title = kind === 'change' ? `${route} 게이트 변경 ${fl.gate} → ${info.gate}${term}`
      : kind === 'assigned' ? `${route} 게이트 배정 ${info.gate}${term}` : `${route} 게이트 ${info.gate}${term}`;
    return { title, body: `STD ${std}${delay}${info.status ? ' · ' + info.status : ''}` };
  }
  const recent = info.recent?.length ? `\n최근 게이트(참고): ${info.recent.join(' · ')}` : '';
  return { title: `${route} 게이트 미배정`, body: `STD ${std}${delay} · 배정되면 다시 알려드립니다.${recent}` };
}

// ------------------------------------------------------------------ scheduled job
const ok = st => typeof st === 'number' && st >= 200 && st < 300;
async function runCron(env) {
  const now = Date.now(), cache = new Map();
  let cursor;
  do {
    const page = await env.SHOWUP_KV.list({ prefix: 'sub:', cursor });
    cursor = page.list_complete ? null : page.cursor;
    for (const { name } of page.keys) {
      const rec = await env.SHOWUP_KV.get(name, 'json'); if (!rec) continue;
      let changed = false, gone = false;
      for (const fl of rec.flights) {
        const std = kstToUtc(fl.std), first = std - LEAD_MIN * 60e3, until = std - FOLLOW_UNTIL_MIN * 60e3;
        if (now < first - 2 * 60e3 || now > until || fl.done) continue;
        if (fl.sent && now - (fl.checked || 0) < (RECHECK_MIN - 1) * 60e3) continue;
        let info;
        try { info = await lookupFlight(env, fl.no, std, cache); } catch (e) { info = { error: String(e?.message || e) }; }
        fl.checked = now; changed = true;
        if (info.error) { await logEvent(env, { flight: fl.no, std: fl.std, event: 'api-error', detail: info.error }); continue; }
        if (!info.found) {
          if (!fl.sent) {
            const st = await sendPush(env, rec.sub, { title: `${fl.no} ICN→${fl.arr || ''} 운항정보 없음`, body: `인천공항 운항정보에서 이 편을 찾지 못했습니다. STD ${fl.std.slice(11)}`, tag: fl.key }).catch(e => `error ${e?.message || e}`);
            await logEvent(env, { flight: fl.no, std: fl.std, event: 'not-found', push: st, device: name.slice(4, 10) });
            if (st === 404 || st === 410) gone = true;
            else if (ok(st)) { fl.sent = true; fl.gate = ''; } }   // failed sends are retried on the next run
          continue;
        }
        const kind = !fl.sent ? 'first' : (info.gate && info.gate !== fl.gate) ? (fl.gate ? 'change' : 'assigned') : null;
        const cancelled = /결항|CANCEL/i.test(info.status);
        if (kind || (cancelled && !fl.cancelled)) {
          if (!info.gate && !cancelled) info.recent = await recentGates(env, fl.no, std);
          const st = await sendPush(env, rec.sub, { ...message(fl, info, kind), tag: fl.key }).catch(e => `error ${e?.message || e}`);
          await logEvent(env, { flight: fl.no, std: fl.std, event: cancelled ? 'cancelled' : kind, gate: info.gate, push: st, device: name.slice(4, 10) });
          if (st === 404 || st === 410) gone = true;
          else if (ok(st)) { fl.sent = true; fl.gate = info.gate; if (cancelled) { fl.cancelled = true; fl.done = true; } }
        }
      }
      // drop finished flights
      const before = rec.flights.length;
      rec.flights = rec.flights.filter(fl => kstToUtc(fl.std) + KEEP_AFTER_MIN * 60e3 > now);
      if (rec.flights.length !== before) changed = true;
      if (gone) await logEvent(env, { event: 'device-removed', reason: 'push subscription expired (404/410)', device: name.slice(4, 10) });
      if (gone || !rec.flights.length) await env.SHOWUP_KV.delete(name);
      else if (changed) await env.SHOWUP_KV.put(name, JSON.stringify(rec));
    }
  } while (cursor);
}

// ------------------------------------------------------------------ anonymous usage count
// One KV entry per device and month: use:YYYYMM:<random id>, metadata { m: bitmask of days used, a: 1 if opened as an installed app }.
// No IP, name or schedule is stored. The hourly summary in 'stats' holds totals only.
const PING_CAP = 300;            // new pings a day per server instance, so a flood can't use up the KV write quota
let pingDay = '', pingCount = 0;
async function recordPing(env, id, app) {
  const ymd = utcToKst(Date.now()).ymd, bit = 2 ** (+ymd.slice(6) - 1), key = `use:${ymd.slice(0, 6)}:${id}`;
  const { metadata: old } = await env.SHOWUP_KV.getWithMetadata(key);
  const m = old?.m || 0, a = old?.a || (app ? 1 : 0);
  const had = Math.floor(m / bit) % 2 === 1;
  if (had && a === (old?.a || 0)) return;
  if (pingDay !== ymd) { pingDay = ymd; pingCount = 0; }
  if (++pingCount > PING_CAP) return;
  await env.SHOWUP_KV.put(key, '1', { metadata: { m: had ? m : m + bit, a }, expirationTtl: 400 * 86400 });
}
async function listAll(env, prefix) {
  const out = []; let cursor;
  do { const r = await env.SHOWUP_KV.list({ prefix, cursor }); out.push(...r.keys); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  return out;
}
async function updateStats(env) {
  const t = utcToKst(Date.now()), month = t.ymd.slice(0, 6), days = {};
  const keys = await listAll(env, `use:${month}:`);
  for (const { metadata: x } of keys) for (let d = 1; d <= 31; d++)
    if (Math.floor((x?.m || 0) / 2 ** (d - 1)) % 2 === 1) days[p2(d)] = (days[p2(d)] || 0) + 1;
  const st = (await env.SHOWUP_KV.get('stats', 'json')) || { months: {} };
  st.updated = `${t.ymd.slice(4, 6)}/${t.ymd.slice(6)} ${t.hm}`;
  st.months[month] = { devices: keys.length, installed: keys.filter(k => k.metadata?.a).length, days };
  st.gateAlerts = (await listAll(env, 'sub:')).length;
  await env.SHOWUP_KV.put('stats', JSON.stringify(st));
}

// ------------------------------------------------------------------ HTTP
const FLT = /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/, STD = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/;

export default {
  async fetch(req, env) {
    const h = cors(env, req), url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: h });
    try {
      if (url.pathname === '/vapid') return json(h, { key: (await vapid(env)).pub });

      if (url.pathname === '/subscribe' && req.method === 'POST') {
        const { subscription: sub, flights } = await req.json();
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return json(h, { error: '구독 정보가 없습니다' }, 400);
        if (!/^https:\/\//.test(sub.endpoint)) return json(h, { error: '잘못된 구독 주소' }, 400);
        const now = Date.now();
        const list = (Array.isArray(flights) ? flights : [])
          .filter(f => FLT.test(f?.no) && STD.test(f?.std) && kstToUtc(f.std) > now - 3600e3 && kstToUtc(f.std) < now + 45 * 864e5)
          .slice(0, 80)
          .map(f => ({ no: f.no, std: f.std, arr: /^[A-Z]{3}$/.test(f.arr) ? f.arr : '', key: `${f.no}-${f.std}` }));
        const name = 'sub:' + await sha(sub.endpoint);
        const old = await env.SHOWUP_KV.get(name, 'json');
        const keep = new Map((old?.flights || []).map(f => [f.key, f]));   // keep already-sent state
        // the new roster replaces only the months it covers; other months' flights stay
        const months = new Set(list.map(f => f.std.slice(0, 7)));
        const others = (old?.flights || []).filter(f => !months.has(f.std.slice(0, 7)) && kstToUtc(f.std) > now - 3600e3);
        const rec = { sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
          flights: [...others, ...list.map(f => { const o = keep.get(f.key);
            return o ? { ...f, sent: o.sent, gate: o.gate, checked: o.checked, done: o.done, cancelled: o.cancelled } : f; })]
            .sort((a, b) => a.std.localeCompare(b.std)).slice(0, 120),
          updated: now };
        if (!rec.flights.length) { await env.SHOWUP_KV.delete(name); return json(h, { ok: true, count: 0, next: null }); }
        await env.SHOWUP_KV.put(name, JSON.stringify(rec));
        await logEvent(env, { event: 'subscribe', device: name.slice(4, 10), flights: rec.flights.map(f => `${f.no} ${f.std.slice(5).replace('T', ' ')}`) });
        return json(h, { ok: true, count: rec.flights.length, next: rec.flights.find(f => kstToUtc(f.std) > now)?.std || null });
      }

      if (url.pathname === '/unsubscribe' && req.method === 'POST') {
        const { endpoint } = await req.json();
        if (endpoint) await env.SHOWUP_KV.delete('sub:' + await sha(endpoint));
        return json(h, { ok: true });
      }

      if (url.pathname === '/status' && req.method === 'POST') {
        const { endpoint } = await req.json();
        const rec = endpoint ? await env.SHOWUP_KV.get('sub:' + await sha(endpoint), 'json') : null;
        return json(h, { flights: (rec?.flights || []).map(f => ({ no: f.no, std: f.std, sent: !!f.sent, gate: f.gate || '' })) });
      }

      if (url.pathname === '/testpush' && req.method === 'POST') {
        const { subscription: sub, flight } = await req.json();
        let msg = { title: '게이트 알림 테스트', body: '이 알림이 보이면 설정이 끝난 것입니다.' };
        if (FLT.test(flight?.no) && STD.test(flight?.std)) {   // sample with a real gate; only for devices already registered
          if (!(await env.SHOWUP_KV.get('sub:' + await sha(sub.endpoint)))) return json(h, { error: '등록된 휴대폰이 아닙니다' }, 403);
          const info = await lookupFlight(env, flight.no, kstToUtc(flight.std), new Map());
          if (!info.found) return json(h, { error: info.error || '편을 찾지 못했습니다' }, 502);
          if (!info.gate) info.recent = await recentGates(env, flight.no, kstToUtc(flight.std));
          msg = message(flight, info, 'first'); msg.title = '[테스트] ' + msg.title;
        }
        const st = await sendPush(env, sub, { ...msg, tag: 'test' });
        await logEvent(env, { event: 'testpush', push: st, device: (await sha(sub.endpoint)).slice(0, 6) });
        return json(h, { status: st, title: msg.title, body: msg.body }, st >= 200 && st < 300 ? 200 : 502);
      }

      // API 연결 확인: /test?flight=OZ102 (&day=20261214)  (하루 30번까지)
      if (url.pathname === '/test') {
        const no = (url.searchParams.get('flight') || '').toUpperCase();
        if (!FLT.test(no)) return json(h, { error: '?flight=OZ102 처럼 편명을 넣어 주세요' }, 400);
        if (!env.API_KEY) return json(h, { error: 'API_KEY Secret이 설정되지 않았습니다' }, 500);
        const cnt = 'test:' + new Date().toISOString().slice(0, 10), n = +(await env.SHOWUP_KV.get(cnt) || 0);
        if (n >= 30) return json(h, { error: '오늘 테스트 횟수를 다 썼습니다' }, 429);
        await env.SHOWUP_KV.put(cnt, String(n + 1), { expirationTtl: 2 * 86400 });
        const day = (url.searchParams.get('day') || utcToKst(Date.now()).ymd).replace(/-/g, '');
        const r = await callApi(env, no, /^\d{8}$/.test(day) ? day : utcToKst(Date.now()).ymd);
        const list = items(r.data);
        const path = new URL(env.API_URL || DEFAULT_API_URL).pathname;
        return json(h, { httpStatus: r.status, path, day, count: list.length, first: list.slice(0, 3),
          raw: r.text.slice(0, 1500) });
      }

      if (url.pathname === '/ping' && req.method === 'POST') {
        const { id, app } = await req.json();
        if (req.headers.get('Origin') !== h['Access-Control-Allow-Origin'] || !/^[0-9a-f-]{36}$/.test(id || '')) return json(h, { error: 'bad request' }, 400);
        await recordPing(env, id, app === true);
        return json(h, { ok: true });
      }
      // 사용 현황 (합계 숫자만, 한 시간마다 갱신)
      if (url.pathname === '/stats') return json(h, (await env.SHOWUP_KV.get('stats', 'json')) || { months: {} });

      if (url.pathname === '/') return json(h, { ok: true, service: 'showup gate push' });
      return json(h, { error: 'not found' }, 404);
    } catch (e) {
      return json(h, { error: String(e?.message || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env).catch(e => logEvent(env, { event: 'cron-error', detail: String(e?.stack || e).slice(0, 300) })));
    if (new Date(event?.scheduledTime || Date.now()).getUTCMinutes() < 5) ctx.waitUntil(updateStats(env).catch(e => console.log('stats failed', String(e))));
  },
};
