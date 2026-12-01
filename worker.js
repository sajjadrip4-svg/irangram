/* ایران گرام — نسخهٔ Cloudflare (Worker + Durable Object با دیتابیس SQLite) */
import HTML from './index.html';
import ASSETS from './assets.js';

const MANIFEST = { name: 'ایران گرام', short_name: 'ایران گرام', start_url: '/', display: 'standalone', background_color: '#0b0a16', theme_color: '#12102a', dir: 'rtl', lang: 'fa', icons: [192, 512].map(n => ({ src: `/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png' })) };

export default {
  async fetch(request, env) {
    const p = new URL(request.url).pathname;
    if (p.startsWith('/api/') || p.startsWith('/files/'))
      return env.CHAT.get(env.CHAT.idFromName('main'), { locationHint: 'eeur' }).fetch(request);
    if (p === '/' || p === '/index.html')
      return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
    const asset = has(ASSETS, p === '/favicon.ico' ? '/icon-192.png' : p) && ASSETS[p === '/favicon.ico' ? '/icon-192.png' : p];
    if (asset) return new Response(Uint8Array.from(atob(asset[1]), x => x.charCodeAt(0)), { headers: { 'Content-Type': asset[0], 'Cache-Control': 'public, max-age=86400' } });
    if (p === '/manifest.json') return json(200, MANIFEST);
    return json(404, { error: 'پیدا نشد' });
  },
};

/* ---------- تیک آبی ---------- */
// نام کاربری‌هایی که تیک آبی دارند (بدون @ و با حروف کوچک)
const VERIFIED = new Set(['trirangram', 'sajad']);

/* ---------- تنظیمات ---------- */
// پیش‌فرض حریم خصوصی: همه / مخاطبین / هیچ‌کس
const PRIVACY = { phone: 'none', lastSeen: 'all', photo: 'all', forward: 'all', birthday: 'contacts', invite: 'all' };
const TTL = { 0: 'خاموش', 86400: '۱ روز', 604800: '۱ هفته', 2592000: '۱ ماه' };
const latin = v => str(v, 20).replace(/[۰-۹]/g, d => d.charCodeAt(0) - 1776).replace(/[٠-٩]/g, d => d.charCodeAt(0) - 1632);
function device(ua = '') {
  const os = /Android/.test(ua) ? 'اندروید' : /iPhone|iPad/.test(ua) ? 'آیفون / آیپد' : /Windows/.test(ua) ? 'ویندوز' : /Mac OS/.test(ua) ? 'مک' : /Linux/.test(ua) ? 'لینوکس' : '';
  const br = /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return [os, br].filter(Boolean).join(' — ') || 'دستگاه نامشخص';
}

/* ---------- ابزارها ---------- */
const SESSION_TTL = 90 * 864e5;
const CHUNK = 1048576; // هر ردیف دیتابیس حداکثر ۲ مگابایت است
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const rid = (n = 12) => hex(crypto.getRandomValues(new Uint8Array(n)));
const enc = new TextEncoder();
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function kdf(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 512));
}
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
class E extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }
const MIME = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/gif': 'image', 'image/webp': 'image',
  'video/mp4': 'video', 'video/webm': 'video', 'video/quicktime': 'video', 'video/3gpp': 'video',
  'audio/webm': 'audio', 'audio/ogg': 'audio', 'audio/mp4': 'audio', 'audio/mpeg': 'audio', 'audio/aac': 'audio', 'audio/wav': 'audio',
};

/* ---------- سرور اصلی ---------- */
export class Chat {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.maxFile = (+env.MAX_FILE_MB || 50) * CHUNK;
    this.maxStore = (+env.MAX_STORAGE_MB || 4000) * CHUNK;
    this.buckets = new Map();
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (t TEXT, k TEXT, v TEXT, PRIMARY KEY (t, k)) WITHOUT ROWID');
    this.sql.exec('CREATE TABLE IF NOT EXISTS msg (chat TEXT, id INTEGER, sender TEXT, cid TEXT, body TEXT, PRIMARY KEY (chat, id)) WITHOUT ROWID');
    this.sql.exec('CREATE TABLE IF NOT EXISTS chunk (file TEXT, n INTEGER, data BLOB, PRIMARY KEY (file, n)) WITHOUT ROWID');
    // کاربران و گفتگوها در حافظه؛ هر تغییر همان لحظه در دیتابیس نوشته می‌شود
    this.sql.exec('CREATE TABLE IF NOT EXISTS expiry (at INTEGER, chat TEXT, id INTEGER, PRIMARY KEY (at, chat, id)) WITHOUT ROWID');
    this.users = this.loadAll('user');
    this.chats = this.loadAll('chat');
    this.dms = new Map();
    for (const c of Object.values(this.chats)) this.index(c);
    // پینگ بدون بیدار کردن سرور جواب داده می‌شود
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /* ---------- دیتابیس ---------- */
  rows(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  loadAll(t) { const o = {}; for (const r of this.rows('SELECT k, v FROM kv WHERE t = ?', t)) o[r.k] = JSON.parse(r.v); return o; }
  get(t, k) { const r = this.rows('SELECT v FROM kv WHERE t = ? AND k = ?', t, String(k))[0]; return r ? JSON.parse(r.v) : null; }
  put(t, k, v) { this.sql.exec('INSERT OR REPLACE INTO kv (t, k, v) VALUES (?, ?, ?)', t, k, JSON.stringify(v)); }
  del(t, k) { this.sql.exec('DELETE FROM kv WHERE t = ? AND k = ?', t, k); }
  putUser(u) { this.users[u.id] = u; this.put('user', u.id, u); }
  putChat(c) { this.chats[c.id] = c; this.put('chat', c.id, c); }
  lastMsg(chatId) { const r = this.rows('SELECT body FROM msg WHERE chat = ? ORDER BY id DESC LIMIT 1', chatId)[0]; return r ? JSON.parse(r.body) : null; }
  oneMsg(chatId, id) { const r = this.rows('SELECT body FROM msg WHERE chat = ? AND id = ?', chatId, +id || 0)[0]; return r ? JSON.parse(r.body) : null; }
  saveMsg(chatId, m) { this.sql.exec('INSERT OR REPLACE INTO msg (chat, id, sender, cid, body) VALUES (?, ?, ?, ?, ?)', chatId, m.id, m.from, m.clientId || null, JSON.stringify(m)); }

  limit(key, max, ms) {
    const now = Date.now();
    if (this.buckets.size > 5000) this.buckets.clear();
    let b = this.buckets.get(key);
    if (!b || now > b.reset) this.buckets.set(key, (b = { n: 0, reset: now + ms }));
    if (++b.n > max) throw new E('درخواست‌ها زیاد شد، کمی صبر کنید', 429);
  }
  // محدودیت‌های ورود و ثبت‌نام باید بعد از خواب رفتن سرور هم بمانند
  hardLimit(key, max, ms) {
    const now = Date.now();
    let b = this.get('rl', key);
    if (!b || now > b.reset) b = { n: 0, reset: now + ms };
    if (b.n >= max) throw new E('تلاش زیاد بود، چند دقیقه بعد امتحان کنید', 429);
    b.n++; this.put('rl', key, b);
  }

  /* ---------- ارتباط زنده ---------- */
  sockets(uid) { return this.ctx.getWebSockets(uid).filter(w => w.readyState === 1); }
  online(uid, except) {
    const old = Date.now() - 75000;
    return this.sockets(uid).some(w => w !== except &&
      Math.max(+(this.ctx.getWebSocketAutoResponseTimestamp(w) || 0), w.deserializeAttachment().at) > old);
  }
  emit(uid, type, data) {
    const list = this.sockets(uid);
    if (!list.length) return;
    const s = JSON.stringify({ type, ...data });
    for (const w of list) try { w.send(s); } catch {}
  }
  emitChat(c, type, data, except) { for (const u in c.members) if (u !== except) this.emit(u, type, data); }
  presence(uid, isOnline) {
    const u = this.users[uid], seen = new Set();
    for (const c of Object.values(this.chats))
      if (c.type === 'dm' && c.members[uid]) for (const o in c.members) if (o !== uid) seen.add(o);
    for (const o of seen) {
      if (!this.sockets(o).length) continue;
      const ok = this.can(u, o, 'lastSeen');
      this.emit(o, 'presence', { userId: uid, online: ok && isOnline, lastSeen: ok ? u.lastSeen : 0 });
    }
  }
  async openSocket(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return json(426, { error: 'نامعتبر' });
    const origin = request.headers.get('Origin');
    if (origin && new URL(origin).host !== new URL(request.url).host) return json(403, { error: 'نامعتبر' });
    const token = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(s => s.trim())[1] || '';
    const { me, tokenHash } = await this.auth(token);
    const first = !this.online(me.id);
    const open = this.sockets(me.id);
    if (open.length >= 8) open[0].close(1000, 'too many');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [me.id]);
    server.serializeAttachment({ uid: me.id, th: tokenHash, at: Date.now() });
    if (first) this.presence(me.id, true);
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'gp' } });
  }
  webSocketMessage() {}
  webSocketClose(ws) { this.gone(ws); try { ws.close(1000, 'bye'); } catch {} }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const u = this.users[ws.deserializeAttachment().uid];
    if (!u || this.online(u.id, ws)) return;
    u.lastSeen = Date.now(); this.putUser(u); this.presence(u.id, false);
  }
  kick(uid, test) {
    for (const w of this.sockets(uid)) if (test(w.deserializeAttachment().th)) try { w.close(4001, 'logout'); } catch {}
  }
  sessionRows(uid) { return this.rows("SELECT k, v FROM kv WHERE t = 'session' AND json_extract(v, '$.uid') = ?", uid); }

  /* ---------- حریم خصوصی ---------- */
  index(c) { if (c.type === 'dm') this.dms.set(Object.keys(c.members).sort().join('|'), c.id); }
  // «مخاطب» یعنی کسی که صاحب حساب در گفتگوی خصوصی به او پیام داده است
  contact(owner, other) {
    const c = this.chats[this.dms.get([owner, other].sort().join('|'))];
    if (!c) return false;
    const m = c.members[owner];
    if (m.sent === undefined) m.sent = this.rows('SELECT 1 AS x FROM msg WHERE chat = ? AND sender = ? LIMIT 1', c.id, owner).length > 0;
    return m.sent;
  }
  rule(u, key) { return (u.privacy && u.privacy[key]) || { v: PRIVACY[key], allow: [], deny: [] }; }
  can(u, viewer, key) {
    if (u.id === viewer) return true;
    if (key !== 'forward' && u.blocked.includes(viewer)) return false;
    const r = this.rule(u, key);
    if (r.deny.includes(viewer)) return false;
    if (r.allow.includes(viewer)) return true;
    return r.v === 'all' || (r.v === 'contacts' && this.contact(u.id, viewer));
  }

  /* ---------- نمایش داده‌ها ---------- */
  pubUser(u, viewer) {
    const ok = k => this.can(u, viewer, k), ls = ok('lastSeen');
    return {
      id: u.id, username: u.username, name: u.name, bio: u.bio, verified: VERIFIED.has(u.username),
      avatar: ok('photo') ? u.avatar : '', online: ls && this.online(u.id), lastSeen: ls ? u.lastSeen : 0,
      phone: ok('phone') ? u.phone || '' : '', birthday: ok('birthday') ? u.birthday || '' : '',
    };
  }
  isAdmin(c, uid) { return c.owner === uid || c.admins.includes(uid); }
  canPost(c, uid) {
    if (c.type === 'channel') return this.isAdmin(c, uid);
    if (c.type === 'dm') {
      const o = Object.keys(c.members).find(x => x !== uid);
      return !(this.users[uid].blocked.includes(o) || this.users[o].blocked.includes(uid));
    }
    return true;
  }
  msgView(c, m, uid) {
    const f = this.users[m.from];
    const v = { ...m, chatId: c.id, sender: c.type === 'channel' ? null : { id: f.id, name: f.name, verified: VERIFIED.has(f.username) } };
    if (m.from !== uid) delete v.clientId;
    if (m.fwdId && !this.can(this.users[m.fwdId], uid, 'forward')) delete v.fwdId;
    if (m.reply) {
      // متن پاسخ‌داده‌شده ذخیره نمی‌شود تا پیامِ حذف‌شده باقی نماند
      const r = this.oneMsg(c.id, m.reply);
      v.replyPreview = r ? { name: c.type === 'channel' ? c.title : this.users[r.from].name, text: r.service || r.text.slice(0, 80) || '📎 فایل' } : { name: '', text: 'پیام حذف‌شده' };
    }
    return v;
  }
  emitMsg(c, type, m) { for (const u in c.members) if (this.sockets(u).length) this.emit(u, type, { message: this.msgView(c, m, u) }); }
  chatView(c, uid) {
    const me = c.members[uid];
    const last = this.lastMsg(c.id);
    const unread = me && c.seq > me.lastRead
      ? this.rows('SELECT COUNT(*) AS n FROM (SELECT 1 FROM msg WHERE chat = ? AND id > ? AND sender != ? LIMIT 100)', c.id, me.lastRead, uid)[0].n : 0;
    const v = {
      verified: VERIFIED.has(c.username), id: c.id, type: c.type, title: c.title, about: c.about, username: c.username, avatar: c.avatar,
      count: Object.keys(c.members).length, member: !!me, admin: this.isAdmin(c, uid), owner: c.owner === uid,
      canPost: !!me && this.canPost(c, uid), unread, lastRead: me ? me.lastRead : 0,
      ttl: c.ttl || 0, last: last ? this.msgView(c, last, uid) : null, lastTs: last ? last.ts : c.created,
      readUpto: Object.entries(c.members).reduce((a, [k, x]) => (k !== uid && x.lastRead > a ? x.lastRead : a), 0),
    };
    if (c.type === 'dm') {
      const o = this.users[Object.keys(c.members).find(x => x !== uid)];
      v.peer = this.pubUser(o, uid); v.title = o.name; v.avatar = v.peer.avatar; v.username = o.username; v.verified = v.peer.verified;
      v.blocked = this.users[uid].blocked.includes(o.id);
    }
    if (c.type === 'saved') v.title = 'پیام‌های ذخیره‌شده';
    return v;
  }
  pushChat(c) { for (const u in c.members) if (this.sockets(u).length) this.emit(u, 'chat', { chat: this.chatView(c, u) }); }

  newChat(type, owner, members, extra = {}) {
    const ttl = type === 'saved' ? 0 : this.users[owner].ttl || 0;
    const c = { id: rid(), type, title: '', about: '', username: '', avatar: '', owner, admins: [], members: {}, banned: [], seq: 0, ttl, created: Date.now(), ...extra };
    for (const m of members) c.members[m] = { joined: Date.now(), lastRead: 0 };
    this.putChat(c); this.index(c);
    return c;
  }
  addMessage(c, from, data) {
    const m = { id: ++c.seq, from, text: '', ts: Date.now(), reactions: {}, ...data };
    if (c.ttl && !m.service) {
      m.exp = m.ts + c.ttl * 1000;
      this.sql.exec('INSERT INTO expiry (at, chat, id) VALUES (?, ?, ?)', m.exp, c.id, m.id);
      this.arm(m.exp);
    }
    this.saveMsg(c.id, m);
    if (c.members[from]) { c.members[from].lastRead = m.id; if (!m.service) c.members[from].sent = true; }
    this.putChat(c);
    this.emitMsg(c, 'message', m);
    return m;
  }

  /* ---------- حذف پیام و حذف خودکار ---------- */
  async arm(at) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }
  removeMessage(c, m) {
    this.sql.exec('DELETE FROM msg WHERE chat = ? AND id = ?', c.id, m.id);
    if (m.exp) this.sql.exec('DELETE FROM expiry WHERE at = ? AND chat = ? AND id = ?', m.exp, c.id, m.id);
    if (m.file) this.release(m.file.id);
    this.emitChat(c, 'delete', { chatId: c.id, id: m.id });
  }
  async alarm() {
    const due = this.rows('SELECT at, chat, id FROM expiry WHERE at <= ? ORDER BY at LIMIT 200', Date.now());
    const touched = new Set();
    for (const r of due) {
      const c = this.chats[r.chat], m = c && this.oneMsg(c.id, r.id);
      if (m) { this.removeMessage(c, m); touched.add(c); }
      this.sql.exec('DELETE FROM expiry WHERE at = ? AND chat = ? AND id = ?', r.at, r.chat, r.id);
    }
    for (const c of touched) this.pushChat(c);
    const next = this.rows('SELECT at FROM expiry ORDER BY at LIMIT 1')[0];
    if (next) await this.ctx.storage.setAlarm(Math.max(next.at, Date.now() + 1000));
  }
  // شمارش استفاده از فایل؛ وقتی هیچ پیامی آن را ندارد پاک می‌شود
  ref(id) { const f = this.get('file', id); if (f && f.refs !== undefined) { f.refs++; this.put('file', id, f); } }
  release(id) {
    const f = this.get('file', id);
    if (!f || f.refs === undefined) return;
    f.refs--;
    const avatar = Object.values(this.users).some(u => u.avatar === id) || Object.values(this.chats).some(c => c.avatar === id);
    if (f.refs > 0 || avatar) return this.put('file', id, f);
    this.sql.exec('DELETE FROM chunk WHERE file = ?', id);
    this.del('file', id);
    this.put('meta', 'stored', Math.max(0, (this.get('meta', 'stored') || 0) - f.size));
  }
  getChat(id, uid, needMember = true) {
    const c = has(this.chats, id) ? this.chats[id] : null;
    if (!c) throw new E('گفتگو پیدا نشد', 404);
    if (!c.members[uid] && (needMember || !c.username)) throw new E('دسترسی ندارید', 403);
    return c;
  }
  findMsg(c, id) { const m = this.oneMsg(c.id, id); if (!m) throw new E('پیام پیدا نشد', 404); return m; }
  ownImage(id, uid) {
    if (id === '') return '';
    const f = typeof id === 'string' && this.get('file', id);
    if (!f || f.owner !== uid || f.kind !== 'image') throw new E('عکس نامعتبر است');
    return id;
  }
  // صاحب تیک آبی نباید نامش را آزاد کند تا دیگری آن را بگیرد
  keepVerified(old, next) { if (VERIFIED.has(old) && next !== old) throw new E('نام کاربریِ دارای تیک آبی قابل تغییر نیست'); }
  checkUsername(v, selfUser, selfChat) {
    const u = str(v, 40).replace(/^@/, '').toLowerCase();
    if (!/^[a-z][a-z0-9_]{3,31}$/.test(u)) throw new E('نام کاربری باید ۴ تا ۳۲ حرف انگلیسی، عدد یا _ باشد و با حرف شروع شود');
    if (Object.values(this.users).some(x => x.username === u && x.id !== selfUser) ||
        Object.values(this.chats).some(x => x.username === u && x.id !== selfChat)) throw new E('این نام کاربری قبلاً گرفته شده');
    return u;
  }
  async startSession(u, ua) {
    const token = rid(32);
    this.put('session', await sha(token), { uid: u.id, ts: Date.now(), created: Date.now(), ua: str(ua, 200) });
    return { token, user: this.pubUser(u, u.id) };
  }
  async auth(token) {
    const tokenHash = await sha(token), s = this.get('session', tokenHash);
    if (!s || Date.now() - s.ts > SESSION_TTL || !this.users[s.uid]) throw new E('لطفاً دوباره وارد شوید', 401);
    if (Date.now() - s.ts > 3600e3) { s.ts = Date.now(); this.put('session', tokenHash, s); }
    return { me: this.users[s.uid], tokenHash };
  }

  /* ---------- فایل‌ها ---------- */
  async upload(request, me, query) {
    this.limit('up:' + me.id, 60, 600e3);
    let stored = this.get('meta', 'stored') || 0;
    const declared = +request.headers.get('Content-Length') || 0;
    const tooBig = () => new E(`حجم فایل بیشتر از ${this.maxFile / CHUNK} مگابایت است`, 413);
    if (declared > this.maxFile) throw tooBig();
    if (stored + declared > this.maxStore) throw new E('فضای سرور پر شده است', 507);
    const type = (request.headers.get('Content-Type') || '').split(';')[0].toLowerCase();
    const kind = has(MIME, type) ? MIME[type] : 'file';
    const id = rid(16);
    const buf = new Uint8Array(CHUNK);
    let used = 0, size = 0, n = 0;
    const write = () => { this.sql.exec('INSERT INTO chunk (file, n, data) VALUES (?, ?, ?)', id, n++, buf.slice(0, used).buffer); used = 0; };
    try {
      if (!request.body) throw new E('فایل خالی است');
      for await (const part of request.body) {
        size += part.length;
        if (size > this.maxFile) throw tooBig();
        if (stored + size > this.maxStore) throw new E('فضای سرور پر شده است', 507);
        for (let at = 0; at < part.length;) {
          const take = Math.min(CHUNK - used, part.length - at);
          buf.set(part.subarray(at, at + take), used);
          used += take; at += take;
          if (used === CHUNK) write();
        }
      }
      if (used) write();
      if (!size || (declared && size !== declared)) throw new E('فایل ناقص است');
    } catch (e) {
      this.sql.exec('DELETE FROM chunk WHERE file = ?', id);
      throw e;
    }
    const name = str(query.get('name'), 120).replace(/[\u0000-\u001f\/\\"]/g, '_') || 'file';
    this.put('file', id, { id, name, size, kind, mime: kind === 'file' ? 'application/octet-stream' : type, owner: me.id, refs: 0 });
    this.put('meta', 'stored', (this.get('meta', 'stored') || 0) + size);
    return json(200, { file: { id, name, size, kind } });
  }
  serveFile(request, id) {
    const f = this.get('file', id);
    if (!f) return json(404, { error: 'فایل پیدا نشد' });
    const h = {
      'Content-Type': f.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `${f.kind === 'file' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.name.toWellFormed ? f.name.toWellFormed() : f.name).replace(/['()*]/g, '_')}`,
    };
    let start = 0, end = f.size - 1, status = 200;
    const r = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
    if (r && (r[1] || r[2])) {
      if (r[1]) { start = +r[1]; if (r[2]) end = Math.min(+r[2], end); }
      else start = Math.max(0, f.size - +r[2]);
      if (start > end || start >= f.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${f.size}` } });
      status = 206; h['Content-Range'] = `bytes ${start}-${end}/${f.size}`;
    }
    h['Content-Length'] = String(end - start + 1);
    const { readable, writable } = new FixedLengthStream(end - start + 1);
    const w = writable.getWriter();
    (async () => {
      for (let n = Math.floor(start / CHUNK); n <= Math.floor(end / CHUNK); n++) {
        const row = this.rows('SELECT data FROM chunk WHERE file = ? AND n = ?', id, n)[0];
        const base = n * CHUNK;
        await w.write(new Uint8Array(row.data).slice(Math.max(0, start - base), Math.min(CHUNK, end - base + 1)));
      }
      await w.close();
    })().catch(e => w.abort(e).catch(() => {}));
    return new Response(readable, { status, headers: h });
  }

  /* ---------- درخواست‌ها ---------- */
  async fetch(request) {
    try {
      const url = new URL(request.url), p = url.pathname, method = request.method;
      if (p.startsWith('/files/') && method === 'GET') return this.serveFile(request, p.slice(7));
      if (p === '/api/ws') return await this.openSocket(request);
      const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
      if (p === '/api/upload' && method === 'POST') return await this.upload(request, (await this.auth(token)).me, url.searchParams);
      for (const r of ROUTES) {
        const m = r.method === method && r.re.exec(p);
        if (!m) continue;
        const ctx = { params: m.slice(1), query: url.searchParams, ip: request.headers.get('CF-Connecting-IP') || 'local', ua: request.headers.get('User-Agent') || '', body: {} };
        if (!r.open) Object.assign(ctx, await this.auth(token));
        if (method !== 'GET') {
          if (+request.headers.get('Content-Length') > 65536) throw new E('درخواست بزرگ است', 413);
          const text = await request.text();
          if (text.length > 65536) throw new E('درخواست بزرگ است', 413);
          if (text) {
            try { ctx.body = JSON.parse(text); } catch { throw new E('داده نامعتبر'); }
            if (!ctx.body || typeof ctx.body !== 'object') throw new E('داده نامعتبر');
          }
        }
        return json(200, await r.fn(this, ctx));
      }
      return json(404, { error: 'پیدا نشد' });
    } catch (e) {
      if (!(e instanceof E)) console.error(e && e.stack || e);
      return json(e instanceof E ? e.code : 500, { error: e instanceof E ? e.message : 'خطای سرور (شاید سقف روزانهٔ رایگان پر شده)' });
    }
  }
}

/* ---------- مسیرهای API ---------- */
const ROUTES = [];
const route = (method, pattern, fn, open) =>
  ROUTES.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([\\w-]+)') + '$'), fn, open });

route('POST', '/api/register', async (s, { body, ip, ua }) => {
  const name = str(body.name, 40), pw = typeof body.password === 'string' ? body.password : '';
  if (!name) throw new E('نام را وارد کنید');
  if (pw.length < 6 || pw.length > 128) throw new E('رمز باید حداقل ۶ کاراکتر باشد');
  s.checkUsername(body.username);
  s.hardLimit('reg:' + ip, 30, 3600e3);
  const salt = rid(16), hash = await kdf(pw, salt);
  const username = s.checkUsername(body.username); // دوباره، بعد از وقفه
  const u = { id: rid(), username, name, bio: '', avatar: '', salt, hash, lastSeen: Date.now(), blocked: [] };
  s.putUser(u);
  s.newChat('saved', u.id, [u.id]);
  return s.startSession(u, ua);
}, true);

route('POST', '/api/login', async (s, { body, ip, ua }) => {
  const username = str(body.username, 40).replace(/^@/, '').toLowerCase().slice(0, 32);
  const key = 'login:' + ip + ':' + username;
  s.limit('loginip:' + ip, 60, 600e3);
  s.hardLimit(key, 8, 600e3);
  const u = Object.values(s.users).find(x => x.username === username);
  const hash = await kdf(String(body.password || '').slice(0, 128), u ? u.salt : 'none');
  if (!u || !same(hash, u.hash)) throw new E('نام کاربری یا رمز اشتباه است', 401);
  if (u.second) {
    if (!body.second) return { need2fa: true, hint: u.second.hint };
    s.hardLimit('second:' + u.id, 10, 600e3);
    if (!same(await kdf(String(body.second).slice(0, 64), u.second.salt), u.second.hash)) throw new E('رمز دوم اشتباه است', 401);
    s.del('rl', 'second:' + u.id);
  }
  s.del('rl', key);
  return s.startSession(u, ua);
}, true);

route('POST', '/api/logout', (s, { me, tokenHash }) => {
  s.del('session', tokenHash);
  for (const w of s.sockets(me.id)) if (w.deserializeAttachment().th === tokenHash) w.close(4001, 'logout');
  return {};
});
route('GET', '/api/me', (s, { me }) => ({ user: s.pubUser(me, me.id), maxFile: s.maxFile }));

route('PATCH', '/api/me', async (s, { me, body, tokenHash }) => {
  const next = {};
  if (body.newPassword) {
    s.hardLimit('pw:' + me.id, 8, 600e3);
    const pw = String(body.newPassword);
    if (pw.length < 6 || pw.length > 128) throw new E('رمز جدید باید حداقل ۶ کاراکتر باشد');
    if (!same(await kdf(String(body.oldPassword || '').slice(0, 128), me.salt), me.hash)) throw new E('رمز فعلی اشتباه است');
    next.salt = rid(16); next.hash = await kdf(pw, next.salt);
  }
  if ('name' in body) { next.name = str(body.name, 40); if (!next.name) throw new E('نام نمی‌تواند خالی باشد'); }
  if ('bio' in body) next.bio = str(body.bio, 160);
  if ('username' in body) { next.username = s.checkUsername(body.username, me.id); s.keepVerified(me.username, next.username); }
  if ('avatar' in body) next.avatar = s.ownImage(body.avatar, me.id);
  if ('phone' in body) {
    next.phone = latin(body.phone).replace(/[\s-]/g, '');
    if (next.phone && !/^\+?\d{7,15}$/.test(next.phone)) throw new E('شماره موبایل نامعتبر است');
  }
  if ('birthday' in body) {
    next.birthday = latin(body.birthday);
    if (next.birthday && !/^(13|14|19|20)\d\d\/(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])$/.test(next.birthday)) throw new E('تاریخ تولد را مثل ۱۳۸۰/۰۵/۱۲ بنویسید');
  }
  Object.assign(me, next); s.putUser(me);
  if (next.hash) {
    s.sql.exec("DELETE FROM kv WHERE t = 'session' AND k != ? AND json_extract(v, '$.uid') = ?", tokenHash, me.id);
    s.kick(me.id, th => th !== tokenHash);
  }
  for (const c of Object.values(s.chats)) if (c.type === 'dm' && c.members[me.id]) s.pushChat(c);
  return { user: s.pubUser(me, me.id) };
});

route('GET', '/api/search', (s, { me, query }) => {
  s.limit('search:' + me.id, 120, 60e3);
  const q = str(query.get('q'), 40).replace(/^@/, '').toLowerCase();
  if (q.length < 2) return { users: [], chats: [] };
  const hit = (...a) => a.some(x => x.toLowerCase().includes(q));
  return {
    users: Object.values(s.users).filter(u => u.id !== me.id && hit(u.username, u.name)).slice(0, 20).map(u => s.pubUser(u, me.id)),
    chats: Object.values(s.chats).filter(c => c.username && hit(c.username, c.title)).slice(0, 20).map(c => s.chatView(c, me.id))
      .map(v => (v.member ? v : { ...v, last: null })),
  };
});

route('POST', '/api/block', (s, { me, body }) => {
  if (!has(s.users, body.userId) || body.userId === me.id) throw new E('کاربر نامعتبر');
  me.blocked = me.blocked.filter(x => x !== body.userId);
  if (body.block) me.blocked.push(body.userId);
  s.putUser(me);
  for (const c of Object.values(s.chats)) if (c.type === 'dm' && c.members[me.id] && c.members[body.userId]) s.pushChat(c);
  return {};
});

route('GET', '/api/chats', (s, { me }) => ({
  chats: Object.values(s.chats).filter(c => c.members[me.id]).map(c => s.chatView(c, me.id))
    // گفتگوی خصوصیِ خالی فقط برای سازنده دیده می‌شود
    .filter(v => v.type !== 'dm' || v.last || v.owner),
}));

route('POST', '/api/chats', (s, { me, body }) => {
  if (body.type === 'dm') {
    const o = body.userId;
    if (!has(s.users, o) || o === me.id) throw new E('کاربر نامعتبر');
    let c = Object.values(s.chats).find(x => x.type === 'dm' && x.members[me.id] && x.members[o]);
    if (!c) { s.limit('dm:' + me.id, 60, 3600e3); c = s.newChat('dm', me.id, [me.id, o]); }
    return { chat: s.chatView(c, me.id) };
  }
  if (body.type !== 'group' && body.type !== 'channel') throw new E('نوع نامعتبر');
  s.limit('mk:' + me.id, 20, 3600e3);
  const title = str(body.title, 60);
  if (!title) throw new E('نام را وارد کنید');
  const extra = { title, about: str(body.about, 200), avatar: s.ownImage(body.avatar || '', me.id) };
  if (body.username) extra.username = s.checkUsername(body.username);
  const members = new Set([me.id]);
  let skipped = 0;
  for (const u of Array.isArray(body.members) ? body.members.slice(0, 200) : [])
    if (has(s.users, u)) { if (s.can(s.users[u], me.id, 'invite')) members.add(u); else skipped++; }
  const c = s.newChat(body.type, me.id, [...members], extra);
  s.addMessage(c, me.id, { service: body.type === 'group' ? 'گروه ساخته شد' : 'کانال ساخته شد' });
  s.pushChat(c);
  return { chat: s.chatView(c, me.id), skipped };
});

route('GET', '/api/chats/:id', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id, false);
  const showMembers = c.type === 'group' ? !!c.members[me.id] : s.isAdmin(c, me.id);
  return {
    chat: s.chatView(c, me.id),
    members: showMembers ? Object.keys(c.members).map(u => ({ ...s.pubUser(s.users[u], me.id), role: c.owner === u ? 'owner' : c.admins.includes(u) ? 'admin' : '' })) : [],
  };
});

route('PATCH', '/api/chats/:id', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (!['group', 'channel'].includes(c.type) || !s.isAdmin(c, me.id)) throw new E('فقط مدیر', 403);
  const next = {};
  if ('title' in body) { next.title = str(body.title, 60); if (!next.title) throw new E('نام خالی است'); }
  if ('about' in body) next.about = str(body.about, 200);
  if ('avatar' in body) next.avatar = s.ownImage(body.avatar, me.id);
  if ('username' in body) { next.username = body.username ? s.checkUsername(body.username, null, c.id) : ''; s.keepVerified(c.username, next.username); }
  Object.assign(c, next); s.putChat(c); s.pushChat(c);
  return { chat: s.chatView(c, me.id) };
});

route('POST', '/api/chats/:id/join', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id, false);
  if (!c.members[me.id]) {
    if (c.banned.includes(me.id)) throw new E('شما از این گفتگو حذف شده‌اید', 403);
    c.members[me.id] = { joined: Date.now(), lastRead: c.seq }; s.putChat(c);
    if (c.type === 'group') s.addMessage(c, me.id, { service: me.name + ' عضو شد' });
    s.pushChat(c);
  }
  return { chat: s.chatView(c, me.id) };
});

route('POST', '/api/chats/:id/leave', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id);
  if (c.type !== 'group' && c.type !== 'channel') throw new E('امکان‌پذیر نیست');
  if (c.owner === me.id) throw new E('سازنده نمی‌تواند خارج شود؛ می‌توانید حذفش کنید');
  delete c.members[me.id]; c.admins = c.admins.filter(x => x !== me.id); s.putChat(c);
  if (c.type === 'group') s.addMessage(c, me.id, { service: me.name + ' خارج شد' });
  s.emit(me.id, 'removed', { chatId: c.id });
  s.pushChat(c);
  return {};
});

route('POST', '/api/chats/:id/members', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (!['group', 'channel'].includes(c.type) || !s.isAdmin(c, me.id)) throw new E('فقط مدیر', 403);
  const u = body.userId;
  if (!has(s.users, u) || u === c.owner || u === me.id) throw new E('کاربر نامعتبر');
  if (body.action === 'add') {
    if (!c.members[u] && !s.can(s.users[u], me.id, 'invite')) throw new E('تنظیمات حریم خصوصی این کاربر اجازهٔ افزودن نمی‌دهد');
    c.banned = c.banned.filter(x => x !== u);
    if (!c.members[u]) {
      c.members[u] = { joined: Date.now(), lastRead: c.seq };
      if (c.type === 'group') s.addMessage(c, me.id, { service: s.users[u].name + ' اضافه شد' });
    }
  } else if (body.action === 'remove') {
    if (c.admins.includes(u) && c.owner !== me.id) throw new E('فقط سازنده می‌تواند مدیر را حذف کند', 403);
    delete c.members[u]; c.admins = c.admins.filter(x => x !== u);
    if (!c.banned.includes(u)) c.banned.push(u);
    s.emit(u, 'removed', { chatId: c.id });
  } else if (body.action === 'admin' || body.action === 'unadmin') {
    if (c.owner !== me.id || !c.members[u]) throw new E('فقط سازنده', 403);
    c.admins = c.admins.filter(x => x !== u);
    if (body.action === 'admin') c.admins.push(u);
  } else throw new E('عملیات نامعتبر');
  s.putChat(c); s.pushChat(c);
  return {};
});

route('DELETE', '/api/chats/:id', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id);
  if (c.type === 'saved' || (c.type !== 'dm' && c.owner !== me.id)) throw new E('اجازه ندارید', 403);
  s.emitChat(c, 'removed', { chatId: c.id });
  delete s.chats[c.id]; s.del('chat', c.id);
  if (c.type === 'dm') s.dms.delete(Object.keys(c.members).sort().join('|'));
  const files = s.rows("SELECT json_extract(body, '$.file.id') AS f FROM msg WHERE chat = ? AND f IS NOT NULL", c.id);
  s.sql.exec('DELETE FROM msg WHERE chat = ?', c.id);
  for (const r of files) s.release(r.f);
  return {};
});

route('GET', '/api/chats/:id/messages', (s, { me, params, query }) => {
  const c = s.getChat(params[0], me.id, false);
  const before = Math.floor(+query.get('before') || 0) || c.seq + 1;
  const all = s.rows('SELECT body FROM msg WHERE chat = ? AND id < ? ORDER BY id DESC LIMIT 41', c.id, before);
  const now = Date.now();
  return { messages: all.slice(0, 40).reverse().map(r => JSON.parse(r.body)).filter(m => !m.exp || m.exp > now).map(m => s.msgView(c, m, me.id)), more: all.length > 40 };
});

route('POST', '/api/chats/:id/messages', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (!s.canPost(c, me.id)) throw new E('اجازه ارسال ندارید', 403);
  s.limit('msg:' + me.id, 90, 60e3);
  const data = { text: str(body.text, 4000) };
  const cid = str(body.clientId, 40);
  if (cid) {
    const dup = s.rows('SELECT body FROM (SELECT * FROM msg WHERE chat = ? ORDER BY id DESC LIMIT 20) WHERE sender = ? AND cid = ?', c.id, me.id, cid)[0];
    if (dup) return { message: s.msgView(c, JSON.parse(dup.body), me.id) };
    data.clientId = cid;
  }
  if (body.fileId) {
    const f = typeof body.fileId === 'string' && s.get('file', body.fileId);
    if (!f || f.owner !== me.id) throw new E('فایل نامعتبر است');
    data.file = { id: f.id, name: f.name, size: f.size, kind: f.kind };
  }
  if (!data.text && !data.file) throw new E('پیام خالی است');
  const r = body.reply && s.oneMsg(c.id, body.reply);
  if (r) data.reply = r.id;
  if (data.file) s.ref(data.file.id);
  return { message: s.msgView(c, s.addMessage(c, me.id, data), me.id) };
});

route('PATCH', '/api/chats/:id/messages/:mid', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id), m = s.findMsg(c, params[1]);
  if (m.from !== me.id || m.service || m.fwd || !s.canPost(c, me.id)) throw new E('اجازه ندارید', 403);
  const text = str(body.text, 4000);
  if (!text && !m.file) throw new E('پیام خالی است');
  m.text = text; m.edited = true; s.saveMsg(c.id, m);
  s.emitMsg(c, 'update', m);
  return {};
});
route('DELETE', '/api/chats/:id/messages/:mid', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id), m = s.findMsg(c, params[1]);
  const allowed = m.from === me.id || c.type === 'dm' || c.type === 'saved' || s.isAdmin(c, me.id);
  if (!allowed) throw new E('اجازه ندارید', 403);
  s.removeMessage(c, m);
  s.pushChat(c);
  return {};
});
route('POST', '/api/chats/:id/messages/:mid/react', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id), m = s.findMsg(c, params[1]);
  const e = body.emoji;
  if (!['👍', '❤️', '😂', '😮', '😢', '🔥'].includes(e)) throw new E('نامعتبر');
  s.limit('react:' + me.id, 120, 60e3);
  const had = (m.reactions[e] || []).includes(me.id);
  for (const k in m.reactions) {
    m.reactions[k] = m.reactions[k].filter(x => x !== me.id);
    if (!m.reactions[k].length) delete m.reactions[k];
  }
  if (!had) (m.reactions[e] = m.reactions[e] || []).push(me.id);
  s.saveMsg(c.id, m); s.emitMsg(c, 'update', m);
  return {};
});

route('POST', '/api/chats/:id/forward', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (!s.canPost(c, me.id)) throw new E('اجازه ارسال ندارید', 403);
  s.limit('msg:' + me.id, 90, 60e3);
  const src = s.getChat(body.fromChat, me.id, false), m = s.findMsg(src, body.messageId);
  if (m.service) throw new E('قابل هدایت نیست');
  const data = { text: m.text, file: m.file };
  if (m.fwd) { data.fwd = m.fwd; data.fwdId = m.fwdId; }
  else if (src.type === 'channel') data.fwd = src.title;
  else { data.fwd = s.users[m.from].name; data.fwdId = m.from; }
  if (m.file) s.ref(m.file.id);
  s.addMessage(c, me.id, data);
  return {};
});

route('POST', '/api/chats/:id/read', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  const upto = Math.min(Math.floor(+body.upto || 0), c.seq);
  if (upto > c.members[me.id].lastRead) {
    c.members[me.id].lastRead = upto; s.putChat(c);
    if (c.type !== 'channel') s.emitChat(c, 'read', { chatId: c.id, userId: me.id, upto });
  }
  return {};
});

route('POST', '/api/chats/:id/typing', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id);
  s.limit('typing:' + me.id, 60, 60e3);
  if (c.type !== 'channel' && s.canPost(c, me.id)) s.emitChat(c, 'typing', { chatId: c.id, name: me.name }, me.id);
  return {};
});

route('POST', '/api/chats/:id/ttl', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (c.type === 'saved' || !(c.type === 'dm' ? s.canPost(c, me.id) : s.isAdmin(c, me.id))) throw new E('اجازه ندارید', 403);
  if (!has(TTL, String(body.ttl))) throw new E('زمان نامعتبر');
  s.limit('ttl:' + me.id, 20, 600e3);
  c.ttl = +body.ttl; s.putChat(c);
  s.addMessage(c, me.id, { service: 'حذف خودکار پیام‌ها: ' + TTL[c.ttl] });
  s.pushChat(c);
  return {};
});

/* ---------- تنظیمات حساب ---------- */
route('GET', '/api/settings', (s, { me }) => {
  const brief = ids => ids.filter(i => s.users[i]).map(i => s.pubUser(s.users[i], me.id));
  const privacy = {};
  for (const k in PRIVACY) { const r = s.rule(me, k); privacy[k] = { v: r.v, allow: brief(r.allow), deny: brief(r.deny) }; }
  return {
    privacy, ttl: me.ttl || 0, twofa: { on: !!me.second, hint: me.second ? me.second.hint : '' }, blocked: brief(me.blocked),
    sessions: s.sessionRows(me.id).filter(r => Date.now() - JSON.parse(r.v).ts <= SESSION_TTL).length,
  };
});

route('PATCH', '/api/settings', (s, { me, body }) => {
  if ('ttl' in body) {
    if (!has(TTL, String(body.ttl))) throw new E('زمان نامعتبر');
    me.ttl = +body.ttl;
  }
  if ('key' in body) {
    if (!has(PRIVACY, body.key) || !['all', 'contacts', 'none'].includes(body.v)) throw new E('تنظیم نامعتبر');
    const ids = a => [...new Set(Array.isArray(a) ? a : [])].filter(i => has(s.users, i) && i !== me.id).slice(0, 100);
    const deny = ids(body.deny);
    me.privacy = { ...me.privacy, [body.key]: { v: body.v, allow: ids(body.allow).filter(i => !deny.includes(i)), deny } };
  }
  s.putUser(me);
  if ('key' in body) {
    for (const c of Object.values(s.chats)) if (c.type === 'dm' && c.members[me.id]) s.pushChat(c);
  }
  return {};
});

route('POST', '/api/2fa', async (s, { me, body }) => {
  s.hardLimit('2fa:' + me.id, 8, 600e3);
  if (!same(await kdf(String(body.password || '').slice(0, 128), me.salt), me.hash)) throw new E('رمز عبور اشتباه است');
  if (me.second && !same(await kdf(String(body.current || '').slice(0, 64), me.second.salt), me.second.hash)) throw new E('رمز دوم فعلی اشتباه است');
  if (body.off) delete me.second;
  else {
    const pw = String(body.second || ''), hint = str(body.hint, 60);
    if (pw.length < 4 || pw.length > 64) throw new E('رمز دوم باید ۴ تا ۶۴ کاراکتر باشد');
    if (pw === body.password) throw new E('رمز دوم باید با رمز اصلی فرق داشته باشد');
    if (hint.includes(pw)) throw new E('راهنما نباید خود رمز را داشته باشد');
    const salt = rid(16);
    me.second = { salt, hash: await kdf(pw, salt), hint };
  }
  s.putUser(me); s.del('rl', '2fa:' + me.id);
  return {};
});

route('GET', '/api/sessions', (s, { me, tokenHash }) => ({
  sessions: s.sessionRows(me.id).map(r => ({ k: r.k, ...JSON.parse(r.v) })).filter(x => Date.now() - x.ts <= SESSION_TTL)
    .map(x => ({ id: x.k.slice(0, 20), device: device(x.ua), ts: x.ts, current: x.k === tokenHash }))
    .sort((a, b) => b.current - a.current || b.ts - a.ts),
}));
route('POST', '/api/sessions/end', (s, { me, tokenHash, body }) => {
  const gone = new Set(s.sessionRows(me.id).map(r => r.k).filter(k => k !== tokenHash && (body.all === true || k.slice(0, 20) === body.id)));
  for (const k of gone) s.del('session', k);
  s.kick(me.id, th => gone.has(th));
  return {};
});
