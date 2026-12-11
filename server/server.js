#!/usr/bin/env node
'use strict';
/* LAN Chat server (Termux uchun).
   - Ilovaning o'zini beradi (index.html va boshqalar).
   - Akkauntlar: ism + 4 xonali kod. Juftlik (kim kim bilan gaplashadi) shu yerda saqlanadi.
   - Telefonlarni tanishtiradi (avval Wi‑Fi orqali to'g'ridan-to'g'ri ulanishga yordam beradi).
   - To'g'ridan-to'g'ri ulanib bo'lmasa, xabarlarni tashib beradi (faqat tashiydi).
   - Suhbatdosh tarmoqda bo'lmasa, xabarni 24 soat ushlab turadi va bildirishnoma yuboradi.
   - Har bir matnli xabarning 1 ga 1 nusxasi data/archive/ papkasida saqlanadi (o'zingiz o'chirmaguncha).

   Buyruqlar:
     node server.js                 serverni ishga tushirish
     node server.js users           foydalanuvchilar ro'yxati
     node server.js restore <ism>   shu odam va uning suhbatdoshiga yozishmalarni qayta tiklash
     node server.js archive <ism>   shu odamning yozishmalarini ekranga chiqarish
     node server.js delete-archive  arxivni butunlay o'chirish
     node server.js remove <ism>    foydalanuvchini o'chirish (kodini unutgan bo'lsa) */

const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(__dirname, 'data');
const ARCH = path.join(DATA, 'archive');
fs.mkdirSync(ARCH, { recursive: true });
const PORT = +process.env.PORT || 8080;
const DAY = 24 * 3600 * 1000;

const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch (_) { return d; } };
const writeJ = (f, v) => { const p = path.join(DATA, f); fs.writeFileSync(p + '.tmp', JSON.stringify(v, null, 1)); fs.renameSync(p + '.tmp', p); };
const key = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
const rid = (n = 16) => crypto.randomBytes(n).toString('hex');

let users = readJ('users.json', {});      // key -> { uid, name, salt, hash, partner, subs }
let tokens = readJ('tokens.json', {});    // token -> uid
const byUid = (uid) => Object.values(users).find((u) => u.uid === uid);
const saveUsers = () => writeJ('users.json', users);
const archFile = (a, b) => path.join(ARCH, [a, b].sort().join('_') + '.jsonl');
function archiveOf(uid) {
  const out = [];
  for (const f of fs.readdirSync(ARCH)) {
    if (!f.endsWith('.jsonl') || !f.includes(uid)) continue;
    for (const l of fs.readFileSync(path.join(ARCH, f), 'utf8').split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch (_) {} }
  }
  return out.sort((x, y) => x.ts - y.ts);
}

/* ---------- buyruqlar ---------- */
const cmd = process.argv[2];
if (cmd && cmd !== 'start') {
  const arg = process.argv.slice(3).join(' ');
  const u = users[key(arg)];
  if (cmd === 'users') {
    const list = Object.values(users);
    if (!list.length) console.log('Hali foydalanuvchi yo‘q.');
    for (const x of list) console.log('- ' + x.name + (x.partner ? '  ↔  ' + (byUid(x.partner)?.name || '?') : '  (juftsiz)'));
  } else if (cmd === 'restore') {
    if (!u) { console.log('Bunday foydalanuvchi yo‘q: ' + arg); process.exit(1); }
    const flags = readJ('restore.json', {}); flags[u.uid] = true; if (u.partner) flags[u.partner] = true; writeJ('restore.json', flags);
    console.log('Tayyor. ' + u.name + (u.partner ? ' va ' + (byUid(u.partner)?.name || '') : '') + ' keyingi kirishida (yoki hozir, tarmoqda bo‘lsa) yozishmalar qayta tiklanadi. Xabarlar soni: ' + archiveOf(u.uid).length);
  } else if (cmd === 'archive') {
    if (!u) { console.log('Bunday foydalanuvchi yo‘q: ' + arg); process.exit(1); }
    for (const m of archiveOf(u.uid)) console.log(new Date(m.ts).toLocaleString() + '  ' + m.fromName + ': ' + m.text);
  } else if (cmd === 'delete-archive') {
    for (const f of fs.readdirSync(ARCH)) fs.unlinkSync(path.join(ARCH, f));
    console.log('Arxiv o‘chirildi.');
  } else if (cmd === 'remove') {
    if (!u) { console.log('Bunday foydalanuvchi yo‘q: ' + arg); process.exit(1); }
    for (const x of Object.values(users)) if (x.partner === u.uid) x.partner = null;
    delete users[key(arg)]; for (const t of Object.keys(tokens)) if (tokens[t] === u.uid) delete tokens[t];
    saveUsers(); writeJ('tokens.json', tokens); console.log('O‘chirildi: ' + u.name + '. Endi u shu ism bilan qaytadan kirishi mumkin.');
  } else console.log('Noma’lum buyruq. Buyruqlar: users | restore <ism> | archive <ism> | delete-archive | remove <ism>');
  process.exit(0);
}

