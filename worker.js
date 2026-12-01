/* گپینو — نسخهٔ Cloudflare (Worker + Durable Object با دیتابیس SQLite) */
import HTML from './index.html';

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="24" fill="#0f766e"/><path d="M50 22c-18 0-32 11-32 26 0 8 4 15 11 20l-3 12 14-7c3 1 7 1 10 1 18 0 32-11 32-26S68 22 50 22z" fill="#fff"/></svg>';
const MANIFEST = { name: 'گپینو', short_name: 'گپینو', start_url: '/', display: 'standalone', background_color: '#0f766e', theme_color: '#0f766e', dir: 'rtl', lang: 'fa', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] };

export default {
  async fetch(request, env) {
    const p = new URL(request.url).pathname;
    if (p.startsWith('/api/') || p.startsWith('/files/'))
      return env.CHAT.get(env.CHAT.idFromName('main'), { locationHint: 'eeur' }).fetch(request);
    if (p === '/' || p === '/index.html')
      return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
    if (p === '/icon.svg') return new Response(ICON, { headers: { 'Content-Type': 'image/svg+xml' } });
    if (p === '/manifest.json') return json(200, MANIFEST);
    return json(404, { error: 'پیدا نشد' });
  },
};

/* ---------- تیک آبی ---------- */
// نام کاربری‌هایی که تیک آبی دارند (بدون @ و با حروف کوچک)
const VERIFIED = new Set(['trirangram', 'sajad']);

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
    this.users = this.loadAll('user');
    this.chats = this.loadAll('chat');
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
    const seen = new Set();
    for (const c of Object.values(this.chats))
      if (c.type === 'dm' && c.members[uid]) for (const o in c.members) if (o !== uid) seen.add(o);
    for (const o of seen) this.emit(o, 'presence', { userId: uid, online: isOnline, lastSeen: this.users[uid].lastSeen });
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
  kick(uid, keep) {
    for (const w of this.sockets(uid)) if (w.deserializeAttachment().th !== keep) try { w.close(4001, 'logout'); } catch {}
  }

  /* ---------- نمایش داده‌ها ---------- */
  pubUser(u) { return { verified: VERIFIED.has(u.username), id: u.id, username: u.username, name: u.name, bio: u.bio, avatar: u.avatar, online: this.online(u.id), lastSeen: u.lastSeen }; }
  isAdmin(c, uid) { return c.owner === uid || c.admins.includes(uid); }
  canPost(c, uid) {
    if (c.type === 'channel') return this.isAdmin(c, uid);
    if (c.type === 'dm') {
      const o = Object.keys(c.members).find(x => x !== uid);
      return !(this.users[uid].blocked.includes(o) || this.users[o].blocked.includes(uid));
    }
    return true;
  }
  msgView(c, m) {
    const f = this.users[m.from];
    return { ...m, chatId: c.id, sender: c.type === 'channel' ? null : { verified: VERIFIED.has(f.username), id: f.id, name: f.name, avatar: f.avatar } };
  }
  chatView(c, uid) {
    const me = c.members[uid];
    const last = this.lastMsg(c.id);
    const unread = me && c.seq > me.lastRead
      ? this.rows('SELECT COUNT(*) AS n FROM (SELECT 1 FROM msg WHERE chat = ? AND id > ? AND sender != ? LIMIT 100)', c.id, me.lastRead, uid)[0].n : 0;
    const v = {
      verified: VERIFIED.has(c.username), id: c.id, type: c.type, title: c.title, about: c.about, username: c.username, avatar: c.avatar,
      count: Object.keys(c.members).length, member: !!me, admin: this.isAdmin(c, uid), owner: c.owner === uid,
      canPost: !!me && this.canPost(c, uid), unread, lastRead: me ? me.lastRead : 0,
      last: last ? this.msgView(c, last) : null, lastTs: last ? last.ts : c.created,
      readUpto: Object.entries(c.members).reduce((a, [k, x]) => (k !== uid && x.lastRead > a ? x.lastRead : a), 0),
    };
    if (c.type === 'dm') {
      const o = this.users[Object.keys(c.members).find(x => x !== uid)];
      v.peer = this.pubUser(o); v.title = o.name; v.avatar = o.avatar; v.username = o.username; v.verified = v.peer.verified;
      v.blocked = this.users[uid].blocked.includes(o.id);
    }
    if (c.type === 'saved') v.title = 'پیام‌های ذخیره‌شده';
    return v;
  }
  pushChat(c) { for (const u in c.members) if (this.sockets(u).length) this.emit(u, 'chat', { chat: this.chatView(c, u) }); }

  newChat(type, owner, members, extra = {}) {
    const c = { id: rid(), type, title: '', about: '', username: '', avatar: '', owner, admins: [], members: {}, banned: [], seq: 0, created: Date.now(), ...extra };
    for (const m of members) c.members[m] = { joined: Date.now(), lastRead: 0 };
    this.putChat(c);
    return c;
  }
  addMessage(c, from, data) {
    const m = { id: ++c.seq, from, text: '', ts: Date.now(), reactions: {}, ...data };
    this.saveMsg(c.id, m);
    if (c.members[from]) c.members[from].lastRead = m.id;
    this.putChat(c);
    this.emitChat(c, 'message', { message: this.msgView(c, m) });
    return m;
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
  async startSession(u) {
    const token = rid(32);
    this.put('session', await sha(token), { uid: u.id, ts: Date.now() });
    return { token, user: this.pubUser(u) };
  }
  async auth(token) {
    const tokenHash = await sha(token), s = this.get('session', tokenHash);
    if (!s || Date.now() - s.ts > SESSION_TTL || !this.users[s.uid]) throw new E('لطفاً دوباره وارد شوید', 401);
    if (Date.now() - s.ts > 864e5) { s.ts = Date.now(); this.put('session', tokenHash, s); }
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
    this.put('file', id, { id, name, size, kind, mime: kind === 'file' ? 'application/octet-stream' : type, owner: me.id });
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
        const ctx = { params: m.slice(1), query: url.searchParams, ip: request.headers.get('CF-Connecting-IP') || 'local', body: {} };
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

route('POST', '/api/register', async (s, { body, ip }) => {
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
  return s.startSession(u);
}, true);

route('POST', '/api/login', async (s, { body, ip }) => {
  const username = str(body.username, 40).replace(/^@/, '').toLowerCase().slice(0, 32);
  const key = 'login:' + ip + ':' + username;
  s.limit('loginip:' + ip, 60, 600e3);
  s.hardLimit(key, 8, 600e3);
  const u = Object.values(s.users).find(x => x.username === username);
  const hash = await kdf(String(body.password || '').slice(0, 128), u ? u.salt : 'none');
  if (!u || !same(hash, u.hash)) throw new E('نام کاربری یا رمز اشتباه است', 401);
  s.del('rl', key);
  return s.startSession(u);
}, true);

route('POST', '/api/logout', (s, { me, tokenHash }) => {
  s.del('session', tokenHash);
  for (const w of s.sockets(me.id)) if (w.deserializeAttachment().th === tokenHash) w.close(4001, 'logout');
  return {};
});
route('GET', '/api/me', (s, { me }) => ({ user: s.pubUser(me), maxFile: s.maxFile }));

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
  Object.assign(me, next); s.putUser(me);
  if (next.hash) {
    s.sql.exec("DELETE FROM kv WHERE t = 'session' AND k != ? AND json_extract(v, '$.uid') = ?", tokenHash, me.id);
    s.kick(me.id, tokenHash);
  }
  for (const c of Object.values(s.chats)) if (c.type === 'dm' && c.members[me.id]) s.pushChat(c);
  return { user: s.pubUser(me) };
});

