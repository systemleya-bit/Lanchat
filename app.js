'use strict';
/* LAN Chat v2 — serversiz chat, ovozli xabar va qo'ng'iroq (bir Wi‑Fi'dagi ikki telefon).
   - Birinchi juftlash: 2 ta skan (taklif kodi + javob kodi).
   - Keyingi qayta ulanishlar: 1 ta skan. Har bir telefon o'z kalitini (sertifikat + ICE parol) xotirada saqlaydi,
     juftining kalitini ham eslab qoladi, shuning uchun javob kodini skanerlash shart emas. Rolni istalgan telefon oladi.
   - Yozishmalar va ovozli xabarlar telefon xotirasida (IndexedDB) saqlanadi, aloqa yo'qligida yozilganlar keyin yetkaziladi. */
(() => {
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const rnd = (n) => { const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const u = crypto.getRandomValues(new Uint8Array(n)); return Array.from(u, (x) => a[x % a.length]).join(''); };
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (ts) => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const fmtDay = (ts) => { const d = new Date(ts), n = new Date(); if (d.toDateString() === n.toDateString()) return 'Bugun'; n.setDate(n.getDate() - 1); if (d.toDateString() === n.toDateString()) return 'Kecha'; return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.' + d.getFullYear(); };
  const fmtDur = (s) => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ':' + pad(s % 60); };
  const initial = (n) => ((n || '?').trim()[0] || '?').toUpperCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const STORAGE_LIMIT = 400 * 1024 * 1024; // ovozli xabarlar uchun ~400 MB

  /* ================= XOTIRA (IndexedDB) ================= */
  const DB = (() => {
    let dbp = null; const mem = { kv: new Map(), msgs: new Map() }; let useMem = false;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('lanchat', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('kv'); d.createObjectStore('msgs', { keyPath: 'id' }).createIndex('ts', 'ts'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const tx = async (store, mode, fn) => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(store, mode); let out; const r = fn(t.objectStore(store));
        if (r) r.onsuccess = () => { out = r.result; };
        t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
      });
    };
    const safe = (memFn, dbFn) => async (...a) => {
      if (!useMem) { try { return await dbFn(...a); } catch (e) { console.warn('IDB', e); useMem = true; } }
      return memFn(...a);
    };
    return {
      get: safe((k) => mem.kv.get(k), (k) => tx('kv', 'readonly', (s) => s.get(k))),
      set: safe((k, v) => { mem.kv.set(k, v); }, (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k))),
      putMsg: safe((m) => { mem.msgs.set(m.id, m); }, (m) => tx('msgs', 'readwrite', (s) => s.put(m))),
      getMsg: safe((id) => mem.msgs.get(id), (id) => tx('msgs', 'readonly', (s) => s.get(id))),
      allMsgs: safe(() => [...mem.msgs.values()].sort((a, b) => a.ts - b.ts), () => tx('msgs', 'readonly', (s) => s.index('ts').getAll())),
      clearMsgs: safe(() => { mem.msgs.clear(); }, () => tx('msgs', 'readwrite', (s) => s.clear())),
    };
  })();

  /* ================= HOLAT ================= */
  const S = {
    me: null,          // { id, name, ufrag, pwd, cert }
    pair: null,        // { peerId, name, tpl }
    set: { wake: true },
    pc: null, dc: null, role: null, connected: false, pendingTpl: null, helloOk: false,
    lastRx: 0, hb: null, rx: null, unread: 0, myCode: '', connTimer: null,
  };
  let sendQ = Promise.resolve();

  /* ================= KICHIK YORDAMCHILAR ================= */
  let toastT;
  function toast(msg, ms = 3200) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms); }
  let curScreen = '';
  function screen(name) { curScreen = name; document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('on', s.id === 'scr-' + name)); updateWake(); }

  /* tovush */
  let actx = null;
  const audioCtx = () => actx || (actx = new (window.AudioContext || window.webkitAudioContext)());
  function beep(f = 880, d = 0.12, v = 0.15) { try { const c = audioCtx(), o = c.createOscillator(), g = c.createGain(); o.frequency.value = f; g.gain.value = v; o.connect(g); g.connect(c.destination); o.start(); o.stop(c.currentTime + d); } catch (_) {} }
  let ringT = null;
  function startRing(inc) { stopRing(); const f = () => { beep(inc ? 660 : 440, 0.3, 0.2); setTimeout(() => beep(inc ? 880 : 440, 0.3, 0.2), 380); if (inc && navigator.vibrate) navigator.vibrate([300, 150, 300]); }; f(); ringT = setInterval(f, 2200); }
  function stopRing() { clearInterval(ringT); ringT = null; try { navigator.vibrate && navigator.vibrate(0); } catch (_) {} }

  /* bildirishnoma */
  async function notify(title, body, o = {}) {
    if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
    const opt = { body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: o.tag || 'msg', renotify: true, vibrate: o.vibrate || [120, 60, 120], requireInteraction: !!o.sticky };
    try { const reg = await navigator.serviceWorker?.getRegistration(); if (reg) await reg.showNotification(title, opt); else new Notification(title, opt); } catch (_) {}
  }
  function updateBadge() {
    document.title = S.unread ? '(' + S.unread + ') LAN Chat' : 'LAN Chat';
    try { if (S.unread) navigator.setAppBadge?.(S.unread); else navigator.clearAppBadge?.(); } catch (_) {}
  }
  function incomingAlert(body) {
    if (document.hidden) { S.unread++; updateBadge(); notify(S.pair?.name || 'LAN Chat', body); } else beep();
  }

  /* ekranni yoqiq ushlash */
  let wake = null;
  async function updateWake() {
    const want = S.set.wake && curScreen === 'chat' && !document.hidden || (callState === 'active' && !document.hidden);
    try {
      if (want && !wake && navigator.wakeLock) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
      else if (!want && wake) { await wake.release(); wake = null; }
    } catch (_) { wake = null; }
  }
  document.addEventListener('visibilitychange', async () => {
    updateWake();
    if (!document.hidden) {
      S.unread = 0; updateBadge();
      try { const reg = await navigator.serviceWorker?.getRegistration(); (await reg?.getNotifications() || []).forEach((n) => n.tag !== 'call' && n.close()); } catch (_) {}
    }
  });

  /* ================= SHAXSIY KALIT (bir marta yaratiladi) ================= */
  async function loadIdentity() {
    let me = await DB.get('me');
    const fresh = !me || !me.cert || (me.cert.expires && me.cert.expires < Date.now() + 864e5);
    if (fresh) {
      const cert = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256', expires: 3650 * 864e5 });
      me = { id: me?.id || rnd(10), name: me?.name || '', ufrag: rnd(12), pwd: rnd(28), cert };
      await DB.set('me', me);
      if (S.pair) { S.pair.tpl = null; await DB.set('pair', S.pair); } // eski kalit bilan tez ulanish endi ishlamaydi
    }
    S.me = me;
  }
  const fix = (sdp) => sdp.replace(/a=ice-ufrag:.*\r?\n/g, 'a=ice-ufrag:' + S.me.ufrag + '\r\n').replace(/a=ice-pwd:.*\r?\n/g, 'a=ice-pwd:' + S.me.pwd + '\r\n');
  const stripCands = (sdp) => sdp.split(/\r?\n/).filter((l) => l && !l.startsWith('a=candidate') && !l.startsWith('a=end-of-candidates')).join('\r\n') + '\r\n';
  const makeTpl = (sdp) => stripCands(sdp).replace(/a=setup:actpass/g, 'a=setup:active');

  /* ================= KODLAR (SDP -> QR matn) ================= */
  const b64e = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const b64d = (str) => { str = str.replace(/-/g, '+').replace(/_/g, '/'); while (str.length % 4) str += '='; const b = atob(str); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  const deflate = async (s) => new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const inflate = async (u) => new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  function slimSdp(sdp) {
    const out = [];
    for (const l of sdp.split(/\r?\n/).filter(Boolean)) {
      if (l.startsWith('a=candidate:')) { const p = l.split(' '); if ((p[2] || '').toLowerCase() !== 'udp' || (p[4] || '').includes(':')) continue; }
      if (l.startsWith('a=extmap-allow-mixed')) continue;
      out.push(l);
    }
    return out.some((l) => l.startsWith('a=candidate:')) ? out.join('\r\n') + '\r\n' : sdp;
  }
  async function pack(kind, sdp) {
    const body = JSON.stringify({ s: slimSdp(sdp), i: S.me.id });
    return window.CompressionStream ? 'LC2' + kind + 'z' + b64e(await deflate(body)) : 'LC2' + kind + 'r' + b64e(new TextEncoder().encode(body));
  }
  async function unpack(code) {
    code = (code || '').trim().replace(/\s+/g, '');
    if (!code.startsWith('LC2') || code.length < 12) throw new Error('Bu LAN Chat kodi emas (yoki eski versiya kodi)');
    const data = b64d(code.slice(5));
    const j = JSON.parse(code[4] === 'z' ? await inflate(data) : new TextDecoder().decode(data));
    return { kind: code[3] === 'o' ? 'offer' : 'answer', sdp: j.s, from: j.i };
  }
  function drawQR(text) {
    const cv = $('#qr-canvas'); const qr = qrcode(0, 'L'); qr.addData(text, 'Byte'); qr.make();
    const n = qr.getModuleCount(), q = 2, sc = Math.max(3, Math.floor(640 / (n + q * 2))), px = (n + q * 2) * sc;
    cv.width = cv.height = px; const c = cv.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, px, px); c.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) c.fillRect((k + q) * sc, (r + q) * sc, sc, sc);
  }

  /* ================= WebRTC ================= */
  function closePC() {
    clearTimeout(S.connTimer);
    if (S.dc) { S.dc.onopen = S.dc.onclose = S.dc.onmessage = null; try { S.dc.close(); } catch (_) {} }
    if (S.pc) { S.pc.onconnectionstatechange = S.pc.ontrack = null; try { S.pc.close(); } catch (_) {} }
    S.pc = S.dc = S.rx = null;
  }
  function newPC() {
    closePC();
    // QR rejimida faqat lokal tarmoq; server rejimida STUN ham (baribir avval Wi-Fi manzillari sinab ko'riladi)
    const pc = new RTCPeerConnection({ iceServers: SV.on ? SV.ice : [], certificates: [S.me.cert] });
    S.pc = pc;
    const dc = pc.createDataChannel('lc', { negotiated: true, id: 0, ordered: true });
    dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = 256 * 1024; S.dc = dc;
    dc.onopen = () => { if (S.pc === pc) onOpen(); };
    dc.onclose = () => { if (S.pc === pc) onLost(); };
    dc.onmessage = onMsg;
    pc.onconnectionstatechange = () => {
      if (S.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected') setPeerState('ok');
      else if (st === 'disconnected') { if (S.connected) setPeerState('weak'); }
      else if (st === 'failed' || st === 'closed') { if (S.connected) onLost(); else if (st === 'failed') connFailed(); }
    };
    pc.ontrack = onTrack;
    return pc;
  }
  function gathered(pc) {
    return new Promise((res) => {
      if (pc.iceGatheringState === 'complete') return res();
      const t = setTimeout(res, 2500);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
    });
  }
  const sendJSON = (o) => {
    if (S.dc && S.dc.readyState === 'open') { try { S.dc.send(JSON.stringify(o)); return true; } catch (_) {} }
    if (SV.on && o.t !== 'p' && o.t !== 'hello') return svRelay(o);
    return false;
  };

  function setPeerState(k) {
    if (SV.on) return svState(k === 'ok' ? 'direct' : k === 'weak' ? 'weak' : null);
    const dot = $('#peer-dot'), t = $('#peer-st');
    dot.className = 'dot' + (k === 'ok' ? '' : k === 'weak' ? ' wait' : ' off');
    t.textContent = k === 'ok' ? 'Ulangan' : k === 'weak' ? 'Aloqa beqaror…' : 'Ulanmagan';
    $('#offline').hidden = k !== 'off';
  }
  function onOpen() {
    if (S.connected) return;
    S.connected = true; S.helloOk = false; clearTimeout(S.connTimer); stopScan();
    try { S.pendingTpl = makeTpl(S.pc.remoteDescription.sdp); } catch (_) { S.pendingTpl = null; }
    S.lastRx = Date.now(); startHB();
    sendJSON({ t: 'hello', id: SV.on ? SV.uid : S.me.id, name: SV.on ? SV.name : S.me.name });
    try { navigator.storage?.persist?.(); } catch (_) {}
  }
  function onLost() {
    if (!S.connected) return;
    S.connected = false; S.helloOk = false; stopHB(); closePC(); S.role = null;
    if (callState) { sys('📵 Aloqa uzilgani sababli qo‘ng‘iroq tugadi'); cleanupCall(); }
    if (SV.on) { svState(null); renderStatuses(); svScheduleDirect(4000); return; }
    setPeerState('off'); renderStatuses();
    notify('LAN Chat', 'Aloqa uzildi', { tag: 'conn' });
  }
  function startHB() {
    stopHB();
    S.hb = setInterval(() => {
      sendJSON({ t: 'p' });
      if (S.connected && S.pc && S.pc.connectionState === 'connected') setPeerState(Date.now() - S.lastRx > 15000 ? 'weak' : 'ok');
    }, 5000);
  }
  function stopHB() { clearInterval(S.hb); S.hb = null; }

  /* ================= ULANISH OQIMI ================= */
  let prepared = false;
  async function prepare() {
    try { audioCtx().resume(); } catch (_) {}
    if (prepared) return; prepared = true;
    if ('Notification' in window && Notification.permission === 'default') { try { await Notification.requestPermission(); } catch (_) {} }
    // mikrofon ruxsati: Chrome haqiqiy lokal IP manzilni ko'rsatishi uchun ham kerak
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); } catch (_) {}
  }
  function saveNameFrom(input) {
    const v = input.value.trim();
    if (v && v !== S.me.name) { S.me.name = v; DB.set('me', S.me); if (S.connected) sendJSON({ t: 'hello', id: S.me.id, name: v }); }
    if (!S.me.name) { S.me.name = 'Telefon ' + S.me.id.slice(0, 3).toUpperCase(); DB.set('me', S.me); }
  }

  let tab = 'show';
  function openConnect(which) { screen('connect'); setTab(which); }
  function setTab(which) {
    tab = which;
    for (const k of ['show', 'scan', 'kod']) { $('#tab-' + k).classList.toggle('on', which === k); $('#pane-' + k).classList.toggle('on', which === k); }
    if (which === 'scan') startScan();
    else { stopScan(); if (which === 'show' && !S.myCode && !S.pc) hostStart().catch(fatal); }
    renderKod();
  }
  // «Kod» bo'limi: kamerasiz ulanish (kodni nusxalab yuborish)
  function renderKod() {
    $('#kod-my').value = S.myCode || '';
    $('#kod-mybox').hidden = !S.myCode;
    $('#kod-make').hidden = !!(S.myCode || S.pc);
    $('#kod-state').textContent = $('#show-state').textContent;
  }
  function showCode(code, text, state) {
    S.myCode = code || '';
    $('#qr-empty').hidden = !!code;
    if (code) { try { drawQR(code); } catch (_) { toast('Kod juda katta, «Kodni nusxalash»dan foydalaning'); } }
    $('#qr-copy').hidden = !code;
    $('#show-text').innerHTML = text || '';
    $('#show-state').textContent = state || 'Ulanish kutilmoqda…';
    renderKod();
  }
  function fatal(e) { console.error(e); toast('Xatolik: ' + (e && e.message || e)); }

  async function hostStart() {
    await prepare();
    const pc = newPC(); S.role = 'host'; S.myCode = '';
    showCode('', '', 'Kod tayyorlanmoqda…');
    const o = await pc.createOffer(); await pc.setLocalDescription({ type: 'offer', sdp: fix(o.sdp) });
    await gathered(pc);
    if (S.pc !== pc) return;
    let quick = false;
    if (S.pair?.tpl) { try { await pc.setRemoteDescription({ type: 'answer', sdp: S.pair.tpl }); quick = true; } catch (e) { console.warn('tpl', e); } }
    const code = await pack('o', pc.localDescription.sdp);
    if (S.pc !== pc) return;
    showCode(code, quick
      ? '<b>' + esc(S.pair.name) + '</b> telefonida <b>«Skanerlash»</b>ni bosib, shu kodni skanerlang. Ulanish o‘zi bo‘ladi.'
      : 'Ikkinchi telefonda <b>«Ulanish»</b>ni bosib, shu kodni skanerlang. So‘ng u ko‘rsatgan javob kodini shu yerdagi <b>«Skanerlash»</b> bo‘limida skanerlang.');
  }
  async function guestAccept(sdp) {
    await prepare();
    const pc = newPC(); S.role = 'guest';
    await pc.setRemoteDescription({ type: 'offer', sdp });
    const a = await pc.createAnswer(); await pc.setLocalDescription({ type: 'answer', sdp: fix(a.sdp) });
    if (tab !== 'kod') setTab('show'); showCode('', '', 'Ulanmoqda…');
    await gathered(pc);
    if (S.pc !== pc || S.connected) return;
    showCode(await pack('a', pc.localDescription.sdp),
      'Ulanmoqda… Birinchi marta bo‘lsa (yoki 10 soniyada ulanmasa), 1-telefonda <b>«Skanerlash»</b>ni bosib, shu javob kodini skanerlang.', 'Ulanmoqda…');
  }
  async function hostAnswer(sdp) {
    if (S.role !== 'host' || !S.pc) throw new Error('Avval shu telefonda kod ko‘rsating');
    if (S.pc.remoteDescription) {
      // Tez ulanish ishlamadi: kalitni almashtirmasdan yangi ulanish ochamiz va javobni qo'llaymiz
      const pc = newPC(); S.role = 'host';
      const o = await pc.createOffer(); await pc.setLocalDescription({ type: 'offer', sdp: fix(o.sdp) });
    }
    await S.pc.setRemoteDescription({ type: 'answer', sdp });
    if (tab !== 'kod') setTab('show'); $('#show-state').textContent = 'Ulanmoqda…'; renderKod();
    clearTimeout(S.connTimer); S.connTimer = setTimeout(() => { if (!S.connected) connFailed(); }, 20000);
  }
  function connFailed() {
    if (S.connected) return;
    if (SV.on) { closePC(); return; } // server rejimida zaxira yo'l bor
    closePC(); S.role = null; S.myCode = '';
    showCode('', 'Ulanib bo‘lmadi. Ikkala telefon <b>bir Wi‑Fi</b>’dami? Mobil internetni o‘chirib ko‘ring. Ishxona routerida «AP / Client isolation» yoqilgan bo‘lsa, telefonlar bir-birini ko‘rmaydi.', 'Ulanmadi');
    $('#qr-empty').hidden = false; $('#qr-empty').innerHTML = '<button class="btn small" id="retry">Qaytadan</button>';
    $('#retry').onclick = () => { $('#qr-empty').innerHTML = '<i class="spinner"></i>'; hostStart().catch(fatal); };
  }
  function leaveConnect() {
    stopScan();
    if (!S.connected) { closePC(); S.role = null; }
    S.myCode = ''; $('#qr-empty').innerHTML = '<i class="spinner"></i>';
    if (S.pair) { screen('chat'); setPeerState(S.connected ? 'ok' : 'off'); } else screen('home');
  }
  async function handleCode(raw) {
    try {
      const d = await unpack(raw);
      if (d.from === S.me.id) throw new Error('Bu shu telefonning o‘z kodi');
      if (d.kind === 'offer') await guestAccept(d.sdp); else await hostAnswer(d.sdp);
      return true;
    } catch (e) { toast(e.message || 'Kodni o‘qib bo‘lmadi'); return false; }
  }

  /* QR skaner */
  let scanning = false, scanStream = null;
  async function startScan() {
    if (scanning || scanStream) return;
    $('#scan-text').textContent = S.role === 'host' ? 'Ikkinchi telefondagi javob kodiga kamerani qarating.' : 'Boshqa telefon ekranidagi QR kodga kamerani qarating.';
    $('#scan-state').textContent = 'Kamera ochilmoqda…';
    try {
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      if (tab !== 'scan' || curScreen !== 'connect') { stopScan(); return; }
      const v = $('#scan-video'); v.srcObject = scanStream; await v.play();
      $('#scan-state').textContent = 'QR kod qidirilmoqda…'; scanning = true; scanLoop();
    } catch (_) {
      $('#scan-state').textContent = 'Kameraga ruxsat berilmadi. Pastdagi qo‘lda kiritish usulidan foydalaning.';
      document.querySelector('.paste').open = true;
    }
  }
  function stopScan() { scanning = false; if (scanStream) { scanStream.getTracks().forEach((t) => t.stop()); scanStream = null; } const v = $('#scan-video'); if (v) v.srcObject = null; }
  async function scanLoop() {
    const v = $('#scan-video'), cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
    let det = null; if ('BarcodeDetector' in window) { try { det = new BarcodeDetector({ formats: ['qr_code'] }); } catch (_) {} }
    let i = 0;
    while (scanning) {
      await sleep(90); if (!scanning) break;
      if (v.readyState < 2 || !v.videoWidth) continue;
      let text = null; i++;
      if (det) { try { const r = await det.detect(v); if (r.length) text = r[0].rawValue; } catch (_) { det = null; } }
      if (!text && (!det || i % 2 === 0) && window.jsQR) {
        const sc = Math.min(1, 1000 / Math.max(v.videoWidth, v.videoHeight));
        cv.width = Math.round(v.videoWidth * sc); cv.height = Math.round(v.videoHeight * sc); cx.drawImage(v, 0, 0, cv.width, cv.height);
        const r = jsQR(cx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' }); if (r) text = r.data;
      }
      if (text && text.startsWith('LC')) {
        scanning = false;
        if (navigator.vibrate) navigator.vibrate(60);
        const ok = await handleCode(text);
        if (!ok) { await sleep(1500); if (scanStream) { scanning = true; } }
        else stopScan();
      }
    }
  }

  /* ================= XABARLAR ================= */
  const msgsEl = $('#msgs');
  let lastDay = '';
  const atBottom = () => msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 80;
  const scrollDown = () => { msgsEl.scrollTop = msgsEl.scrollHeight; };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function sys(text) { const stick = atBottom(); msgsEl.append(el('div', 'sys', text)); if (stick) scrollDown(); }
  const tick = (m) => (m.mine ? (m.st === 'ok' ? ' ✓✓' : (S.connected || (SV.on && SV.authed)) ? ' ✓' : ' 🕓') : '');
  function bubble(m) {
    const day = fmtDay(m.ts); if (day !== lastDay) { lastDay = day; msgsEl.append(el('div', 'day', day)); }
    const b = el('div', 'b ' + (m.mine ? 'mi' : 'th')); b.dataset.id = m.id;
    if (m.kind === 'voice') b.append(voiceEl(m)); else b.append(document.createTextNode(m.text));
    b.append(el('div', 't', fmtTime(m.ts) + tick(m)));
    return b;
  }
  function addBubble(m) { const stick = atBottom() || m.mine; msgsEl.append(bubble(m)); if (stick) scrollDown(); }
  function setTick(m) { const t = msgsEl.querySelector('[data-id="' + CSS.escape(m.id) + '"] .t'); if (t) t.textContent = fmtTime(m.ts) + tick(m); }
  async function renderStatuses() { for (const m of await DB.allMsgs()) if (m.mine && m.st !== 'ok' && m.peer === S.pair?.peerId) setTick(m); }

  let curAudio = null;
  function voiceEl(m) {
    const v = el('div', 'vo'); const play = el('button', 'play', '▶'); play.type = 'button';
    const wrap = el('div', 'wrap'); wrap.append(el('div', 'wv')); const pr = el('div', 'pr'); pr.append(el('div', 'wv')); wrap.append(pr);
    const d = el('span', 'dur', fmtDur(m.dur)); v.append(play, wrap, d);
    if (!m.blob) { play.disabled = true; d.textContent = 'o‘chirilgan'; return v; }
    let audio = null;
    play.onclick = () => {
      if (!audio) {
        audio = new Audio(URL.createObjectURL(m.blob));
        audio.onplay = () => { play.textContent = '⏸'; }; audio.onpause = () => { play.textContent = '▶'; };
        audio.onended = () => { play.textContent = '▶'; pr.style.width = '0'; d.textContent = fmtDur(m.dur); };
        audio.ontimeupdate = () => { const T = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : m.dur; pr.style.width = Math.min(100, audio.currentTime / (T || 1) * 100) + '%'; d.textContent = fmtDur(audio.currentTime); };
      }
      if (audio.paused) { if (curAudio && curAudio !== audio) curAudio.pause(); curAudio = audio; audio.play().catch(() => toast('Ijro etib bo‘lmadi')); } else audio.pause();
    };
    return v;
  }
  async function renderAll() {
    msgsEl.textContent = ''; lastDay = '';
    const list = (await DB.allMsgs()).filter((m) => m.peer === S.pair?.peerId);
    const frag = document.createDocumentFragment(); const keep = msgsEl; // bubble() appends day separators to msgsEl
    for (const m of list) keep.append(bubble(m));
    void frag;
    if (!list.length) sys('Suhbat shu yerda boshlanadi. Xabarlar faqat ikkala telefonda saqlanadi.');
    scrollDown();
  }
  function peerHeader() {
    $('#peer-name').textContent = S.pair?.name || 'Suhbatdosh'; $('#peer-av').textContent = initial(S.pair?.name);
  }

  /* yuborish (navbat bilan) */
  function queue(fn) { sendQ = sendQ.then(fn).catch((e) => console.warn('send', e)); return sendQ; }
  async function transmit(m) {
    const dc = S.dc;
    if (!S.helloOk || !dc || dc.readyState !== 'open') { if (SV.on && SV.authed) await svTransmit(m); return; }
    if (m.kind === 'text') { sendJSON({ t: 'msg', id: m.id, text: m.text, ts: m.ts }); return; }
    if (!m.blob) return;
    const buf = await m.blob.arrayBuffer();
    sendJSON({ t: 'vs', id: m.id, mime: m.mime, dur: m.dur, size: buf.byteLength, ts: m.ts });
    const CH = 16 * 1024;
    for (let o = 0; o < buf.byteLength; o += CH) {
      if (dc.readyState !== 'open') return;
      if (dc.bufferedAmount > 1024 * 1024) await new Promise((r) => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; r(); }; });
      dc.send(buf.slice(o, o + CH));
    }
    sendJSON({ t: 've', id: m.id });
  }
  async function flushOutbox() {
    const pend = (await DB.allMsgs()).filter((m) => m.mine && m.st !== 'ok' && m.peer === S.pair?.peerId);
    for (const m of pend) await queue(() => transmit(m));
  }
  async function newOwnMsg(m) {
    m.id = S.me.id + '-' + Date.now().toString(36) + rnd(4); m.mine = true; m.st = 'wait'; m.ts = Date.now(); m.peer = S.pair?.peerId || '';
    await DB.putMsg(m); addBubble(m); queue(() => transmit(m));
    if (SV.on && m.kind === 'text') svArc(m);
    if (m.kind === 'voice') pruneStorage();
  }
  function sendText() {
    const ta = $('#text-input'); const text = ta.value.trim(); if (!text) return;
    newOwnMsg({ kind: 'text', text }); ta.value = ''; autosize(); ta.focus();
  }
  function autosize() {
    const ta = $('#text-input'); ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 130) + 'px';
    const has = !!ta.value.trim(); $('#btn-send').hidden = !has; $('#btn-mic').hidden = !has ? !window.MediaRecorder : true;
  }
  async function pruneStorage() {
    try {
      const all = await DB.allMsgs(); let total = all.reduce((s, m) => s + (m.blob?.size || 0), 0);
      for (const m of all) { if (total <= STORAGE_LIMIT) break; if (m.blob && (!m.mine || m.st === 'ok')) { total -= m.blob.size; m.blob = null; await DB.putMsg(m); } }
    } catch (_) {}
  }

  /* ovozli xabar yozish */
  let rec = null;
  async function startRec() {
    if (callState) { toast('Qo‘ng‘iroq paytida ovozli xabar yozib bo‘lmaydi'); return; }
    let stream; try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch (_) { toast('Mikrofonga ruxsat berilmadi'); return; }
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const r = rec = { mr, stream, chunks: [], t0: Date.now(), cancel: false, timer: null };
    mr.ondataavailable = (e) => { if (e.data?.size) r.chunks.push(e.data); };
    mr.onstop = () => {
      clearInterval(r.timer); r.stream.getTracks().forEach((t) => t.stop());
      const dur = (Date.now() - r.t0) / 1000; $('#rec-bar').hidden = true; $('#composer').hidden = false; if (rec === r) rec = null;
      if (!r.cancel && dur >= 0.6 && r.chunks.length) { const blob = new Blob(r.chunks, { type: mr.mimeType || mime || 'audio/webm' }); newOwnMsg({ kind: 'voice', blob, mime: blob.type, dur }); }
    };
    mr.start(250); $('#composer').hidden = true; $('#rec-bar').hidden = false; $('#rec-time').textContent = '0:00';
    r.timer = setInterval(() => { const s = (Date.now() - r.t0) / 1000; $('#rec-time').textContent = fmtDur(s); if (s >= 300) stopRec(true); }, 250);
  }
  function stopRec(send) { if (!rec) return; rec.cancel = !send; try { rec.mr.stop(); } catch (_) {} }

  /* kelgan ma'lumot */
  async function receive(m) {
    const ex = await DB.getMsg(m.id);
    sendJSON({ t: 'ack', id: m.id });
    if (ex) return;
    m.mine = false; m.peer = S.pair?.peerId || ''; await DB.putMsg(m); addBubble(m);
    incomingAlert(m.kind === 'voice' ? '🎤 Ovozli xabar' : m.text.slice(0, 140));
    if (m.kind === 'voice') pruneStorage();
  }
  async function onMsg(e) {
    S.lastRx = Date.now();
    if (typeof e.data !== 'string') { if (S.rx) S.rx.chunks.push(e.data); return; }
    let m; try { m = JSON.parse(e.data); } catch (_) { return; }
    switch (m.t) {
      case 'hello': await onHello(m); break;
      case 'msg': receive({ id: String(m.id), kind: 'text', text: String(m.text), ts: +m.ts || Date.now() }); break;
      case 'vs': S.rx = { id: String(m.id), mime: m.mime, dur: +m.dur || 0, ts: +m.ts || Date.now(), chunks: [] }; break;
      case 've': if (S.rx && S.rx.id === m.id) { const r = S.rx; S.rx = null; receive({ id: r.id, kind: 'voice', blob: new Blob(r.chunks, { type: r.mime || 'audio/webm' }), mime: r.mime, dur: r.dur, ts: r.ts }); } break;
      case 'vfull': { let blob = null; try { blob = new Blob([b64d(String(m.b64 || ''))], { type: m.mime || 'audio/webm' }); } catch (_) {}
        if (blob) receive({ id: String(m.id), kind: 'voice', blob, mime: m.mime, dur: +m.dur || 0, ts: +m.ts || Date.now() }); break; }
      case 'ack': { const x = await DB.getMsg(String(m.id)); if (x && x.mine && x.st !== 'ok') { x.st = 'ok'; await DB.putMsg(x); setTick(x); } break; }
      case 'call': onIncomingCall(m); break;
      case 'accept': onAccepted(); break;
      case 'reject': onRejected(m); break;
      case 'end': onRemoteEnd(); break;
      case 'offer': onCallOffer(m); break;
      case 'answer': onCallAnswer(m); break;
      default: break;
    }
  }
  async function onHello(m) {
    const peerId = String(m.id || ''), name = String(m.name || 'Suhbatdosh').slice(0, 24);
    const changed = !S.pair || S.pair.peerId !== peerId;
    const firstHello = !S.helloOk;
    S.pair = { peerId, name, tpl: (firstHello && S.pendingTpl) || S.pair?.tpl || null };
    await DB.set('pair', S.pair);
    peerHeader();
    if (!firstHello) return; // faqat ism o'zgardi
    S.helloOk = true;
    if (curScreen !== 'chat' || changed) { if (changed) await renderAll(); }
    stopScan(); S.myCode = ''; $('#qr-empty').innerHTML = '<i class="spinner"></i>';
    if (SV.on) { clearTimeout(SV.directT); SV.mode = 'direct'; }
    screen('chat'); setPeerState('ok'); if (!SV.on) sys('Ulandi ✓'); renderStatuses();
    if (navigator.vibrate) navigator.vibrate(80);
    flushOutbox();
  }

  /* ================= QO'NG'IROQ ================= */
  let callState = null, callVideo = false, localStream = null, remoteStream = null, callTO = null, callTI = null, callStart = 0;
  const getMedia = (video) => navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: video ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } : false,
  });
  function renderCall(mode) {
    const c = $('#call'); c.hidden = false;
    $('#call-name').textContent = S.pair?.name || 'Suhbatdosh'; $('#call-av').textContent = initial(S.pair?.name);
    $('#call-in').hidden = mode !== 'in'; $('#call-ctl').hidden = mode === 'in';
    const lv = !!localStream?.getVideoTracks().length;
    $('#c-cam').hidden = !lv; c.classList.toggle('local', lv); if (lv) $('#local-video').srcObject = localStream;
    $('#c-mute').classList.remove('off'); $('#c-mute').textContent = '🎙️'; $('#c-cam').classList.remove('off');
    $('#call-status').textContent = mode === 'out' ? 'Qo‘ng‘iroq qilinmoqda…' : mode === 'in' ? (callVideo ? 'Kiruvchi video qo‘ng‘iroq' : 'Kiruvchi qo‘ng‘iroq') : mode === 'connecting' ? 'Ulanmoqda…' : '';
  }
  function setActive() {
    if (callState === 'active') return;
    callState = 'active'; callStart = Date.now(); stopRing(); clearTimeout(callTO); renderCall('active'); updateWake();
    clearInterval(callTI); const t = () => { $('#call-status').textContent = fmtDur((Date.now() - callStart) / 1000); }; t(); callTI = setInterval(t, 500);
  }
  function cleanupCall() {
    stopRing(); clearTimeout(callTO); clearInterval(callTI);
    localStream?.getTracks().forEach((t) => t.stop()); localStream = remoteStream = null;
    $('#remote-video').srcObject = null; $('#local-video').srcObject = null;
    if (S.pc) S.pc.getSenders().forEach((s) => { try { if (s.track) S.pc.removeTrack(s); } catch (_) {} });
    callState = null; callStart = 0;
    const c = $('#call'); c.hidden = true; c.classList.remove('video', 'local'); updateWake();
  }
  const logEnd = () => { if (callStart) sys('📞 Qo‘ng‘iroq · ' + fmtDur((Date.now() - callStart) / 1000)); };
  async function startCall(video) {
    if (!S.connected && !(SV.on && SV.authed && SV.peerOnline)) { toast(SV.on ? 'Suhbatdosh hozir tarmoqda emas' : 'Aloqa yo‘q. Avval qayta ulaning'); return; }
    if (callState) return; if (rec) stopRec(false);
    try { localStream = await getMedia(video); } catch (_) { toast('Mikrofon' + (video ? '/kamera' : '') + 'ga ruxsat berilmadi'); return; }
    callState = 'out'; callVideo = video; renderCall('out'); startRing(false);
    sendJSON({ t: 'call', video });
    callTO = setTimeout(() => { if (callState === 'out') { sendJSON({ t: 'end' }); sys('📵 Javob berilmadi'); cleanupCall(); } }, 45000);
  }
  function onIncomingCall(m) {
    if (callState === 'out') { // ikkalasi bir vaqtda qo'ng'iroq qildi: kichik ID'li telefon javob beradi
      if ((SV.on ? SV.uid : S.me.id) < (S.pair?.peerId || '')) { stopRing(); clearTimeout(callTO); callState = 'in'; callVideo = callVideo || !!m.video; acceptCall(); }
      return;
    }
    if (callState) { sendJSON({ t: 'reject', why: 'busy' }); return; }
    if (rec) stopRec(false);
    callState = 'in'; callVideo = !!m.video; renderCall('in'); startRing(true);
    notify('📞 ' + (S.pair?.name || 'LAN Chat'), callVideo ? 'Kiruvchi video qo‘ng‘iroq' : 'Kiruvchi qo‘ng‘iroq', { tag: 'call', sticky: true, vibrate: [300, 150, 300, 150, 300] });
    callTO = setTimeout(() => { if (callState === 'in') { sys('📵 O‘tkazib yuborilgan qo‘ng‘iroq'); cleanupCall(); } }, 50000);
  }
  async function acceptCall() {
    if (callState !== 'in') return;
    stopRing(); clearTimeout(callTO);
    if (!localStream) {
      try { localStream = await getMedia(callVideo); } catch (_) {
        try { localStream = await getMedia(false); } catch (__) { sendJSON({ t: 'reject' }); toast('Mikrofonga ruxsat berilmadi'); cleanupCall(); return; }
      }
    }
    callState = 'connecting';
    if (SV.on && !S.connected) newPC(); // server orqali: qo'ng'iroq uchun alohida to'g'ridan-to'g'ri ulanish
    localStream.getTracks().forEach((t) => S.pc.addTrack(t, localStream));
    renderCall('connecting'); sendJSON({ t: 'accept' });
    callTO = setTimeout(() => { if (callState === 'connecting') { toast('Qo‘ng‘iroqni ulab bo‘lmadi'); endCall(true); } }, 30000);
  }
  function rejectCall() { sendJSON({ t: 'reject' }); cleanupCall(); }
  async function onAccepted() {
    if (callState !== 'out') return;
    clearTimeout(callTO); stopRing(); callState = 'connecting'; renderCall('connecting');
    callTO = setTimeout(() => { if (callState === 'connecting') { toast('Qo‘ng‘iroqni ulab bo‘lmadi'); endCall(true); } }, 30000);
    try {
      if (SV.on && !S.connected) newPC();
      localStream.getTracks().forEach((t) => S.pc.addTrack(t, localStream));
      const o = await S.pc.createOffer(); await S.pc.setLocalDescription({ type: 'offer', sdp: fix(o.sdp) });
      await gathered(S.pc);
      sendJSON({ t: 'offer', sdp: S.pc.localDescription.sdp });
    } catch (e) { console.warn(e); toast('Qo‘ng‘iroqni ulab bo‘lmadi'); endCall(true); }
  }
  async function onCallOffer(m) {
    try {
      if (!S.pc) newPC();
      await S.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      const a = await S.pc.createAnswer(); await S.pc.setLocalDescription({ type: 'answer', sdp: fix(a.sdp) });
      await gathered(S.pc);
      sendJSON({ t: 'answer', sdp: S.pc.localDescription.sdp });
      if (callState === 'connecting') setActive();
    } catch (e) { console.warn(e); if (callState) { toast('Qo‘ng‘iroqni ulab bo‘lmadi'); endCall(true); } }
  }
  async function onCallAnswer(m) {
    try { await S.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }); if (callState === 'connecting') setActive(); }
    catch (e) { console.warn(e); if (callState) { toast('Qo‘ng‘iroqni ulab bo‘lmadi'); endCall(true); } }
  }
  function onRejected(m) { if (!callState) return; sys(m?.why === 'busy' ? '📵 Suhbatdosh band' : '📵 Qo‘ng‘iroq rad etildi'); cleanupCall(); }
  function onRemoteEnd() {
    if (!callState) return;
    if (callState === 'in') { sys('📵 O‘tkazib yuborilgan qo‘ng‘iroq'); notify('📵 O‘tkazib yuborilgan qo‘ng‘iroq', S.pair?.name || '', { tag: 'call' }); } else logEnd();
    cleanupCall();
  }
  function endCall(tell) { if (!callState) return; if (tell) sendJSON({ t: 'end' }); logEnd(); cleanupCall(); }
  function onTrack(e) {
    if (!remoteStream) remoteStream = new MediaStream();
    remoteStream.addTrack(e.track);
    const rv = $('#remote-video'); if (rv.srcObject !== remoteStream) rv.srcObject = remoteStream;
    if (e.track.kind === 'video') $('#call').classList.add('video');
    rv.play().catch(() => {});
  }

  /* ================= SOZLAMALAR ================= */
  async function openSettings() {
    $('#set-name').value = S.me.name; $('#set-wake').checked = !!S.set.wake;
    $('#set-install').hidden = !deferredPrompt;
    $('#settings').hidden = false;
    let used = 0; try { used = (await DB.allMsgs()).reduce((s, m) => s + (m.blob?.size || 0) + (m.text?.length || 0), 0); } catch (_) {}
    $('#set-storage').textContent = 'Suhbat xotirasi: ' + (used / 1048576).toFixed(1) + ' MB (chegara ' + (STORAGE_LIMIT / 1048576) + ' MB, eski ovozli xabarlar avtomatik o‘chadi)';
  }
  function twoTap(btn, label, fn) {
    btn.onclick = () => {
      if (btn.dataset.arm) { delete btn.dataset.arm; btn.textContent = label; fn(); return; }
      btn.dataset.arm = '1'; btn.textContent = 'Ishonchingiz komilmi? Yana bir bor bosing';
      setTimeout(() => { if (btn.dataset.arm) { delete btn.dataset.arm; btn.textContent = label; } }, 4000);
    };
  }

  /* ================= TUGMALAR ================= */
  $('#home-host').onclick = () => { saveNameFrom($('#home-name')); openConnect('show'); };
  $('#home-scan').onclick = () => { saveNameFrom($('#home-name')); prepare(); openConnect('scan'); };
  $('#tab-show').onclick = () => setTab('show');
  $('#tab-scan').onclick = () => { prepare(); setTab('scan'); };
  $('#tab-kod').onclick = () => setTab('kod');
  $('#home-kod').onclick = () => { saveNameFrom($('#home-name')); prepare(); openConnect('kod'); };
  $('#re-kod').onclick = () => { closePC(); S.role = null; S.myCode = ''; prepare(); openConnect('kod'); };
  $('#kod-make').onclick = () => { $('#kod-make').hidden = true; hostStart().catch(fatal); };
  $('#kod-copy').onclick = () => $('#qr-copy').click();
  $('#kod-share').onclick = async () => {
    if (navigator.share) { try { await navigator.share({ text: S.myCode }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    $('#qr-copy').click();
  };
  $('#kod-ok').onclick = async () => { const v = $('#kod-in').value; if (v.trim() && await handleCode(v)) $('#kod-in').value = ''; };
  $('#conn-back').onclick = leaveConnect;
  $('#re-host').onclick = () => { closePC(); S.myCode = ''; openConnect('show'); };
  $('#re-scan').onclick = () => { closePC(); S.role = null; S.myCode = ''; prepare(); openConnect('scan'); };
  $('#qr-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(S.myCode); toast('Kod nusxalandi'); }
    catch (_) { const ta = el('textarea'); ta.value = S.myCode; document.body.append(ta); ta.select(); try { document.execCommand('copy'); toast('Kod nusxalandi'); } catch (__) { toast('Nusxalab bo‘lmadi'); } ta.remove(); }
  };
  $('#paste-ok').onclick = async () => { const v = $('#paste-input').value; if (v.trim() && await handleCode(v)) $('#paste-input').value = ''; };

  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); sendText(); });
  $('#text-input').addEventListener('input', autosize);
  $('#text-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !/Android|iPhone|iPad/i.test(navigator.userAgent)) { e.preventDefault(); sendText(); } });
  $('#btn-mic').onclick = startRec;
  $('#rec-cancel').onclick = () => stopRec(false);
  $('#rec-send').onclick = () => stopRec(true);
  $('#btn-audio').onclick = () => startCall(false);
  $('#btn-video').onclick = () => startCall(true);
  $('#c-accept').onclick = acceptCall; $('#c-reject').onclick = rejectCall; $('#c-end').onclick = () => endCall(true);
  $('#c-mute').onclick = () => { const t = localStream?.getAudioTracks()[0]; if (!t) return; t.enabled = !t.enabled; $('#c-mute').classList.toggle('off', !t.enabled); $('#c-mute').textContent = t.enabled ? '🎙️' : '🔇'; };
  $('#c-cam').onclick = () => { const t = localStream?.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; $('#c-cam').classList.toggle('off', !t.enabled); };

  $('#btn-settings').onclick = openSettings;
  $('#set-close').onclick = () => { saveNameFrom($('#set-name')); $('#settings').hidden = true; };
  $('#settings').addEventListener('click', (e) => { if (e.target.id === 'settings') $('#set-close').click(); });
  $('#set-wake').onchange = () => { S.set.wake = $('#set-wake').checked; DB.set('settings', S.set); updateWake(); };
  twoTap($('#set-repair'), '🔗 Yangi telefon bilan juftlash', async () => {
    if (S.connected) { closePC(); S.connected = false; stopHB(); }
    S.pair = null; await DB.set('pair', null); $('#settings').hidden = true;
    $('#home-name').value = S.me.name; screen('home'); toast('Juftlik o‘chirildi. Endi yangi telefon bilan ulaning');
  });
  twoTap($('#set-clear'), '🗑 Suhbat tarixini tozalash', async () => { await DB.clearMsgs(); await renderAll(); $('#settings').hidden = true; toast('Tarix tozalandi'); });


  /* ================= SERVER REJIMI (uydagi Termux server) ================= */
  const SV = { on: false, ws: null, uid: '', name: '', token: '', partner: null, peerOnline: false, authed: false, kicked: false,
    ice: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }],
    vapid: null, directT: null, tryT: null, mode: '', retry: 0, pending: null, noDirect: false };
  const svSend = (o) => { if (SV.ws && SV.ws.readyState === 1) { try { SV.ws.send(JSON.stringify(o)); return true; } catch (_) {} } return false; };
  function svRelay(o) { return SV.authed ? svSend({ t: 'relay', data: o }) : false; }
  async function svTransmit(m) {
    if (m.kind === 'text') { svRelay({ t: 'msg', id: m.id, text: m.text, ts: m.ts }); return; }
    if (!m.blob) return;
    const b64 = b64e(new Uint8Array(await m.blob.arrayBuffer()));
    svRelay({ t: 'vfull', id: m.id, mime: m.mime, dur: m.dur, ts: m.ts, b64 });
  }
  function svArc(m) { if (SV.authed) svSend({ t: 'arc', m: { id: m.id, text: m.text, ts: m.ts } }); }
  async function svArcFlush() { for (const m of await DB.allMsgs()) if (m.mine && m.kind === 'text' && !m.arcOk) svArc(m); }

  function svState(k) {
    const dot = $('#peer-dot'), t = $('#peer-st'); $('#offline').hidden = true;
    let cls = ' off', txt = 'Server bilan aloqa yo‘q';
    if (SV.authed) {
      if (S.connected) { cls = k === 'weak' ? ' wait' : ''; txt = k === 'weak' ? 'Aloqa beqaror…' : 'Ulangan · to‘g‘ridan-to‘g‘ri'; }
      else if (!SV.peerOnline) { txt = 'Tarmoqda emas · xabarlar keyin yetkaziladi'; }
      else if (SV.mode === 'trying') { cls = ' wait'; txt = 'Ulanmoqda…'; }
      else { cls = ''; txt = 'Ulangan · server orqali'; }
    }
    dot.className = 'dot' + cls; t.textContent = txt;
  }
  function svScheduleDirect(ms) { clearTimeout(SV.tryT); SV.tryT = setTimeout(() => svDirectTry().catch((e) => console.warn(e)), ms); }
  function svFallbackTimer() {
    SV.mode = 'trying'; svState();
    clearTimeout(SV.directT);
    // Avval Wi‑Fi orqali to'g'ridan-to'g'ri: 10 soniya kutadi, bo'lmasa server orqali ishlaydi
    SV.directT = setTimeout(() => {
      if (S.connected) return;
      if (!callState) closePC();
      SV.mode = 'relay'; svState(); flushOutbox();
      svScheduleDirect(120000); // keyinroq yana urinib ko'radi
    }, 10000);
  }
  async function svDirectTry() {
    if (!SV.authed || !SV.peerOnline || S.connected || callState || !SV.partner) return;
    if (SV.noDirect) { SV.mode = 'relay'; svState(); flushOutbox(); return; }
    if (SV.uid > SV.partner.uid) { svFallbackTimer(); return; } // ikkinchi tomon taklif yuboradi
    const pc = newPC();
    const o = await pc.createOffer(); await pc.setLocalDescription({ type: 'offer', sdp: fix(o.sdp) });
    svFallbackTimer();
    await gathered(pc); if (S.pc !== pc || S.connected) return;
    svSend({ t: 'signal', data: { k: 'offer', sdp: pc.localDescription.sdp } });
  }
  async function svOnSignal(d) {
    if (!d || SV.noDirect) return;
    try {
      if (d.k === 'offer') {
        if (S.connected || callState) return;
        const pc = newPC();
        await pc.setRemoteDescription({ type: 'offer', sdp: d.sdp });
        const a = await pc.createAnswer(); await pc.setLocalDescription({ type: 'answer', sdp: fix(a.sdp) });
        if (SV.mode !== 'trying') svFallbackTimer();
        await gathered(pc); if (S.pc !== pc || S.connected) return;
        svSend({ t: 'signal', data: { k: 'answer', sdp: pc.localDescription.sdp } });
      } else if (d.k === 'answer' && S.pc && S.pc.signalingState === 'have-local-offer') {
        await S.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
      }
    } catch (e) { console.warn('signal', e); }
  }
  async function svSetPartner(p) {
    SV.partner = p || null;
    if (!p) { S.pair = null; await DB.set('pair', null); if (SV.authed) { screen('partner'); $('#pt-name').focus(); } return; }
    const changed = S.pair?.peerId !== p.uid;
    S.pair = { peerId: p.uid, name: p.name, tpl: null }; await DB.set('pair', S.pair);
    peerHeader(); if (changed || curScreen !== 'chat') await renderAll();
    SV.peerOnline = !!p.online;
    if (curScreen !== 'chat') screen('chat');
    svState();
    if (SV.peerOnline) { svScheduleDirect(300); flushOutbox(); }
  }
  async function svRestore(msgs) {
    let n = 0;
    for (const a of msgs || []) {
      if (!a || !a.id || await DB.getMsg(a.id)) continue;
      await DB.putMsg({ id: a.id, kind: 'text', text: String(a.text || ''), ts: +a.ts || Date.now(), mine: a.from === SV.uid, st: 'ok', arcOk: true, peer: a.from === SV.uid ? a.to : a.from });
      n++;
    }
    await renderAll(); toast('Yozishmalar qayta tiklandi: ' + n + ' ta');
  }
  const u8FromB64 = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
  async function svPushSub() {
    try {
      if (!SV.vapid || !('PushManager' in window) || !('Notification' in window) || Notification.permission !== 'granted') return;
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: u8FromB64(SV.vapid) });
      svSend({ t: 'push', sub: sub.toJSON() });
    } catch (e) { console.warn('push', e); }
  }
  async function svOnMsg(m) {
    switch (m.t) {
      case 'login':
        if (!m.ok) {
          SV.authed = false; SV.pending = null; $('#lg-go').disabled = false;
          if (m.relogin) { SV.token = ''; await DB.set('session', null); screen('login'); }
          $('#lg-msg').textContent = m.err || 'Kirib bo‘lmadi'; svState(); return;
        }
        SV.authed = true; SV.uid = m.uid; SV.name = m.name; SV.token = m.token; SV.pending = null; SV.vapid = m.vapid || SV.vapid;
        $('#lg-go').disabled = false; $('#lg-msg').textContent = ''; $('#lg-code').value = '';
        await DB.set('session', { token: m.token, uid: m.uid, name: m.name });
        await svSetPartner(m.partner);
        svArcFlush(); svPushSub();
        break;
      case 'partner': await svSetPartner(m.partner); break;
      case 'pair': $('#pt-go').disabled = false; if (!m.ok) $('#pt-msg').textContent = m.err || 'Bo‘lmadi'; else $('#pt-msg').textContent = ''; break;
      case 'presence':
        if (!SV.partner || m.uid !== SV.partner.uid) break;
        SV.peerOnline = !!m.online; svState();
        if (SV.peerOnline) { svScheduleDirect(400); flushOutbox(); }
        break;
      case 'signal': svOnSignal(m.data); break;
      case 'relay': if (m.data) onMsg({ data: JSON.stringify(m.data) }); break;
      case 'arcok': { const x = await DB.getMsg(String(m.id)); if (x && !x.arcOk) { x.arcOk = true; await DB.putMsg(x); } break; }
      case 'restore': svRestore(m.msgs); break;
      case 'kicked': SV.kicked = true; SV.authed = false; toast('Bu akkauntga boshqa qurilmadan kirildi', 6000); svState(); break;
      default: break;
    }
  }
  function svConnect() {
    if (SV.kicked || (SV.ws && SV.ws.readyState < 2)) return;
    const ws = SV.ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onopen = () => {
      SV.retry = 0;
      if (SV.token) svSend({ t: 'login', token: SV.token });
      else if (SV.pending) svSend(Object.assign({ t: 'login' }, SV.pending));
    };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } svOnMsg(m); };
    ws.onclose = () => {
      if (SV.ws !== ws) return;
      SV.authed = false; SV.peerOnline = false; svState(); renderStatuses();
      if (!SV.kicked) setTimeout(svConnect, Math.min(15000, 1000 * 2 ** Math.min(SV.retry++, 4)));
    };
  }
  /* soat 9:00 va 21:00 da telefondagi hamma ma'lumot o'chadi, kirish oynasiga qaytadi */
  function lastBoundary(now = Date.now()) {
    const d = new Date(now); let best = 0;
    for (const off of [0, -1]) for (const h of [9, 21]) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + off, h, 0, 0, 0).getTime(); if (x <= now && x > best) best = x; }
    return best;
  }
  async function wipeNow() {
    try { await DB.clearMsgs(); } catch (_) {}
    await DB.set('pair', null); await DB.set('session', null); await DB.set('seen', Date.now());
    try { const reg = await navigator.serviceWorker?.getRegistration(); (await reg?.getNotifications() || []).forEach((n) => n.close()); } catch (_) {}
    try { SV.ws && SV.ws.close(); } catch (_) {}
    location.reload();
  }
  async function wipeCheck() {
    const seen = await DB.get('seen');
    if (seen && seen < lastBoundary()) { await wipeNow(); return true; }
    await DB.set('seen', Date.now()); return false;
  }
  async function svDetect() {
    if (location.protocol === 'file:') return false;
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch('api/info', { cache: 'no-store', signal: ctl.signal }); clearTimeout(t);
      if (r.ok) { const j = await r.json(); if (j && j.lanchat) { SV.vapid = j.vapid || null; await DB.set('svmode', true); return true; } }
    } catch (_) {}
    return !!(await DB.get('svmode'));
  }
  async function svBoot() {
    document.body.classList.add('sv');
    if (/[?&]nodirect/.test(location.search)) SV.noDirect = true; // sinov uchun
    if (await wipeCheck()) return;
    setInterval(() => { wipeCheck(); }, 20000);
    const ses = await DB.get('session');
    S.pair = await DB.get('pair') || null;
    if (ses?.token) {
      SV.token = ses.token; SV.uid = ses.uid; SV.name = ses.name;
      if (S.pair) { SV.partner = { uid: S.pair.peerId, name: S.pair.name }; peerHeader(); await renderAll(); screen('chat'); } else screen('partner');
    } else screen('login');
    svState(); svConnect();
    setInterval(() => { svSend({ t: 'ping' }); }, 15000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      if (!SV.ws || SV.ws.readyState > 1) svConnect();
      else if (SV.authed && SV.peerOnline && !S.connected && SV.mode !== 'trying') svScheduleDirect(500);
    });
  }
  $('#lg-go').onclick = async () => {
    const name = $('#lg-name').value.trim(), code = $('#lg-code').value.trim();
    if (!name) { $('#lg-msg').textContent = 'Ismingizni yozing'; return; }
    if (!/^\d{4}$/.test(code)) { $('#lg-msg').textContent = 'Kod 4 ta raqamdan iborat bo‘lsin'; return; }
    $('#lg-go').disabled = true; $('#lg-msg').textContent = 'Kirilmoqda…';
    prepare();
    SV.pending = { name, code }; SV.kicked = false;
    if (!svSend(Object.assign({ t: 'login' }, SV.pending))) svConnect();
    setTimeout(() => { if (!SV.authed && SV.pending) { $('#lg-go').disabled = false; $('#lg-msg').textContent = 'Serverga ulanib bo‘lmadi. Internetni tekshiring.'; } }, 10000);
  };
  $('#lg-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#lg-go').click(); });
  $('#pt-go').onclick = () => {
    const name = $('#pt-name').value.trim(); if (!name) return;
    $('#pt-msg').textContent = ''; $('#pt-go').disabled = true;
    if (!svSend({ t: 'pair', name })) { $('#pt-go').disabled = false; $('#pt-msg').textContent = 'Server bilan aloqa yo‘q'; }
  };
  $('#pt-out').onclick = () => wipeNow();
  twoTap($('#set-logout'), '🚪 Chiqish', () => wipeNow());
  $('#set-partner').onclick = () => { $('#settings').hidden = true; screen('partner'); };

  /* ================= PWA ================= */
  let deferredPrompt = null;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; if (!standalone) $('#home-install').hidden = false; $('#home-hint').textContent = ''; });
  const doInstall = async () => { if (!deferredPrompt) return; deferredPrompt.prompt(); try { await deferredPrompt.userChoice; } catch (_) {} deferredPrompt = null; $('#home-install').hidden = true; $('#set-install').hidden = true; };
  $('#home-install').onclick = doInstall; $('#set-install').onclick = doInstall;
  addEventListener('appinstalled', () => { $('#home-install').hidden = true; toast('Ilova ekranga qo‘shildi'); });
  setTimeout(() => { if (!standalone && !deferredPrompt) $('#home-hint').textContent = 'Ekranga qo‘shish: Chrome menyusi (⋮) → «Ekranga qo‘shish».'; }, 2500);
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

  /* ================= ISHGA TUSHIRISH ================= */
  (async () => {
    S.set = Object.assign({ wake: true }, await DB.get('settings') || {});
    await loadIdentity();
    SV.on = await svDetect();
    if (SV.on) { await svBoot(); autosize(); return; }
    S.pair = await DB.get('pair') || null;
    $('#home-name').value = S.me.name;
    if (S.pair) { peerHeader(); await renderAll(); screen('chat'); setPeerState('off'); }
    else screen('home');
    autosize();
  })().catch(fatal);

  if (/[?&]debug\b/.test(location.search)) window.__lc = { S, SV, handleCode, getCode: () => S.myCode, DB, lastBoundary };
})();