/* ---------- bildirishnoma (web-push) ---------- */
let webpush = null, vapid = null;
try {
  webpush = require('web-push');
  vapid = readJ('vapid.json', null);
  if (!vapid) { vapid = webpush.generateVAPIDKeys(); writeJ('vapid.json', vapid); }
  webpush.setVapidDetails('mailto:lanchat@example.com', vapid.publicKey, vapid.privateKey);
} catch (e) { console.log('Eslatma: web-push o‘rnatilmagan, ilova yopiq paytda bildirishnoma ishlamaydi (npm install).'); webpush = null; }
function push(u, title, body, tag) {
  if (!webpush || !u?.subs?.length) return;
  for (const sub of [...u.subs]) {
    webpush.sendNotification(sub, JSON.stringify({ title, body, tag }), { TTL: 86400, urgency: 'high' }).catch((e) => {
      if (e.statusCode === 404 || e.statusCode === 410) { u.subs = u.subs.filter((s) => s.endpoint !== sub.endpoint); saveUsers(); }
    });
  }
}

/* ---------- 24 soatlik navbat ---------- */
let queue = readJ('queue.json', []).filter((q) => Date.now() - q.ts < DAY);
let qDirty = false;
const saveQueue = () => { if (qDirty) { queue = queue.filter((q) => Date.now() - q.ts < DAY); writeJ('queue.json', queue); qDirty = false; } };
setInterval(saveQueue, 5000);
setInterval(() => { const n = queue.length; queue = queue.filter((q) => Date.now() - q.ts < DAY); if (queue.length !== n) qDirty = true; }, 3600 * 1000);

/* ---------- HTTP: ilova fayllari ---------- */
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', png: 'image/png', webmanifest: 'application/manifest+json', json: 'application/json', md: 'text/plain; charset=utf-8', svg: 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/api/info') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ lanchat: 2, vapid: vapid?.publicKey || null })); }
  let p = path.normalize(path.join(ROOT, url));
  if (!p.startsWith(ROOT) || p.startsWith(path.join(ROOT, 'server')) || p.includes(`${path.sep}.`)) { res.writeHead(404); return res.end(); }
  if (url.endsWith('/')) p = path.join(p, 'index.html');
  fs.readFile(p, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Topilmadi'); }
    res.writeHead(200, { 'content-type': TYPES[p.split('.').pop()] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
});

/* ---------- WebSocket ---------- */
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 12 * 1024 * 1024 });
const online = new Map(); // uid -> { ws, ping }
const fails = new Map();  // key -> { n, until }
const send = (ws, o) => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (_) {} };
const partnerInfo = (u) => { const p = u.partner && byUid(u.partner); return p ? { uid: p.uid, name: p.name, online: online.has(p.uid) } : null; };
const hashCode = (code, salt) => crypto.scryptSync(String(code), salt, 32).toString('hex');
const arcIds = new Map(); // takror yozilmasin
const PUSHABLE = { msg: 'Yangi xabar', vfull: '🎤 Ovozli xabar', ring: '🔔 Sizni chaqiryapti!' };

function checkRestore(u) {
  const flags = readJ('restore.json', {});
  if (!flags[u.uid] || !online.has(u.uid)) return;
  const msgs = archiveOf(u.uid).filter((m) => m.from === u.uid || m.to === u.uid);
  send(online.get(u.uid).ws, { t: 'restore', msgs });
  delete flags[u.uid]; writeJ('restore.json', flags);
  console.log('Qayta tiklandi: ' + u.name + ' (' + msgs.length + ' ta xabar)');
}
setInterval(() => { for (const uid of online.keys()) { const u = byUid(uid); if (u) checkRestore(u); } }, 4000);

