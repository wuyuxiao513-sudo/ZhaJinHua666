import test from 'node:test';
import assert from 'node:assert/strict';
import { GameRoom } from '../server/game.js';
import { createDeck } from '../server/ranking.js';

function setup(count = 2, overrides = {}) {
  let clock = 1000;
  const room = new GameRoom({ id: '123456', now: () => clock, turnMs: 100, deckFactory: createDeck, ...overrides });
  for (let i = 1; i <= count; i++) room.addPlayer({ id: `p${i}`, name: `玩家${i}` });
  return { room, setTime(value) { clock = value; } };
}
function start(room) {
  for (const player of room.players.filter(p => p.connected)) room.action(player.id, { type: 'ready', ready: true });
  room.action(room.hostId, { type: 'start' });
}
const total = room => room.players.reduce((sum, player) => sum + player.chips, room.pot);
const cards = (ranks, suits) => ranks.map((rank, index) => ({ rank, suit: suits[index] }));
const equalHands = () => [
  ...cards([14, 13, 9], ['S', 'H', 'D']),
  ...cards([14, 13, 9], ['H', 'D', 'C']),
];

test('waiting room validates players, maximum capacity, ready state and host authority', () => {
  const { room } = setup(1);
  assert.equal(room.hostId, 'p1');
  assert.throws(() => room.action('p1', { type: 'start' }), /至少/);
  assert.throws(() => room.addPlayer({ id: 'p1', name: '重复' }), /身份/);
  assert.throws(() => room.addPlayer({ id: 'x', name: '' }), /昵称/);
  room.addPlayer({ id: 'p2', name: '好友' });
  assert.throws(() => room.action('p2', { type: 'start' }), /房主/);
  assert.throws(() => room.action('p1', { type: 'start' }), /准备/);
  assert.throws(() => room.action('p1', { type: 'ready', ready: 'true' }), /无效/);
  for (let i = 3; i <= 6; i++) room.addPlayer({ id: `p${i}`, name: `好友${i}` });
  assert.throws(() => room.addPlayer({ id: 'p7', name: '第七人' }), /已满/);
});

test('start deals unique cards, collects antes, and starts a server deadline', () => {
  const { room } = setup(6);
  start(room);
  assert.equal(room.status, 'betting');
  assert.equal(room.pot, 60);
  assert.equal(room.turnId, 'p1');
  assert.equal(room.turnDeadline, 1100);
  assert.equal(new Set(room.players.flatMap(p => p.cards.map(c => `${c.rank}${c.suit}`))).size, 18);
  assert.ok(room.players.every(p => p.chips === 990 && p.bet === 10 && p.inHand && !p.ready));
  assert.equal(total(room), 6000);
  assert.throws(() => room.addPlayer({ id: 'late', name: '迟到' }), /正在进行/);
  assert.throws(() => room.action('p1', { type: 'start' }), /尚未结束/);
});

test('bad deck is rejected atomically before balances or ready state change', () => {
  const { room } = setup(2, { deckFactory: () => Array(6).fill({ rank: 2, suit: 'S' }) });
  room.action('p1', { type: 'ready', ready: true });
  room.action('p2', { type: 'ready', ready: true });
  assert.throws(() => room.action('p1', { type: 'start' }), /牌组无效/);
  assert.equal(room.status, 'waiting');
  assert.equal(room.pot, 0);
  assert.ok(room.players.every(p => p.chips === 1000 && p.ready));
});

test('private snapshots hide all opponents and own unlooked hand; copies cannot mutate state', () => {
  const { room } = setup();
  start(room);
  const first = room.viewFor('p1');
  assert.equal(first.self.cards, null);
  assert.equal(first.self.handLabel, null);
  assert.ok(first.players.every(p => !Object.hasOwn(p, 'cards')));
  assert.ok(!JSON.stringify(first).includes('"rank"'));
  room.action('p2', { type: 'look' });
  assert.equal(room.turnId, 'p1');
  assert.equal(room.turnDeadline, 1100);
  const own = room.viewFor('p2');
  assert.equal(own.self.cards.length, 3);
  assert.equal(own.self.handLabel, '顺金');
  assert.equal(room.viewFor('p1').self.cards, null);
  own.self.cards[0].rank = 99;
  own.players[0].chips = 0;
  own.logs[0].text = 'edited';
  assert.notEqual(room.players[1].cards[0].rank, 99);
  assert.equal(room.players[0].chips, 990);
  assert.notEqual(room.logs[0].text, 'edited');
  assert.throws(() => room.viewFor('outsider'), /不在/);
});

