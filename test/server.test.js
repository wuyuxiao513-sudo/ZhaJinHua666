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
  assert.equal(a.room.players[0].chips, 0);
  const roomId = a.room.id;
  assert.equal((await b.command('join', { roomId, name: '小红' })).type, 'ack');
  assert(b.room.players.every(p => p.chips === 0));
  await a.command('ready', { ready: true });
  await b.command('ready', { ready: true });
  await a.command('start');
  await b.wait(m => m.type === 'state' && m.room.status === 'betting');
  return { ...setupResult, a, b, roomId };
}

async function startTrio(t) {
  const { connect } = await setup(t);
  const [a, b, c] = await Promise.all([connect(), connect(), connect()]);
  await a.command('create', { name: '房主' });
  const roomId = a.room.id;
  await b.command('join', { name: '对手', roomId });
  await c.command('join', { name: '第三人', roomId });
  for (const client of [a, b, c]) await client.command('ready', { ready: true });
  await a.command('start');
  return { a, b, c, connect };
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
  assert.equal(a.room.ante, 1);
  assert.equal(a.room.baseBet, 1);
  assert.equal(a.room.pot, 2);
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
  assert.equal(next.room.players.reduce((sum, p) => sum + p.chips, 0), 0);
  assert.equal(next.room.players.some(p => 'cards' in p), false);
  assert.equal(JSON.stringify(next.room.result).includes('cards'), false);
});