route('GET', '/api/search', (s, { me, query }) => {
  s.limit('search:' + me.id, 120, 60e3);
  const q = str(query.get('q'), 40).replace(/^@/, '').toLowerCase();
  if (q.length < 2) return { users: [], chats: [] };
  const hit = (...a) => a.some(x => x.toLowerCase().includes(q));
  return {
    users: Object.values(s.users).filter(u => u.id !== me.id && hit(u.username, u.name)).slice(0, 20).map(u => s.pubUser(u)),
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
  for (const u of Array.isArray(body.members) ? body.members.slice(0, 200) : [])
    if (has(s.users, u) && !s.users[u].blocked.includes(me.id)) members.add(u);
  const c = s.newChat(body.type, me.id, [...members], extra);
  s.addMessage(c, me.id, { service: body.type === 'group' ? 'گروه ساخته شد' : 'کانال ساخته شد' });
  s.pushChat(c);
  return { chat: s.chatView(c, me.id) };
});

route('GET', '/api/chats/:id', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id, false);
  const showMembers = c.type === 'group' ? !!c.members[me.id] : s.isAdmin(c, me.id);
  return {
    chat: s.chatView(c, me.id),
    members: showMembers ? Object.keys(c.members).map(u => ({ ...s.pubUser(s.users[u]), role: c.owner === u ? 'owner' : c.admins.includes(u) ? 'admin' : '' })) : [],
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
    if (s.users[u].blocked.includes(me.id)) throw new E('نمی‌توانید این کاربر را اضافه کنید');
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
  s.sql.exec('DELETE FROM msg WHERE chat = ?', c.id);
  return {};
});