test('blind and looked bets use different costs, raises advance base, turn rotates', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'call' });
  assert.equal(room.players[0].chips, 980);
  assert.equal(room.turnId, 'p2');
  room.action('p2', { type: 'look' });
  assert.equal(room.viewFor('p2').costs.call, 20);
  assert.equal(room.viewFor('p2').costs.compare, 40);
  room.action('p2', { type: 'raise', amount: 20 });
  assert.equal(room.players[1].chips, 950);
  assert.equal(room.baseBet, 20);
  assert.deepEqual(room.viewFor('p2').costs.raises, [{ amount: 50, cost: 100 }, { amount: 100, cost: 200 }]);
  room.action('p3', { type: 'call' });
  assert.equal(room.players[2].chips, 970);
  assert.equal(room.round, 2);
  assert.equal(room.turnId, 'p1');
  assert.equal(total(room), 3000);
});

test('out-of-turn and malicious betting actions do not change chips, pot or turn', () => {
  const { room } = setup(3);
  start(room);
  for (const action of [{ type: 'raise', amount: -20 }, { type: 'raise', amount: 1e10 }, { type: 'raise', amount: 20.5 }, { type: 'raise', amount: '20' }, { type: 'raise', amount: 10 }, { type: 'compare', targetId: 'p1' }, { type: 'compare', targetId: 'outsider' }, { type: 'hack' }]) {
    assert.throws(() => room.action('p1', action));
  }
  for (const type of ['call', 'raise', 'fold', 'compare']) assert.throws(() => room.action('p2', { type, amount: 20, targetId: 'p1' }), /轮到/);
  assert.equal(room.pot, 30);
  assert.equal(room.turnId, 'p1');
  assert.ok(room.players.every(p => p.chips === 990));
});

test('equal compare eliminates initiator, charges compare cost and settles exactly once', () => {
  const { room } = setup(2, { deckFactory: equalHands });
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.players[0].folded, true);
  assert.deepEqual(room.result.winnerIds, ['p2']);
  assert.equal(room.result.totalPot, 40);
  assert.equal(room.players[0].chips, 970);
  assert.equal(room.players[1].chips, 1030);
  assert.equal(total(room), 2000);
  assert.equal(room.tick(100000), false);
  assert.throws(() => room.action('p1', { type: 'compare', targetId: 'p2' }), /不在本局/);
  assert.equal(total(room), 2000);
  const view = room.viewFor('p1');
  assert.equal(view.self.cards.length, 3);
  assert.ok(view.players.every(p => !Object.hasOwn(p, 'cards')));
  assert.ok(!Object.hasOwn(view.result, 'cards'));
});

test('winning compare removes target and skips eliminated seat; looked compare costs four bases', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'call' });
  room.action('p2', { type: 'look' });
  room.action('p2', { type: 'compare', targetId: 'p1' });
  assert.equal(room.players[0].folded, true);
  assert.equal(room.players[1].chips, 950);
  assert.equal(room.turnId, 'p3');
  room.action('p3', { type: 'call' });
  assert.equal(room.turnId, 'p2');
  assert.equal(total(room), 3000);
});

test('insufficient funds do not permit partial payment, but folding stays available', () => {
  const { room } = setup();
  room.players[0].chips = 10;
  start(room);
  assert.equal(room.players[0].chips, 0);
  assert.throws(() => room.action('p1', { type: 'call' }), /筹码不足/);
  assert.throws(() => room.action('p1', { type: 'raise', amount: 20 }), /筹码不足/);
  assert.equal(room.baseBet, 10);
  assert.equal(room.pot, 20);
  room.action('p1', { type: 'fold' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.players[1].chips, 1010);
});

test('disconnect preserves seat and private hand, reconnect does not extend deadline', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'look' });
  const own = room.viewFor('p1').self;
  room.setConnected('p1', false);
  assert.equal(room.hostId, 'p2');
  assert.equal(room.players[0].folded, false);
  assert.throws(() => room.action('p1', { type: 'call' }), /重新连接/);
  room.setConnected('p1', true);
  assert.deepEqual(room.viewFor('p1').self, own);
  assert.equal(room.turnDeadline, 1100);
});

test('deadline automatically folds and late actions cannot act after expiration', () => {
  const { room, setTime } = setup(3);
  start(room);
  assert.equal(room.tick(1099), false);
  setTime(1100);
  assert.throws(() => room.action('p1', { type: 'call' }), /不在本局/);
  assert.equal(room.players[0].folded, true);
  assert.equal(room.turnId, 'p2');
  assert.equal(room.turnDeadline, 1200);
  assert.equal(room.tick(1200), true);
  assert.equal(room.status, 'showdown');
  assert.deepEqual(room.result.winnerIds, ['p3']);
  assert.equal(total(room), 3000);
});