test('zero starting points allow negative wagers and another hand without a refill command', async t => {
  const { a, b } = await startPair(t, { revealMs: 0 });
  const hostId = a.welcome.playerId;
  const guestId = b.welcome.playerId;
  const scores = room => Object.fromEntries(room.players.map(p => [p.id, p.chips]));
  assert.deepEqual(scores(a.room), { [hostId]: -1, [guestId]: -1 });
  assert.equal((await a.command('raise', { amount: 1501 })).type, 'ack');
  assert.equal(scores(a.room)[hostId], -1502);
  assert.equal((await b.command('look')).type, 'ack');
  assert.equal((await b.command('call')).type, 'ack');
  assert.equal(scores(b.room)[guestId], -3003);
  assert.equal((await a.command('compare', { targetId: guestId })).type, 'ack');
  assert.equal(a.room.status, 'showdown');
  const winner = a.room.result.winnerIds[0];
  const settled = scores(a.room);
  assert.equal(a.room.result.totalPot, 7507);
  assert.equal(settled[hostId], -4504 + (winner === hostId ? 7507 : 0));
  assert.equal(settled[guestId], -3003 + (winner === guestId ? 7507 : 0));
  assert.equal((await a.command('refill')).type, 'error');
  assert.deepEqual(scores(a.room), settled);
  assert.equal((await a.command('ready', { ready: true })).type, 'ack');
  assert.equal((await b.command('ready', { ready: true })).type, 'ack');
  assert.equal((await a.command('start')).type, 'ack');
  assert.deepEqual(scores(a.room), { [hostId]: settled[hostId] - 1, [guestId]: settled[guestId] - 1 });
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
  assert.equal(a.room.players.reduce((sum, p) => sum + p.chips, 0), 0);
  assert.equal(a.room.lastAction.type, 'timeout');
  assert.match(a.room.lastAction.text, /超时.*弃牌/);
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

test('host can remove an active seat; same session stays out on reconnect', async t => {
  const { a, b, connect, roomId } = await startPair(t);
  assert.equal((await b.command('kick', { targetId: a.welcome.playerId })).type, 'error');
  assert.equal((await a.command('kick', { targetId: a.welcome.playerId })).type, 'error');
  const from = b.messages.length;
  assert.equal((await a.command('kick', { targetId: b.welcome.playerId })).type, 'ack');
  assert.match((await b.wait(m => m.type === 'kicked', from)).message, /移出/);
  assert.equal(a.room.players.length, 1);
  assert.equal(a.room.status, 'showdown');
  assert.equal(a.room.lastAction.type, 'kick');
  assert.equal((await b.command('chat', { text: '已经不在房间' })).type, 'error');
  const resumed = await connect(b.welcome.token);
  assert.equal(resumed.welcome.roomId, null);
  assert.match((await resumed.command('join', { roomId, name: '换个昵称' }, 'after-kick-rejoin')).message, /移出/);
  assert.equal(b.messages.slice(from).some(m => m.type === 'state' && m.room.status === 'showdown'), false);
});

test('when both players have looked, comparison reaches only those two and survives reconnect', async t => {
  const { a: host, b: peer, c: third, connect } = await startTrio(t);
  await host.command('look');
  await peer.command('look');
  const from = third.messages.length;
  assert.equal((await host.command('compare', { targetId: peer.welcome.playerId })).type, 'ack');
  const snapshot = await third.wait(m => m.type === 'state' && m.room.lastAction?.type === 'compare', from);
  assert.deepEqual(snapshot.room.self.comparisons, []);
  assert.equal(JSON.stringify(snapshot.room).includes('"rank"'), false);
  const compared = host.room.self.comparisons[0];
  assert.equal(compared.players.length, 2);
  assert(compared.players.every(player => player.cards.length === 3));
  const peerReveal = await peer.wait(m => m.type === 'state' && m.room.self.comparisons?.length > 0);
  assert.deepEqual(peerReveal.room.self.comparisons[0], compared);
  for (const [prior, count] of [[peer, 1], [third, 0]]) {
    const reconnected = await connect(prior.welcome.token);
    const restored = await reconnected.wait(m => m.type === 'state');
    assert.equal(restored.room.self.comparisons.length, count);
  }
});

for (const initiatorLooked of [true, false]) {
  test(`mixed comparison grants only the looked ${initiatorLooked ? 'initiator' : 'target'} access and leaves the blind player blind`, async t => {
    const { a, b, c, connect } = await startTrio(t);
    const [looked, blind] = initiatorLooked ? [a, b] : [b, a];
    await looked.command('look');
    assert.equal((await a.command('compare', { targetId: b.welcome.playerId })).type, 'ack');
    const afterCompare = client => client.wait(m => m.type === 'state' && m.room.lastAction?.type === 'compare');
    const [{ room: visible }, { room: hidden }, { room: bystander }] = await Promise.all([looked, blind, c].map(afterCompare));
    assert.equal(visible.self.comparisons.length, 1);
    assert.equal(visible.self.comparisons[0].players.find(p => p.id === blind.welcome.playerId).cards.length, 3);
    assert.deepEqual(hidden.self.comparisons, []);
    assert.equal(hidden.self.cards, null);
    assert.equal(hidden.players.find(p => p.id === blind.welcome.playerId).looked, false);
    assert.equal(JSON.stringify(hidden).includes('"rank"'), false);
    assert.equal(JSON.stringify(bystander).includes('"rank"'), false);
    const resumed = await connect(blind.welcome.token);
    const { room: restored } = await resumed.wait(m => m.type === 'state');
    assert.deepEqual(restored.self.comparisons, []);
    assert.equal(restored.self.cards, null);
  });
}

test('two blind players at a three-player table reveal only to the target', async t => {
  const { a, b, c } = await startTrio(t);
  assert.equal((await a.command('compare', { targetId: b.welcome.playerId })).type, 'ack');
  assert.deepEqual(a.room.self.comparisons, []);
  assert.equal(a.room.self.cards, null);
  assert.deepEqual((await c.wait(m => m.type === 'state' && m.room.lastAction?.type === 'compare')).room.self.comparisons, []);
  const first = (await b.wait(m => m.type === 'state' && m.room.self.comparisons?.length === 1)).room.self.comparisons[0];
  assert.equal(first.players.length, 2);
});

test('two survivors keep playing blind; an explicit blind comparison preserves the separate settlement reveal', async t => {
  const { a, b, c } = await startTrio(t);
  assert.equal((await a.command('fold')).type, 'ack');
  const continued = await b.wait(m => m.type === 'state' && m.room.lastAction?.type === 'fold');
  assert.equal(continued.room.status, 'betting');
  assert.equal(continued.room.reveal, null);
  assert.equal(continued.room.self.cards, null);
  assert.equal((await b.command('call')).type, 'ack');
  assert.equal((await c.command('compare', { targetId: b.welcome.playerId })).type, 'ack');
  for (const client of [a, b, c]) {
    const { room } = await client.wait(m => m.type === 'state' && m.room.status === 'showdown');
    assert.deepEqual(room.self.comparisons, []);
    assert(room.players.every(p => !p.looked));
    assert.equal(room.reveal.players.length, 3);
  }
});

test('all dealt cards are revealed briefly to existing players and then cleared before the next deal', async t => {
  const { a, b, connect, roomId } = await startPair(t, { revealMs: 700 });
  const from = b.messages.length;
  assert.equal((await a.command('fold')).type, 'ack');
  const { room } = await b.wait(m => m.type === 'state' && m.room.status === 'showdown', from);
  const oldCards = room.reveal.players.flatMap(p => p.cards.map(card => `${card.rank}${card.suit}`));
  assert.equal(oldCards.length, 6);
  assert.equal(new Set(oldCards).size, 6);
  assert.equal(room.reveal.endsAt, room.revealEndsAt);
  assert(room.revealEndsAt > Date.now());

  const newcomer = await connect();
  assert.equal((await newcomer.command('join', { name: '新玩家', roomId })).type, 'ack');
  assert.equal(newcomer.room.reveal, null);
  assert.equal(newcomer.room.revealEndsAt, room.revealEndsAt);
  for (const client of [a, b, newcomer]) await client.command('ready', { ready: true });
  assert.equal((await a.command('start')).type, 'error');
  const cleared = await a.wait(m => m.type === 'state' && m.room.status === 'showdown' && m.room.revealEndsAt === null);
  assert.equal(cleared.room.reveal, null);
  assert.equal((await a.command('start')).type, 'ack');
  assert.equal(a.room.handNumber, 2);
  for (const client of [a, b, newcomer]) {
    assert.equal((await client.command('look')).type, 'ack');
    assert(client.room.self.cards.every(card => !oldCards.includes(`${card.rank}${card.suit}`)));
  }
});

test('room chat is scoped, attributed, deduplicated, rate limited and restored', async t => {
  const { connect } = await setup(t);
  const [host, friend, outsider] = await Promise.all([connect(), connect(), connect()]);
  await host.command('create', { name: '房主' });
  const roomId = host.room.id;
  await friend.command('join', { name: '朋友', roomId });
  await outsider.command('create', { name: '另一桌' });
  assert.equal((await host.command('chat', { text: '  ' })).type, 'error');
  assert.equal((await host.command('chat', { text: '嗯'.repeat(201) })).type, 'error');
  assert.equal((await host.command('chat', { text: '你好\u202e' })).type, 'error');
  const text = '<b>你好！</b>';
  assert.equal((await host.command('chat', { text, name: '冒名' }, 'one-chat')).type, 'ack');
  const incoming = await friend.wait(m => m.type === 'chat');
  assert.equal(incoming.roomId, roomId);
  assert.deepEqual(incoming.message, {
    id: 1, playerId: host.welcome.playerId, name: '房主', text, at: incoming.message.at,
  });
  assert.equal((await host.command('chat', { text }, 'one-chat')).type, 'ack');
  assert.match((await host.command('chat', { text: '下一条' })).message, /太快/);
  assert.equal(outsider.messages.some(m => m.type === 'chat'), false);
  assert.deepEqual(outsider.room.chat, []);
  const resumed = await connect(friend.welcome.token);
  const snapshot = await resumed.wait(m => m.type === 'state');
  assert.deepEqual(snapshot.room.chat, [incoming.message]);
});

test('chat history snapshots keep the latest 50 messages in order', async t => {
  const { connect } = await setup(t, { chatIntervalMs: 0 });
  const [a, b] = await Promise.all([connect(), connect()]);
  await a.command('create', { name: '房主' });
  await b.command('join', { name: '客人', roomId: a.room.id });
  for (let i = 1; i <= 52; i++) {
    assert.equal((await (i % 2 ? a : b).command('chat', { text: `消息 ${i}` })).type, 'ack');
  }
  await a.command('ready', { ready: true });
  assert.equal(a.room.chat.length, 50);
  assert.equal(a.room.chat[0].id, 3);
  assert.equal(a.room.chat[49].id, 52);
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
  assert.equal(b.room.players[0].chips, 1);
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