route('GET', '/api/chats/:id/messages', (s, { me, params, query }) => {
  const c = s.getChat(params[0], me.id, false);
  const before = Math.floor(+query.get('before') || 0) || c.seq + 1;
  const all = s.rows('SELECT body FROM msg WHERE chat = ? AND id < ? ORDER BY id DESC LIMIT 41', c.id, before);
  return { messages: all.slice(0, 40).reverse().map(r => s.msgView(c, JSON.parse(r.body))), more: all.length > 40 };
});

route('POST', '/api/chats/:id/messages', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (!s.canPost(c, me.id)) throw new E('اجازه ارسال ندارید', 403);
  s.limit('msg:' + me.id, 90, 60e3);
  const data = { text: str(body.text, 4000) };
  const cid = str(body.clientId, 40);
  if (cid) {
    const dup = s.rows('SELECT body FROM (SELECT * FROM msg WHERE chat = ? ORDER BY id DESC LIMIT 20) WHERE sender = ? AND cid = ?', c.id, me.id, cid)[0];
    if (dup) return { message: s.msgView(c, JSON.parse(dup.body)) };
    data.clientId = cid;
  }
  if (body.fileId) {
    const f = typeof body.fileId === 'string' && s.get('file', body.fileId);
    if (!f || f.owner !== me.id) throw new E('فایل نامعتبر است');
    data.file = { id: f.id, name: f.name, size: f.size, kind: f.kind };
  }
  if (!data.text && !data.file) throw new E('پیام خالی است');
  const r = body.reply && s.oneMsg(c.id, body.reply);
  if (r) {
    data.reply = r.id;
    data.replyPreview = { name: c.type === 'channel' ? c.title : s.users[r.from].name, text: r.text.slice(0, 80) || (r.file ? '📎 فایل' : '') };
  }
  return { message: s.msgView(c, s.addMessage(c, me.id, data)) };
});

route('PATCH', '/api/chats/:id/messages/:mid', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id), m = s.findMsg(c, params[1]);
  if (m.from !== me.id || m.service || m.fwd || !s.canPost(c, me.id)) throw new E('اجازه ندارید', 403);
  const text = str(body.text, 4000);
  if (!text && !m.file) throw new E('پیام خالی است');
  m.text = text; m.edited = true; s.saveMsg(c.id, m);
  s.emitChat(c, 'update', { message: s.msgView(c, m) });
  return {};
});
route('DELETE', '/api/chats/:id/messages/:mid', (s, { me, params }) => {
  const c = s.getChat(params[0], me.id), m = s.findMsg(c, params[1]);
  const allowed = m.from === me.id || c.type === 'dm' || c.type === 'saved' || s.isAdmin(c, me.id);
  if (!allowed) throw new E('اجازه ندارید', 403);
  s.sql.exec('DELETE FROM msg WHERE chat = ? AND id = ?', c.id, m.id);
  s.emitChat(c, 'delete', { chatId: c.id, id: m.id });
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
  s.saveMsg(c.id, m); s.emitChat(c, 'update', { message: s.msgView(c, m) });
  return {};
});

route('POST', '/api/chats/:id/forward', (s, { me, params, body }) => {
  const c = s.getChat(params[0], me.id);
  if (!s.canPost(c, me.id)) throw new E('اجازه ارسال ندارید', 403);
  s.limit('msg:' + me.id, 90, 60e3);
  const src = s.getChat(body.fromChat, me.id, false), m = s.findMsg(src, body.messageId);
  if (m.service) throw new E('قابل هدایت نیست');
  s.addMessage(c, me.id, { text: m.text, file: m.file, fwd: m.fwd || (src.type === 'channel' ? src.title : s.users[m.from].name) });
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