test('leaving current player advances correctly; leaving off-turn may settle without another turn', () => {
  const { room } = setup(3);
  start(room);
  room.removePlayer('p1');
  assert.equal(room.turnId, 'p2');
  assert.equal(room.hostId, 'p2');
  assert.equal(room.players.length, 2);
  assert.equal(room.pot, 30);
  room.removePlayer('p3');
  assert.equal(room.status, 'showdown');
  assert.deepEqual(room.result.winnerIds, ['p2']);
  assert.equal(room.players[0].chips, 1020);
});

test('off-turn departure preserves the current clock and skips the removed seat later', () => {
  const { room } = setup(4);
  start(room);
  room.removePlayer('p2', 1050);
  assert.equal(room.turnId, 'p1');
  assert.equal(room.turnDeadline, 1100);
  assert.equal(room.actionsTaken, 0);
  room.action('p1', { type: 'call' }, 1070);
  assert.equal(room.turnId, 'p3');
  assert.equal(room.turnDeadline, 1170);
  assert.equal(room.pot, 50);
});

test('automatic showdown uses best surviving hand and ties split with seat-order odd chip', () => {
  const tieDeck = () => [...equalHands(), ...cards([5, 7, 9], ['S', 'H', 'S'])];
  const { room } = setup(3, { ante: 1, maxRounds: 1, deckFactory: tieDeck });
  start(room);
  room.action('p1', { type: 'call' });
  room.action('p2', { type: 'call' });
  room.action('p3', { type: 'fold' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.result.totalPot, 5);
  assert.deepEqual(room.result.winnerIds, ['p1', 'p2']);
  assert.deepEqual({ ...room.result.payouts }, { p1: 3, p2: 2 });
  assert.equal(total(room), 3000);
  const view = room.viewFor('p3');
  view.result.winnerIds.push('p3');
  view.result.payouts.p1 = 500;
  assert.deepEqual(room.result.winnerIds, ['p1', 'p2']);
  assert.equal(room.result.payouts.p1, 3);
});

test('round limit selects strongest hand and terminates repeated calls', () => {
  const { room } = setup(3, { maxRounds: 2 });
  start(room);
  for (let i = 0; i < 6; i++) room.action(room.turnId, { type: 'call' });
  assert.equal(room.status, 'showdown');
  assert.deepEqual(room.result.winnerIds, ['p3']);
  assert.equal(room.result.totalPot, 90);
  assert.equal(total(room), 3000);
});

test('next hand resets ready/cards/bets, rotates opener, and excludes offline seats', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'fold' });
  room.action('p2', { type: 'fold' });
  assert.ok(room.players.every(p => !p.ready));
  room.setConnected('p3', false);
  start(room);
  assert.equal(room.handNumber, 2);
  assert.equal(room.turnId, 'p2');
  assert.equal(room.players[2].inHand, false);
  assert.equal(room.players[2].cards, null);
  assert.equal(room.players[2].bet, 0);
  assert.equal(room.viewFor('p1').self.cards, null);
  assert.equal(room.pot, 20);
  assert.equal(total(room), 3000);
});

test('refill is explicit and only between hands; it clears ready without giving extra to rich players', () => {
  const { room } = setup();
  assert.throws(() => room.action('p1', { type: 'refill' }), /充足/);
  start(room);
  assert.throws(() => room.action('p1', { type: 'ready' }), /进行中/);
  assert.throws(() => room.action('p1', { type: 'refill' }), /结束后/);
  room.action('p1', { type: 'fold' });
  room.action('p1', { type: 'ready', ready: true });
  room.action('p1', { type: 'refill' });
  assert.equal(room.players[0].chips, 1000);
  assert.equal(room.players[0].ready, false);
});

test('all legal action sequences preserve total chips and nonnegative balances', () => {
  // Seeded PRNG makes broad action coverage repeatable when a regression fails.
  let seed = 0x12345678;
  const random = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
  for (let run = 0; run < 100; run++) {
    const { room } = setup(2 + run % 5, { maxRounds: 3 });
    const expected = total(room);
    start(room);
    let step = 0;
    while (room.status === 'betting') {
      const actor = room.player(room.turnId);
      if (random(3) === 0 && !actor.looked) room.action(actor.id, { type: 'look' });
      const choice = random(5);
      step++;
      if (choice === 0) room.action(actor.id, { type: 'fold' });
      else if (choice === 1 && actor.chips >= room.cost(actor) * 2) room.action(actor.id, { type: 'compare', targetId: room.activePlayers().find(p => p.id !== actor.id).id });
      else if (choice === 2 && room.baseBet < 20 && actor.chips >= room.cost(actor, 20)) room.action(actor.id, { type: 'raise', amount: 20 });
      else room.action(actor.id, { type: actor.chips >= room.cost(actor) ? 'call' : 'fold' });
      assert.equal(total(room), expected);
      assert.ok(room.players.every(p => Number.isInteger(p.chips) && p.chips >= 0));
      assert.ok(step <= room.maxRounds * room.participantCount);
    }
  }
});