wss.on('connection', (ws) => {
  let me = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (m.t === 'ping') { if (me && online.get(me.uid)?.ws === ws) online.get(me.uid).ping = Date.now(); return send(ws, { t: 'pong' }); }

    if (m.t === 'login') {
      let u = null;
      if (m.token && tokens[m.token]) u = byUid(tokens[m.token]);
      else if (m.name) {
        const k = key(m.name), name = String(m.name).trim().slice(0, 24), code = String(m.code || '');
        if (!name || !/^\d{4}$/.test(code)) return send(ws, { t: 'login', ok: false, err: 'Ism va 4 xonali kodni kiriting' });
        const f = fails.get(k); if (f && f.until > Date.now()) return send(ws, { t: 'login', ok: false, err: 'Ko‘p xato urinish. 5 daqiqadan keyin qayta urinib ko‘ring' });
        u = users[k];
        if (u) {
          if (hashCode(code, u.salt) !== u.hash) {
            const n = (f?.n || 0) + 1; fails.set(k, { n, until: n >= 5 ? Date.now() + 5 * 60 * 1000 : 0 });
            return send(ws, { t: 'login', ok: false, err: 'Kod noto‘g‘ri' });
          }
          fails.delete(k);
        } else {
          const salt = rid(8); u = users[k] = { uid: rid(8), name, salt, hash: hashCode(code, salt), partner: null, subs: [] }; saveUsers();
          console.log('Yangi foydalanuvchi: ' + name);
        }
      }
      if (!u) return send(ws, { t: 'login', ok: false, err: 'Qaytadan kiring', relogin: true });
      const token = m.token && tokens[m.token] ? m.token : rid(16);
      if (!tokens[token]) { tokens[token] = u.uid; writeJ('tokens.json', tokens); }
      const prev = online.get(u.uid); if (prev && prev.ws !== ws) { send(prev.ws, { t: 'kicked' }); try { prev.ws.close(); } catch (_) {} }
      me = u; online.set(u.uid, { ws, ping: Date.now() });
      send(ws, { t: 'login', ok: true, uid: u.uid, name: u.name, token, partner: partnerInfo(u), vapid: vapid?.publicKey || null });
      const p = u.partner && online.get(u.partner); if (p) send(p.ws, { t: 'presence', uid: u.uid, online: true });
      const mine = queue.filter((q) => q.to === u.uid);
      if (mine.length) { queue = queue.filter((q) => q.to !== u.uid); qDirty = true; for (const q of mine) send(ws, { t: 'relay', from: q.from, data: q.data }); }
      checkRestore(u);
      return;
    }
    if (!me) return send(ws, { t: 'login', ok: false, err: 'Avval kiring', relogin: true });

    switch (m.t) {
      case 'pair': {
        const other = users[key(m.name)];
        if (!other) return send(ws, { t: 'pair', ok: false, err: 'Bunday ism bilan hali hech kim kirmagan' });
        if (other.uid === me.uid) return send(ws, { t: 'pair', ok: false, err: 'Bu o‘zingizning ismingiz' });
        for (const x of [me, other]) { const old = x.partner && byUid(x.partner); if (old && old.uid !== me.uid && old.uid !== other.uid) { old.partner = null; const o = online.get(old.uid); if (o) send(o.ws, { t: 'partner', partner: null }); } }
        me.partner = other.uid; other.partner = me.uid; saveUsers();
        send(ws, { t: 'pair', ok: true }); send(ws, { t: 'partner', partner: partnerInfo(me) });
        const o = online.get(other.uid); if (o) send(o.ws, { t: 'partner', partner: partnerInfo(other) });
        console.log('Juftlik: ' + me.name + ' ↔ ' + other.name);
        break;
      }
      case 'signal': { const o = me.partner && online.get(me.partner); if (o) send(o.ws, { t: 'signal', from: me.uid, data: m.data }); break; }
      case 'relay': {
        if (!me.partner || !m.data) break;
        const p = byUid(me.partner); const o = online.get(me.partner);
        if (o) send(o.ws, { t: 'relay', from: me.uid, data: m.data });
        else if (['msg', 'ack'].includes(m.data.t)) /* serverda faqat matn saqlanadi */ { queue.push({ from: me.uid, to: me.partner, ts: Date.now(), data: m.data }); qDirty = true; }
        const stale = !o || Date.now() - o.ping > 35000;
        if (stale && PUSHABLE[m.data.t]) push(p, m.data.t === 'ring' ? '🔔 ' + me.name : me.name, m.data.t === 'vfull' && m.data.kind === 'image' ? '🖼 Rasm' : PUSHABLE[m.data.t], m.data.t === 'ring' ? 'ring' : 'msg');
        break;
      }
      case 'arc': {
        const a = m.m || {}; if (!a.id || typeof a.text !== 'string' || !me.partner) break;
        const p = byUid(me.partner); const af = archFile(me.uid, me.partner);
        if (!arcIds.has(af)) { const set = new Set(); try { for (const l of fs.readFileSync(af, 'utf8').split('\n')) if (l) try { set.add(JSON.parse(l).id); } catch (_) {} } catch (_) {} arcIds.set(af, set); }
        if (arcIds.get(af).has(String(a.id))) { send(ws, { t: 'arcok', id: a.id }); break; }
        arcIds.get(af).add(String(a.id));
        fs.appendFileSync(af, JSON.stringify({ id: String(a.id), from: me.uid, fromName: me.name, to: me.partner, toName: p?.name || '', text: a.text.slice(0, 20000), ts: +a.ts || Date.now() }) + '\n');
        send(ws, { t: 'arcok', id: a.id });
        break;
      }
      case 'push': {
        if (!m.sub?.endpoint) break;
        me.subs = (me.subs || []).filter((s) => s.endpoint !== m.sub.endpoint); me.subs.push(m.sub); me.subs = me.subs.slice(-3); saveUsers();
        break;
      }
      default: break;
    }
  });
  ws.on('close', () => {
    if (me && online.get(me.uid)?.ws === ws) {
      online.delete(me.uid);
      const p = me.partner && online.get(me.partner); if (p) send(p.ws, { t: 'presence', uid: me.uid, online: false });
    }
  });
});

process.on('SIGINT', () => { qDirty = true; saveQueue(); process.exit(0); });
process.on('SIGTERM', () => { qDirty = true; saveQueue(); process.exit(0); });
server.listen(PORT, () => console.log('LAN Chat server ishga tushdi: http://localhost:' + PORT));
