import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp, readConfig } from '../server/index.js';

async function setup(t, options = {}) {
  const app = createApp(options);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const url = `http://127.0.0.1:${app.server.address().port}`;
  return { app, url, connect: token => connect(url, token) };
}

async function connect(url, token) {
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws');
  const messages = [];
  const listeners = new Set();
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    messages.push(message);
    for (const listener of listeners) listener();
  });
  await once(ws, 'open');
  function wait(predicate, from = 0) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listeners.delete(check); reject(new Error('Expected server message not received')); }, 3000);
      function check() {
        const value = messages.slice(from).find(predicate);
        if (value) { clearTimeout(timer); listeners.delete(check); resolve(value); }
      }
      listeners.add(check); check();
    });
  }
  ws.send(JSON.stringify({ type: 'hello', token }));
  const welcome = await wait(m => m.type === 'welcome');
  let sequence = 0;
  return {
    ws, messages, welcome, wait,
    get room() { return messages.filter(m => m.type === 'state').at(-1)?.room; },
    async command(type, payload = {}, id = `command-${++sequence}`) {
      const from = messages.length;
      ws.send(JSON.stringify({ type, ...payload, requestId: id }));
      return wait(m => ['ack', 'error'].includes(m.type) && m.requestId === id, from);
    },
  };
}

async function startPair(t, options) {
  const setupResult = await setup(t, options);
  const a = await setupResult.connect();
  const b = await setupResult.connect();
  assert.equal((await a.command('create', { name: '小明' })).type, 'ack');
  const roomId = a.room.id;
  assert.equal((await b.command('join', { roomId, name: '小红' })).type, 'ack');
  await a.command('ready', { ready: true });
  await b.command('ready', { ready: true });
  await a.command('start');
  await b.wait(m => m.type === 'state' && m.room.status === 'betting');
  return { ...setupResult, a, b, roomId };
}

