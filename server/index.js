import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { GameRoom } from './game.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const actions = new Set(['ready', 'start', 'look', 'call', 'raise', 'fold', 'compare', 'refill']);
const MAX_CHAT_HISTORY = 50;

function cleanChat(value) {
  if (typeof value !== 'string') throw new Error('请输入聊天内容');
  const text = value.replace(/[\r\n\t\u2028\u2029]+/g, ' ').trim();
  if (!text || [...text].length > 200 || /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    throw new Error('消息须为 1–200 个可见字符');
  }
  return text;
}

function integer(value, fallback, min, max, name) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name} 配置无效`);
  return number;
}

export function readConfig(env = process.env) {
  const allowedOrigins = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const origin of allowedOrigins) {
    const url = new URL(origin);
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin) throw new Error('ALLOWED_ORIGINS 必须是完整源地址（不带路径或末尾斜杠）');
  }
  return {
    port: integer(env.PORT, 3000, 0, 65535, 'PORT'),
    host: env.HOST || '0.0.0.0', allowedOrigins,
    turnMs: integer(env.TURN_TIMEOUT_MS, 30000, 1000, 120000, 'TURN_TIMEOUT_MS'),
    reconnectGraceMs: integer(env.RECONNECT_GRACE_MS, 120000, 1000, 86400000, 'RECONNECT_GRACE_MS'),
    roomIdleMs: integer(env.ROOM_IDLE_MS, 3600000, 60000, 86400000, 'ROOM_IDLE_MS'),
    maxRooms: integer(env.MAX_ROOMS, 500, 1, 10000, 'MAX_ROOMS'),
    maxSessions: integer(env.MAX_SESSIONS, 5000, 2, 100000, 'MAX_SESSIONS'),
  };
}

export function createApp(overrides = {}) {
  const config = { ...readConfig(), ...overrides };
  const chatIntervalMs = overrides.chatIntervalMs ?? 1000;
  const rooms = new Map();
  const sessions = new Map();
  const assetRoot = existsSync(resolve(root, 'dist/index.html')) ? resolve(root, 'dist') : resolve(root, 'public');
  const assets = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/index.html', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
    ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ]);
  const server = createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    // Explicit WebSocket schemes also support browsers that do not map 'self' to ws(s).
    const host = req.headers.host || '';
    const socketSources = /^[a-zA-Z0-9.\[\]:-]{1,260}$/.test(host) ? ` ws://${host} wss://${host}` : '';
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'${socketSources}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
    res.setHeader('Cache-Control', 'no-cache');
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; } catch { res.writeHead(400); res.end(); return; }
    if (path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true }));
      return;
    }
    const asset = assets.get(path);
    if (!asset) { res.writeHead(404); res.end('Not found'); return; }
    try {
      const body = readFileSync(resolve(assetRoot, asset[0]));
      res.writeHead(200, { 'Content-Type': asset[1] });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { res.writeHead(503); res.end('页面尚未准备好'); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const reject = (status) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    if (req.url !== '/ws') { reject('404 Not Found'); return; }
    // Browsers always send Origin. Non-browser clients are permitted without it.
    const origin = req.headers.origin;
    let valid = !origin;
    if (origin) {
      try {
        const url = new URL(origin);
        valid = config.allowedOrigins.length ? config.allowedOrigins.includes(origin)
          : ['http:', 'https:'].includes(url.protocol) && url.origin === origin && url.host === req.headers.host;
      } catch { valid = false; }
    }
    if (!valid) { reject('403 Forbidden'); return; }
    if (wss.clients.size >= config.maxSessions) { reject('503 Service Unavailable'); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });

  const send = (ws, data) => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 1024 * 1024) { ws.terminate(); return; }
    ws.send(JSON.stringify(data));
  };
  function sendToRoom(entry, messageFor) {
    for (const session of sessions.values()) {
      if (session.roomId === entry.game.id && session.ws?.readyState === WebSocket.OPEN) {
        send(session.ws, messageFor(session));
      }
    }
  }
  function broadcast(entry) {
    const serverTime = Date.now();
    sendToRoom(entry, session => ({
      type: 'state',
      room: { ...entry.game.viewFor(session.id), chat: entry.chat },
      serverTime,
    }));
  }
  function kick(entry, host, targetId, now) {
    entry.game.kick(host.id, targetId, now);
    for (const target of sessions.values()) {
      if (target.id !== targetId || target.roomId !== entry.game.id) continue;
      target.roomId = null;
      target.kickedFrom.add(entry);
      const notice = { type: 'kicked', message: '你已被房主移出房间' };
      if (target.ws?.readyState === WebSocket.OPEN) send(target.ws, notice);
      else target.kickNotice = notice;
      break;
    }
    entry.updatedAt = now;
    broadcast(entry);
  }
  function chat(entry, session, value, now) {
    const text = cleanChat(value);
    if (now - (session.lastChatAt ?? -Infinity) < chatIntervalMs) throw new Error('消息发得太快，请稍等一秒');
    const player = entry.game.player(session.id);
    session.lastChatAt = now;
    const message = { id: ++entry.chatSequence, playerId: player.id, name: player.name, text, at: now };
    entry.chat.push(message);
    if (entry.chat.length > MAX_CHAT_HISTORY) entry.chat.shift();
    entry.updatedAt = now;
    sendToRoom(entry, () => ({ type: 'chat', roomId: entry.game.id, message }));
  }
  function leave(session) {
    const entry = rooms.get(session.roomId);
    session.roomId = null;
    if (entry) {
      entry.game.removePlayer(session.id);
      entry.updatedAt = Date.now();
      if (!entry.game.players.length) rooms.delete(entry.game.id);
      else broadcast(entry);
    }
  }
  function cleanName(value) {
    if (typeof value !== 'string') throw new Error('请输入昵称');
    const name = value.trim();
    if (!name || [...name].length > 12 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error('昵称需为 1–12 个可见字符');
    return name;
  }

  wss.on('connection', ws => {
    let session = null;
    let credits = 30;
    let lastMessage = Date.now();
    ws.alive = true;
    const helloTimer = setTimeout(() => { if (!session) ws.close(1008, '请先建立会话'); }, 10000);
    helloTimer.unref();
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('message', (raw, binary) => {
      const now = Date.now();
      credits = Math.min(30, credits + (now - lastMessage) / 200);
      lastMessage = now;
      if (--credits < 0) { ws.close(1008, '操作过于频繁，请稍后重连'); return; }
      let message;
      try {
        if (binary) throw new Error();
        message = JSON.parse(raw.toString());
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error();
      } catch { send(ws, { type: 'error', message: '消息格式无效' }); return; }
      if (message.type === 'hello') {
        if (session) { send(ws, { type: 'error', message: '会话已建立' }); return; }
        session = typeof message.token === 'string' ? sessions.get(message.token) : null;
        if (session && !session.ws && now - session.disconnectedAt >= config.reconnectGraceMs) {
          leave(session); sessions.delete(session.token); session = null;
        }
        if (!session) {
          if (sessions.size >= config.maxSessions) { ws.close(1013, '当前访问人数较多'); return; }
          session = {
            token: randomBytes(32).toString('hex'), id: randomUUID(), roomId: null, ws: null,
            receipts: new Map(), kickedFrom: new WeakSet(),
          };
          sessions.set(session.token, session);
        }
        if (session.ws && session.ws !== ws) {
          send(session.ws, { type: 'replaced' }); session.ws.close(4001, '会话已在其他页面打开');
        }
        session.ws = ws;
        session.disconnectedAt = null;
        clearTimeout(helloTimer);
        const entry = rooms.get(session.roomId);
        if (!entry) session.roomId = null;
        send(ws, { type: 'welcome', token: session.token, playerId: session.id, roomId: session.roomId });
        if (entry) { entry.game.setConnected(session.id, true); broadcast(entry); }
        else if (session.kickNotice) {
          send(ws, session.kickNotice);
          session.kickNotice = null;
        }
        return;
      }
      const requestId = message.requestId;
      if (!session || session.ws !== ws) { send(ws, { type: 'error', requestId, message: '请先连接游戏服务器' }); return; }
      if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 80) {
        send(ws, { type: 'error', message: '请求编号无效' }); return;
      }
      if (session.receipts.has(requestId)) { send(ws, session.receipts.get(requestId)); return; }
      let reply;
      try {
        if (message.type === 'create' || message.type === 'join') {
          if (session.roomId) throw new Error('请先离开当前房间');
          const name = cleanName(message.name);
          let entry;
          if (message.type === 'create') {
            if (rooms.size >= config.maxRooms) throw new Error('房间已满，请稍后再试');
            let id;
            do { id = String(randomInt(100000, 1000000)); } while (rooms.has(id));
            entry = {
              game: new GameRoom({ id, turnMs: config.turnMs, revealMs: config.revealMs }),
              updatedAt: now, chat: [], chatSequence: 0,
            };
            entry.game.addPlayer({ id: session.id, name, connected: true });
            rooms.set(id, entry);
          } else {
            if (typeof message.roomId !== 'string' || !/^\d{6}$/.test(message.roomId)) throw new Error('请输入 6 位房间号');
            entry = rooms.get(message.roomId);
            if (!entry) throw new Error('房间不存在或已过期');
            if (session.kickedFrom.has(entry)) throw new Error('你已被房主移出，无法重新加入此房间');
            entry.game.addPlayer({ id: session.id, name, connected: true });
          }
          session.roomId = entry.game.id;
          entry.updatedAt = now;
          broadcast(entry);
        } else if (message.type === 'leave') {
          leave(session); send(ws, { type: 'left' });
        } else if (actions.has(message.type) || message.type === 'kick' || message.type === 'chat') {
          const entry = rooms.get(session.roomId);
          if (!entry) throw new Error('请先创建或加入房间');
          if (message.type === 'chat') chat(entry, session, message.text, now);
          else if (message.type === 'kick') kick(entry, session, message.targetId, now);
          else {
            try { entry.game.action(session.id, message, now); }
            finally { broadcast(entry); }
            entry.updatedAt = now;
          }
        } else throw new Error('不支持的操作');
        reply = { type: 'ack', requestId };
      } catch (error) {
        reply = { type: 'error', requestId, message: error.message || '操作失败，请重试' };
      }
      session.receipts.set(requestId, reply);
      if (session.receipts.size > 100) session.receipts.delete(session.receipts.keys().next().value);
      send(ws, reply);
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!session || session.ws !== ws) return;
      session.ws = null;
      session.disconnectedAt = Date.now();
      const entry = rooms.get(session.roomId);
      if (entry) { entry.game.setConnected(session.id, false); broadcast(entry); }
    });
  });

  const maintenance = setInterval(() => {
    const now = Date.now();
    for (const entry of rooms.values()) {
      if (entry.game.tick(now)) broadcast(entry);
      if (entry.game.status !== 'betting' && !entry.game.revealEndsAt && now - entry.updatedAt > config.roomIdleMs) {
        for (const session of sessions.values()) {
          if (session.roomId === entry.game.id) { session.roomId = null; send(session.ws, { type: 'left' }); send(session.ws, { type: 'error', message: '房间长时间未活动，已关闭' }); }
        }
        rooms.delete(entry.game.id);
      }
    }
    for (const session of sessions.values()) {
      if (!session.ws && now - session.disconnectedAt >= config.reconnectGraceMs) { leave(session); sessions.delete(session.token); }
    }
  }, 250);
  maintenance.unref();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false; ws.ping();
    }
  }, 15000);
  heartbeat.unref();

  async function close() {
    clearInterval(maintenance); clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  }
  return { server, wss, rooms, sessions, config, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const app = createApp();
  app.server.listen(app.config.port, app.config.host, () => console.log(`炸金花已启动：http://localhost:${app.server.address().port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().then(() => process.exit(0)));
}