test('HTTP health, security headers and path restrictions', async t => {
  const { url } = await setup(t);
  const health = await fetch(`${url}/healthz`);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${url}/server/index.js`)).status, 404);
  assert.equal((await fetch(`${url}/.env`)).status, 404);
  assert.equal((await fetch(`${url}/healthz`, { method: 'POST' })).status, 405);
});

test('real WebSocket game keeps hands private, validates turns, deduplicates actions and settles', async t => {
  const { a, b } = await startPair(t);
  assert.equal(a.room.self.cards, null);
  assert.equal(b.room.self.cards, null);
  assert.equal(a.room.pot, 20);
  assert.equal((await a.command('look')).type, 'ack');
  assert.equal(a.room.self.cards.length, 3);
  assert.equal(a.room.players.some(p => 'cards' in p), false);
  const current = a.room.turnId === a.welcome.playerId ? a : b;
  const other = current === a ? b : a;
  assert.equal((await other.command('call')).type, 'error');
  const before = current.room.pot;
  const cost = current.room.costs.call;
  assert.equal((await current.command('call', {}, 'unique-bet')).type, 'ack');
  assert.equal(current.room.pot, before + cost);
  await current.command('call', {}, 'unique-bet');
  assert.equal(current.room.pot, before + cost);
  const next = current.room.turnId === a.welcome.playerId ? a : b;
  await next.command('fold');
  assert.equal(next.room.status, 'showdown');
  assert.equal(next.room.players.reduce((sum, p) => sum + p.chips, 0), 2000);
  assert.equal(next.room.players.some(p => 'cards' in p), false);
  assert.equal(JSON.stringify(next.room.result).includes('cards'), false);
});

test('session resumes same seat and private hand; replacing connection cannot disconnect the replacement', async t => {
  const { a, b, connect, roomId } = await startPair(t);
  await a.command('look');
  const cards = a.room.self.cards;
  a.ws.close();
  await once(a.ws, 'close');
  const resumed = await connect(a.welcome.token);
  assert.equal(resumed.welcome.playerId, a.welcome.playerId);
  assert.equal(resumed.welcome.roomId, roomId);
  await resumed.wait(m => m.type === 'state');
  assert.deepEqual(resumed.room.self.cards, cards);
  const replacement = await connect(a.welcome.token);
  await replacement.wait(m => m.type === 'state');
  assert.equal(replacement.room.players.find(p => p.id === a.welcome.playerId).connected, true);
  assert.equal((await replacement.command('call', {}, 'after-replace')).type, 'ack');
  assert.equal((await b.command('create', { name: '重复' })).type, 'error');
});

test('turn deadline settles through automatic folding and grace expiry clears a seat', async t => {
  const { a, b, app, roomId, connect } = await startPair(t, { turnMs: 100, reconnectGraceMs: 100 });
  await a.wait(m => m.type === 'state' && m.room.status === 'showdown');
  assert.equal(a.room.players.reduce((sum, p) => sum + p.chips, 0), 2000);
  const from = a.messages.length;
  b.ws.close();
  await once(b.ws, 'close');
  await a.wait(m => m.type === 'state' && m.room.players.length === 1, from);
  assert.equal(app.rooms.get(roomId).game.players.length, 1);
  const fresh = await connect(b.welcome.token);
  assert.notEqual(fresh.welcome.playerId, b.welcome.playerId);
  assert.equal(fresh.welcome.roomId, null);
  assert.equal((await fresh.command('join', { roomId, name: '回来了' })).type, 'ack');
});

test('room cap rejects creation without stranding the session; host can leave during a hand', async t => {
  const { connect } = await setup(t, { maxRooms: 1 });
  const a = await connect();
  const b = await connect();
  await a.command('create', { name: '房主' });
  assert.equal((await b.command('create', { name: '好友' })).type, 'error');
  assert.equal((await b.command('join', { name: '好友', roomId: a.room.id })).type, 'ack');
  await a.command('ready', { ready: true });
  await b.command('ready', { ready: true });
  await a.command('start');
  const from = b.messages.length;
  await a.command('leave');
  await b.wait(m => m.type === 'state' && m.room.status === 'showdown', from);
  assert.equal(b.room.hostId, b.welcome.playerId);
  assert.equal(b.room.players.length, 1);
  assert.equal(b.room.players[0].chips, 1010);
});

test('origin policy rejects cross-site browser connection', async t => {
  const { url } = await setup(t);
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: 'https://attacker.example' });
  const error = await new Promise(resolve => ws.once('error', resolve));
  assert.match(error.message, /403/);
});

test('browser origin accepts same host and explicit reverse-proxy origin', async t => {
  const { url } = await setup(t);
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: url });
  await once(ws, 'open');
  ws.close();
  await once(ws, 'close');
  const proxy = await setup(t, { allowedOrigins: ['https://cards.example.org'] });
  const secure = new WebSocket(proxy.url.replace('http', 'ws') + '/ws', { origin: 'https://cards.example.org' });
  await once(secure, 'open');
  secure.close();
  await once(secure, 'close');
});

test('validates names, room ids and malformed messages without terminating the server', async t => {
  const { connect } = await setup(t);
  const a = await connect();
  assert.equal((await a.command('create', { name: '\u0000' })).type, 'error');
  assert.equal((await a.command('join', { name: '测试', roomId: 'invalid' })).type, 'error');
  const from = a.messages.length;
  a.ws.send('not JSON');
  await a.wait(m => m.type === 'error' && m.message === '消息格式无效', from);
  assert.equal((await a.command('create', { name: '测试' })).type, 'ack');
  assert.equal((await a.command('raise', { amount: -100 })).type, 'error');
});

test('configuration rejects bad bounds and origin paths', () => {
  assert.throws(() => readConfig({ PORT: 'NaN' }));
  assert.throws(() => readConfig({ TURN_TIMEOUT_MS: '10' }));
  assert.throws(() => readConfig({ ALLOWED_ORIGINS: 'https://example.org/path' }));
  assert.deepEqual(readConfig({ ALLOWED_ORIGINS: 'https://example.org,http://localhost:3000' }).allowedOrigins, ['https://example.org', 'http://localhost:3000']);
});
