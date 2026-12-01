import test from 'node:test';
import assert from 'node:assert/strict';
import { GameRoom } from '../server/game.js';
import { createDeck } from '../server/ranking.js';

function setup(count = 2, overrides = {}) {
  let clock = 1000;
  const room = new GameRoom({ id: '123456', ante: 10, now: () => clock, turnMs: 100, revealMs: 0, deckFactory: createDeck, ...overrides });
  for (let i = 1; i <= count; i++) room.addPlayer({ id: `p${i}`, name: `玩家${i}` });
  return { room, setTime(value) { clock = value; } };
}
function start(room) {
  for (const player of room.players.filter(p => p.connected)) room.action(player.id, { type: 'ready', ready: true });
  room.action(room.hostId, { type: 'start' });
}
const total = room => room.players.reduce((sum, player) => sum + player.chips, room.pot);
const cards = (ranks, suits) => ranks.map((rank, index) => ({ rank, suit: suits[index] }));
const cardKeys = cards => cards.map(card => `${card.rank}${card.suit}`);
function fullDeckStartingWith(first) {
  const used = new Set(cardKeys(first));
  return [...first, ...createDeck().filter(card => !used.has(`${card.rank}${card.suit}`))];
}
function finishByFolding(room) {
  while (room.status === 'betting') room.action(room.turnId, { type: 'fold' });
}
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

test('actual default ante is one point and all blind/seen arithmetic starts from it', () => {
  const room = new GameRoom({ id: 'default-ante', now: () => 1000, revealMs: 0, deckFactory: createDeck });
  room.addPlayer({ id: 'p1', name: '玩家1' });
  room.addPlayer({ id: 'p2', name: '玩家2' });
  assert.equal(room.ante, 1);
  assert.equal(room.baseBet, 1);
  start(room);
  assert.equal(room.pot, 2);
  assert.ok(room.players.every(player => player.chips === -1 && player.bet === 1));
  assert.equal(room.viewFor('p1').costs.call, 1);
  assert.equal(room.viewFor('p1').costs.compare, 2);
  assert.equal(room.viewFor('p1').costs.minRaise, 2);
  room.action('p1', { type: 'call' });
  room.action('p2', { type: 'look' });
  assert.equal(room.viewFor('p2').costs.call, 2);
  room.action('p2', { type: 'raise', amount: 3 });
  assert.equal(room.players[1].chips, -7);
  assert.equal(room.pot, 9);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  assert.equal(room.result.totalPot, 15);
  assert.equal(room.players[0].chips, -8);
  assert.equal(room.players[1].chips, 8);
  assert.equal(total(room), 0);
});

test('start deals unique cards, collects antes, and starts a server deadline', () => {
  const { room } = setup(6);
  start(room);
  assert.equal(room.status, 'betting');
  assert.equal(room.pot, 60);
  assert.equal(room.turnId, 'p1');
  assert.equal(room.turnDeadline, 1100);
  assert.equal(new Set(room.players.flatMap(p => p.cards.map(c => `${c.rank}${c.suit}`))).size, 18);
  assert.ok(room.players.every(p => p.chips === -10 && p.bet === 10 && p.inHand && !p.ready));
  assert.equal(total(room), 0);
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
  assert.ok(room.players.every(p => p.chips === 0 && p.ready));
});

test('consecutive full tables share no dealt card, while the third hand may reuse first-hand cards', () => {
  const { room } = setup(6);
  start(room);
  const first = new Set(cardKeys(room.players.flatMap(player => player.cards)));
  assert.equal(first.size, 18);
  finishByFolding(room);
  start(room);
  const second = new Set(cardKeys(room.players.flatMap(player => player.cards)));
  assert.equal(second.size, 18);
  assert.ok([...second].every(key => !first.has(key)), 'exclude the whole previous deal, across every seat');
  finishByFolding(room);
  start(room);
  const third = new Set(cardKeys(room.players.flatMap(player => player.cards)));
  assert.ok([...third].every(key => !second.has(key)));
  assert.deepEqual(third, first, 'only the immediately previous deal is excluded');
  assert.equal(total(room), 0);
});

test('prior-hand cards remain excluded after their owners leave and new players join', () => {
  const { room } = setup(4);
  start(room);
  const first = new Set(cardKeys(room.players.flatMap(player => player.cards)));
  const departedCards = cardKeys(room.player('p2').cards);
  room.removePlayer('p2');
  finishByFolding(room);
  room.addPlayer({ id: 'new', name: '新玩家' });
  start(room);
  const second = cardKeys(room.players.flatMap(player => player.cards));
  assert.ok(second.every(key => !first.has(key)));
  assert.ok(departedCards.every(key => !second.includes(key)));
});

test('too few eligible cards fails before modifying ready, private history, chips or last deal', () => {
  const { room } = setup(2, { deckFactory: equalHands });
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  room.action('p1', { type: 'ready', ready: true });
  room.action('p2', { type: 'ready', ready: true });
  const before = room.viewFor('p1');
  const previous = new Set(room.lastDeal);
  assert.throws(() => room.action('p1', { type: 'start' }), /可用牌组不足/);
  assert.deepEqual(room.viewFor('p1'), before);
  assert.deepEqual(room.lastDeal, previous);
  room.deckFactory = () => fullDeckStartingWith(equalHands());
  room.action('p1', { type: 'start' });
  assert.ok([...room.lastDeal].every(key => !previous.has(key)));
});

test('settlement publicly reveals all dealt hands for five seconds and blocks starting during the window', () => {
  assert.equal(new GameRoom({ id: 'default' }).revealMs, 5000);
  const { room, setTime } = setup(3, { revealMs: 5000 });
  start(room);
  room.action('p1', { type: 'fold' }, 1030);
  room.action('p2', { type: 'fold' }, 1070);
  assert.equal(room.status, 'showdown');
  assert.equal(room.revealEndsAt, 6070, 'window uses the actual settling action time');
  for (const player of room.players) {
    const reveal = room.viewFor(player.id).reveal;
    assert.equal(reveal.endsAt, 6070);
    assert.deepEqual(reveal.players.map(p => p.id), ['p1', 'p2', 'p3']);
    assert.ok(reveal.players.every(p => p.cards.length === 3 && p.handLabel));
  }
  const received = room.viewFor('p1').reveal;
  received.players[1].cards[0].rank = 99;
  received.players[1].name = 'modified';
  assert.notEqual(room.viewFor('p2').reveal.players[1].cards[0].rank, 99);
  assert.equal(room.viewFor('p2').reveal.players[1].name, '玩家2');
  for (const player of room.players) room.action(player.id, { type: 'ready', ready: true }, 1080);
  assert.throws(() => room.action(room.hostId, { type: 'start' }, 6069), /亮牌倒计时/);
  assert.ok(room.players.every(player => player.ready), 'ready remains allowed and retained during reveal');
  assert.equal(room.tick(6069), false);
  setTime(6070);
  assert.equal(room.viewFor('p1').reveal, null, 'expired hands are hidden even before the next maintenance tick');
  assert.equal(room.tick(), true, 'expiration requests a broadcast even without a turn/status change');
  assert.equal(room.viewFor('p1').reveal, null);
  assert.equal(room.viewFor('p1').revealEndsAt, null);
  assert.equal(room.tick(), false);
  room.action(room.hostId, { type: 'start' });
  assert.equal(room.handNumber, 2);
  assert.equal(room.reveal, null);
});

test('reveal retains departed dealt hands but is denied to new arrivals and removed audience members', () => {
  const { room } = setup(4, { revealMs: 5000 });
  start(room);
  room.kick('p1', 'p2', 1020);
  room.action('p1', { type: 'fold' }, 1030);
  room.action('p3', { type: 'fold' }, 1050);
  assert.equal(room.viewFor('p4').reveal.players.length, 4, 'kicked dealt hand remains in final reveal');
  assert.ok(room.viewFor('p4').reveal.players.some(player => player.id === 'p2'));
  room.addPlayer({ id: 'p2', name: '重新加入' });
  room.addPlayer({ id: 'new', name: '新玩家' });
  assert.equal(room.viewFor('p2').reveal, null, 'kicked player is outside the end-of-hand audience');
  assert.equal(room.viewFor('new').reveal, null);
  assert.equal(room.viewFor('new').revealEndsAt, 6050, 'late joiner still knows the start cooldown');
  room.removePlayer('p3');
  room.addPlayer({ id: 'p3', name: '再次加入' });
  assert.equal(room.viewFor('p3').reveal, null, 'leaving after settlement revokes reveal access');
});

test('public reveal expires without granting bystanders permanent private comparison access', () => {
  const { room, setTime } = setup(3, { revealMs: 5000 });
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' }, 1030);
  assert.deepEqual(room.viewFor('p1').self.comparisons, []);
  assert.equal(room.viewFor('p3').reveal, null);
  room.action('p2', { type: 'fold' }, 1070);
  assert.equal(room.viewFor('p1').reveal.players.length, 3);
  assert.equal(room.viewFor('p3').reveal.players.length, 3);
  room.setConnected('p3', false);
  room.setConnected('p3', true);
  assert.equal(room.viewFor('p3').reveal.players.length, 3, 'reconnect retains seated-audience eligibility');
  setTime(6070);
  room.tick();
  assert.equal(room.viewFor('p1').reveal, null);
  assert.equal(room.viewFor('p3').reveal, null);
  assert.deepEqual(room.viewFor('p1').self.comparisons, []);
  assert.deepEqual(room.viewFor('p3').self.comparisons, []);
  assert.equal(room.viewFor('p2').self.comparisons.length, 1, 'authorized target keeps their current-hand private record');
});

test('timeout and final-opponent kick start the reveal clock at the settling operation timestamp', () => {
  const timed = setup(2, { revealMs: 5000 }).room;
  start(timed);
  timed.tick(1100);
  assert.equal(timed.revealEndsAt, 6100);
  assert.equal(timed.lastAction.type, 'timeout');
  const kicked = setup(2, { revealMs: 5000 }).room;
  start(kicked);
  kicked.kick('p1', 'p2', 1040);
  assert.equal(kicked.revealEndsAt, 6040);
  assert.equal(kicked.lastAction.type, 'kick');
  assert.equal(kicked.viewFor('p1').reveal.players.length, 2);
  kicked.addPlayer({ id: 'p2', name: '回来' });
  assert.equal(kicked.viewFor('p2').reveal, null, 'removed last opponent cannot regain reveal by rejoining');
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
  assert.equal(room.players[0].chips, -10);
  assert.notEqual(room.logs[0].text, 'edited');
  assert.throws(() => room.viewFor('outsider'), /不在/);
});

test('blind and looked bets use different costs, raises advance base, turn rotates', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'call' });
  assert.equal(room.players[0].chips, -20);
  assert.equal(room.turnId, 'p2');
  room.action('p2', { type: 'look' });
  assert.equal(room.viewFor('p2').costs.call, 20);
  assert.equal(room.viewFor('p2').costs.compare, 40);
  room.action('p2', { type: 'raise', amount: 20 });
  assert.equal(room.players[1].chips, -50);
  assert.equal(room.baseBet, 20);
  assert.deepEqual(room.viewFor('p2').costs.raises, [{ amount: 50, cost: 100 }, { amount: 100, cost: 200 }, { amount: 200, cost: 400 }, { amount: 500, cost: 1000 }]);
  assert.equal(room.viewFor('p2').costs.minRaise, 21);
  assert.equal(room.viewFor('p2').costs.maxRaise, Math.floor((Number.MAX_SAFE_INTEGER - room.pot) / 2));
  room.action('p3', { type: 'call' });
  assert.equal(room.players[2].chips, -30);
  assert.equal(room.round, 2);
  assert.equal(room.turnId, 'p1');
  assert.equal(total(room), 0);
});

test('out-of-turn and malicious betting actions do not change chips, pot or turn', () => {
  const { room } = setup(3);
  start(room);
  for (const action of [{ type: 'raise', amount: -20 }, { type: 'raise', amount: 20.5 }, { type: 'raise', amount: '20' }, { type: 'raise', amount: 10 }, { type: 'compare', targetId: 'p1' }, { type: 'compare', targetId: 'outsider' }, { type: 'hack' }]) {
    assert.throws(() => room.action('p1', action));
  }
  for (const type of ['call', 'raise', 'fold', 'compare']) assert.throws(() => room.action('p2', { type, amount: 20, targetId: 'p1' }), /轮到/);
  assert.equal(room.pot, 30);
  assert.equal(room.turnId, 'p1');
  assert.ok(room.players.every(p => p.chips === -10));
});

test('custom raises work from debt without a wallet or fixed game cap', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'raise', amount: 137 });
  assert.equal(room.baseBet, 137);
  assert.equal(room.players[0].chips, -147);
  room.action('p2', { type: 'look' });
  room.action('p2', { type: 'raise', amount: 211 });
  assert.equal(room.baseBet, 211);
  assert.equal(room.players[1].chips, -432);
  room.action('p3', { type: 'raise', amount: 678 });
  assert.equal(room.baseBet, 678);
  assert.equal(room.players[2].chips, -688);
  const costs = room.viewFor('p1').costs;
  assert.equal(costs.minRaise, 679);
  assert.equal(costs.maxRaise, Number.MAX_SAFE_INTEGER - room.pot);
  assert.equal(total(room), 0);
});

test('maximum raises express only precise arithmetic capacity and seen multiplier', () => {
  const { room } = setup();
  start(room);
  assert.equal(room.viewFor('p1').costs.minRaise, 11);
  assert.equal(room.viewFor('p1').costs.maxRaise, Number.MAX_SAFE_INTEGER - 20);
  room.action('p1', { type: 'look' });
  const maximum = Math.floor((Number.MAX_SAFE_INTEGER - 20) / 2);
  assert.equal(room.viewFor('p1').costs.maxRaise, maximum);
  assert.throws(() => room.action('p1', { type: 'raise', amount: maximum + 1 }), /安全范围/);
  room.action('p1', { type: 'raise', amount: maximum });
  assert.equal(room.players[0].chips, -10 - maximum * 2);
  assert.equal(room.baseBet, maximum);
  assert.equal(room.viewFor('p1').costs.maxRaise, 0);
  assert.ok(room.viewFor('p1').costs.maxRaise < room.viewFor('p1').costs.minRaise);
  assert.equal(room.viewFor('p2').costs.canCall, false);
  assert.equal(room.viewFor('p2').costs.canCompare, false);
  assert.deepEqual(room.viewFor('p1').costs.raises, []);
  assert.equal(room.players.reduce((sum, player) => sum + BigInt(player.chips), BigInt(room.pot)), 0n);
  room.action('p2', { type: 'fold' });
  assert.equal(room.players[0].chips, 10);
  assert.equal(total(room), 0);
});

test('raise rejects non-integers and unsafe arithmetic atomically', () => {
  const { room } = setup();
  start(room);
  const before = room.viewFor('p1');
  for (const amount of [-1, 0, 10, 11.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE, '11', null, {}, [], Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => room.action('p1', { type: 'raise', amount }));
    assert.deepEqual(room.viewFor('p1'), before);
  }
  room.action('p1', { type: 'raise', amount: 11 });
  assert.equal(room.baseBet, 11);
});

test('unsafe chip arithmetic cannot partially apply a raise', () => {
  const { room } = setup();
  start(room);
  room.pot = Number.MAX_SAFE_INTEGER - 1;
  const before = room.viewFor('p1');
  assert.throws(() => room.action('p1', { type: 'raise', amount: 11 }), /安全范围/);
  assert.deepEqual(room.viewFor('p1'), before);
});

test('antes are validated before resetting any hand state near numeric boundaries', () => {
  for (const balance of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
    const { room } = setup();
    room.players[0].chips = balance;
    room.action('p1', { type: 'ready', ready: true });
    room.action('p2', { type: 'ready', ready: true });
    const before = room.viewFor('p1');
    assert.throws(() => room.action('p1', { type: 'start' }), /安全范围/);
    assert.deepEqual(room.viewFor('p1'), before);
    assert.equal(room.handNumber, 0);
    assert.equal(room.lastDeal.size, 0);
    assert.equal(room.players[1].chips, 0);
  }
});

test('a payment cannot overflow the score of any possible pot winner', () => {
  const { room } = setup();
  room.players[1].chips = Number.MAX_SAFE_INTEGER - 20;
  start(room);
  const before = room.viewFor('p1');
  assert.equal(before.costs.maxRaise, 10, 'possible opponent payout is the limiting arithmetic operation');
  assert.equal(before.costs.canCall, true);
  assert.equal(before.costs.canCompare, false);
  assert.throws(() => room.action('p1', { type: 'raise', amount: 11 }), /安全范围/);
  assert.deepEqual(room.viewFor('p1'), before);
  room.action('p1', { type: 'call' });
  room.action('p2', { type: 'compare', targetId: 'p1' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.players[1].chips, Number.MAX_SAFE_INTEGER);
});

test('settlement validates all payouts before mutating any winner', () => {
  const { room } = setup();
  start(room);
  room.players[1].chips = Number.MAX_SAFE_INTEGER;
  const before = room.players.map(player => player.chips);
  assert.throws(() => room.settle(room.players, '测试'), /安全范围/);
  assert.deepEqual(room.players.map(player => player.chips), before);
  assert.equal(room.status, 'betting');
  assert.equal(room.pot, 20);
});

test('equal compare eliminates initiator, charges compare cost and settles exactly once', () => {
  const { room } = setup(2, { deckFactory: equalHands });
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.players[0].folded, true);
  assert.deepEqual(room.result.winnerIds, ['p2']);
  assert.equal(room.result.totalPot, 40);
  assert.equal(room.players[0].chips, -30);
  assert.equal(room.players[1].chips, 30);
  assert.equal(total(room), 0);
  assert.equal(room.tick(100000), false);
  assert.throws(() => room.action('p1', { type: 'compare', targetId: 'p2' }), /不在本局/);
  assert.equal(total(room), 0);
  const view = room.viewFor('p1');
  assert.equal(view.self.cards.length, 3);
  assert.ok(view.players.every(p => !Object.hasOwn(p, 'cards')));
  assert.ok(!Object.hasOwn(view.result, 'cards'));
  assert.equal(view.lastAction.type, 'compare');
  assert.match(view.lastAction.text, /玩家1 出局/);
  assert.deepEqual(view.self.comparisons, []);
  assert.deepEqual(room.viewFor('p2').self.comparisons, []);
  assert.ok(room.players.every(player => !player.looked));
});

test('both seen players receive both comparison hands while bystanders receive none', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'look' });
  room.action('p2', { type: 'look' });
  room.action('p1', { type: 'compare', targetId: 'p2' });
  const first = room.viewFor('p1');
  const second = room.viewFor('p2');
  const third = room.viewFor('p3');
  assert.equal(room.status, 'betting');
  assert.equal(room.players[0].chips, -50, 'looked comparison pays 40');
  assert.ok(room.players.slice(0, 2).every(player => player.looked));
  assert.equal(second.costs.call, 20);
  assert.equal(second.costs.compare, 40);
  assert.equal(first.self.comparisons.length, 1);
  assert.deepEqual(first.self.comparisons, second.self.comparisons);
  const record = first.self.comparisons[0];
  assert.equal(record.initiatorId, 'p1');
  assert.equal(record.targetId, 'p2');
  assert.equal(record.winnerId, 'p2');
  assert.deepEqual(record.players.map(player => player.id), ['p1', 'p2']);
  assert.ok(record.players.every(player => player.cards.length === 3 && player.handLabel === '顺金'));
  assert.deepEqual(third.self.comparisons, []);
  assert.equal(third.self.cards, null);
  assert.ok(!JSON.stringify(third).includes('"rank"'));
  assert.ok(!JSON.stringify(third).includes('顺金'));
  room.action('p2', { type: 'call' });
  assert.equal(room.players[1].chips, -30);
  assert.equal(total(room), 0);
});

test('mixed seen/blind compares disclose only to the seen player in either initiation direction', () => {
  for (const seenId of ['p1', 'p2']) {
    for (const winnerId of ['p1', 'p2']) {
      const { room } = setup(3, {
        deckFactory: winnerId === 'p1'
          ? () => fullDeckStartingWith(cards([14, 14, 14], ['S', 'H', 'D']))
          : createDeck,
      });
      start(room);
      const blindId = seenId === 'p1' ? 'p2' : 'p1';
      room.action(seenId, { type: 'look' });
      room.action('p1', { type: 'compare', targetId: 'p2' });
      assert.equal(room.status, 'betting');
      assert.equal(room.activePlayers().length, 2);
      assert.equal(room.player('p1').chips, seenId === 'p1' ? -50 : -30);
      assert.equal(room.player(seenId).looked, true);
      assert.equal(room.player(blindId).looked, false);
      const record = room.viewFor(seenId).self.comparisons[0];
      assert.equal(record.winnerId, winnerId);
      assert.equal(record.players.length, 2);
      assert.ok(record.players.every(player => player.cards.length === 3 && player.handLabel));
      assert.deepEqual(room.viewFor(blindId).self.comparisons, []);
      assert.equal(room.viewFor(blindId).self.cards, null);
      assert.ok(!JSON.stringify(room.viewFor(blindId)).includes('"rank"'));
      assert.deepEqual(room.viewFor('p3').self.comparisons, []);
      assert.ok(!JSON.stringify(room.viewFor('p3')).includes('"rank"'));
      room.setConnected(blindId, false);
      room.setConnected(blindId, true);
      assert.deepEqual(room.viewFor(blindId).self.comparisons, []);
      if (winnerId === blindId) {
        assert.equal(room.viewFor(blindId).costs.call, 10);
        assert.equal(room.viewFor(blindId).costs.compare, 20);
        room.action(blindId, { type: 'look' });
        assert.deepEqual(room.viewFor(blindId).self.comparisons, [], 'later looking never grants the earlier private receipt');
      }
      assert.equal(total(room), 0);
    }
  }
});

test('mixed heads-up compare keeps the blind flag and private history unchanged despite public settlement reveal', () => {
  for (const seenId of ['p1', 'p2']) {
    const { room } = setup(2, { revealMs: 5000 });
    start(room);
    const blindId = seenId === 'p1' ? 'p2' : 'p1';
    room.action(seenId, { type: 'look' });
    room.action('p1', { type: 'compare', targetId: 'p2' });
    assert.equal(room.status, 'showdown');
    assert.equal(room.player(blindId).looked, false);
    assert.deepEqual(room.viewFor(blindId).self.comparisons, []);
    assert.equal(room.viewFor(seenId).self.comparisons.length, 1);
    assert.equal(room.viewFor(blindId).reveal.players.length, 2);
    assert.equal(total(room), 0);
  }
});

test('reaching two survivors alone neither flips their hands nor ends the hand', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'fold' });
  assert.equal(room.status, 'betting');
  assert.equal(room.activePlayers().length, 2);
  assert.equal(room.turnId, 'p2');
  assert.equal(room.result, null);
  assert.equal(room.reveal, null);
  assert.ok(room.activePlayers().every(player => !player.looked));
  assert.ok(room.players.every(player => room.viewFor(player.id).self.cards === null));
  assert.ok(room.players.every(player => room.viewFor(player.id).self.comparisons.length === 0));
  room.action('p2', { type: 'call' });
  room.action('p3', { type: 'call' });
  assert.equal(room.status, 'betting');
  assert.ok(room.activePlayers().every(player => !player.looked));
});

test('multiway blind comparison reveals both hands only to target, including when the initiator loses', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  const initiator = room.viewFor('p1');
  const target = room.viewFor('p2');
  const bystander = room.viewFor('p3');
  assert.equal(room.players[0].chips, -30, 'original blind compare fee is 20');
  assert.equal(room.players[0].looked, false);
  assert.equal(room.players[1].looked, true);
  assert.equal(initiator.self.cards, null);
  assert.deepEqual(initiator.self.comparisons, []);
  assert.ok(!JSON.stringify(initiator).includes('"rank"'));
  assert.equal(target.self.comparisons.length, 1);
  assert.equal(target.self.comparisons[0].players.length, 2);
  assert.equal(target.self.comparisons[0].winnerId, 'p2');
  assert.ok(!Object.hasOwn(target.self.comparisons[0], 'recipientIds'));
  assert.deepEqual(bystander.self.comparisons, []);
  assert.equal(bystander.self.cards, null);
  room.action('p2', { type: 'fold' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.viewFor('p1').self.cards.length, 3, 'settlement reveals only their own hand');
  assert.deepEqual(room.viewFor('p1').self.comparisons, []);
});

test('winning blind initiator in a multiway compare stays blind and continues paying blind costs', () => {
  const { room } = setup(3, { deckFactory: () => fullDeckStartingWith(cards([14, 14, 14], ['S', 'H', 'D'])) });
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  assert.equal(room.players[0].folded, false);
  assert.equal(room.players[0].looked, false);
  assert.equal(room.players[1].folded, true);
  assert.equal(room.viewFor('p1').self.cards, null);
  assert.equal(room.viewFor('p1').costs.call, 10);
  assert.equal(room.viewFor('p1').costs.compare, 20);
  assert.deepEqual(room.viewFor('p1').self.comparisons, []);
  assert.equal(room.viewFor('p2').self.comparisons[0].players[0].handLabel, '豹子');
  room.action('p3', { type: 'call' });
  room.action('p1', { type: 'call' });
  assert.equal(room.players[0].chips, -40);
  room.action('p1', { type: 'look' });
  assert.deepEqual(room.viewFor('p1').self.comparisons, [], 'looking later does not grant past opponent-hand access');
  assert.equal(total(room), 0);
});

test('both-blind final compare has no private receipt or seen changes but still reveals publicly on settlement', () => {
  const { room, setTime } = setup(3, { revealMs: 5000 });
  start(room);
  room.action('p1', { type: 'fold' });
  assert.equal(room.activePlayers().length, 2);
  room.action('p2', { type: 'compare', targetId: 'p3' });
  assert.equal(room.status, 'showdown');
  assert.ok(room.players.slice(1).every(player => !player.looked));
  assert.equal(room.players[1].chips, -30, 'head-to-head blind fee remains 20');
  assert.deepEqual(room.viewFor('p2').self.comparisons, []);
  assert.deepEqual(room.viewFor('p3').self.comparisons, []);
  assert.deepEqual(room.viewFor('p1').self.comparisons, []);
  assert.ok(room.viewFor('p1').players.every(player => !Object.hasOwn(player, 'cards')));
  assert.ok(room.players.every(player => room.viewFor(player.id).reveal.players.length === 3));
  setTime(room.revealEndsAt);
  room.tick();
  assert.ok(room.players.every(player => room.viewFor(player.id).reveal === null));
  assert.ok(room.players.every(player => room.viewFor(player.id).self.comparisons.length === 0));
  assert.equal(total(room), 0);
});

test('comparison snapshots survive reconnection, cannot mutate internal records, and reset on the next hand', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  const records = room.viewFor('p2').self.comparisons;
  room.setConnected('p2', false);
  room.setConnected('p2', true);
  assert.deepEqual(room.viewFor('p2').self.comparisons, records);
  records[0].players[0].cards[0].rank = 99;
  records[0].players[0].name = 'changed';
  records[0].winnerId = 'p3';
  const fresh = room.viewFor('p2').self.comparisons;
  assert.notEqual(fresh[0].players[0].cards[0].rank, 99);
  assert.equal(fresh[0].players[0].name, '玩家1');
  assert.equal(fresh[0].winnerId, 'p2');
  room.action('p2', { type: 'fold' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.viewFor('p2').self.comparisons.length, 1);
  start(room);
  assert.ok(room.players.every(player => !player.looked));
  assert.ok(room.players.every(player => room.viewFor(player.id).self.comparisons.length === 0));
  assert.equal(room.viewFor('p2').self.cards, null);
});

test('a later comparison does not grant access to earlier comparisons involving other players', () => {
  const { room } = setup(4);
  start(room);
  room.action('p1', { type: 'compare', targetId: 'p2' });
  const firstId = room.viewFor('p2').self.comparisons[0].id;
  room.action('p2', { type: 'compare', targetId: 'p3' });
  assert.equal(room.viewFor('p2').self.comparisons.length, 2);
  assert.equal(room.viewFor('p1').self.comparisons.length, 0, 'first blind initiator was never authorized');
  const secondRecord = room.viewFor('p2').self.comparisons[1];
  assert.ok(secondRecord.id > firstId);
  assert.ok(secondRecord.players.every(player => player.id !== 'p1'));
  assert.deepEqual(room.viewFor('p3').self.comparisons, [], 'blind target does not receive the seen initiator receipt');
  assert.deepEqual(room.viewFor('p4').self.comparisons, []);
});

test('failed comparison does not reveal cards or change either seen status', () => {
  const { room } = setup(3);
  room.players[0].chips = Number.MIN_SAFE_INTEGER + 10;
  start(room);
  assert.throws(() => room.action('p1', { type: 'compare', targetId: 'p2' }), /安全范围/);
  assert.ok(room.players.every(player => !player.looked));
  assert.ok(room.players.every(player => room.viewFor(player.id).self.comparisons.length === 0));
  assert.equal(room.viewFor('p2').self.cards, null);
});

test('winning compare removes target and skips eliminated seat; looked compare costs four bases', () => {
  const { room } = setup(3);
  start(room);
  room.action('p1', { type: 'call' });
  room.action('p2', { type: 'look' });
  room.action('p2', { type: 'compare', targetId: 'p1' });
  assert.equal(room.players[0].folded, true);
  assert.equal(room.players[1].chips, -50);
  assert.equal(room.turnId, 'p3');
  room.action('p3', { type: 'call' });
  assert.equal(room.turnId, 'p2');
  assert.equal(total(room), 0);
});

test('zero and negative scores still allow ante, call, raise, compare and later readiness', () => {
  const { room } = setup();
  assert.ok(room.players.every(player => player.chips === 0));
  start(room);
  assert.equal(room.players[0].chips, -10);
  room.action('p1', { type: 'call' });
  room.action('p2', { type: 'raise', amount: 2000 });
  room.action('p1', { type: 'compare', targetId: 'p2' });
  assert.equal(room.status, 'showdown');
  assert.equal(room.players[0].chips, -4020);
  assert.equal(room.players[1].chips, 4020);
  start(room);
  assert.equal(room.players[0].chips, -4030);
  assert.equal(total(room), 0);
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
  assert.equal(room.viewFor('p3').lastAction.type, 'timeout');
  assert.match(room.viewFor('p3').lastAction.text, /玩家1.*超时.*弃牌/);
  assert.equal(room.tick(1200), true);
  assert.equal(room.status, 'showdown');
  assert.deepEqual(room.result.winnerIds, ['p3']);
  assert.equal(total(room), 0);
  assert.equal(room.viewFor('p3').lastAction.type, 'timeout');
  assert.match(room.viewFor('p3').lastAction.text, /玩家2.*超时.*弃牌/);
});

test('host kick checks ownership and target before changing state', () => {
  const { room } = setup(3);
  start(room);
  const before = room.viewFor('p1');
  assert.throws(() => room.kick('p2', 'p3', 2000), /只有房主/);
  assert.throws(() => room.kick('p1', 'p1', 2000), /不能移出自己/);
  assert.throws(() => room.kick('p1', 'missing', 2000), /不在/);
  assert.deepEqual(room.viewFor('p1'), before, 'invalid kicks do not trigger timeout mutation');
  room.setConnected('p1', false);
  assert.throws(() => room.kick('p1', 'p3'), /重新连接/);
});

test('host can remove a waiting player and receives the removed identity', () => {
  const { room } = setup(3);
  const target = room.kick('p1', 'p3');
  assert.equal(target.id, 'p3');
  assert.equal(target.name, '玩家3');
  assert.equal(room.players.length, 2);
  assert.equal(room.hostId, 'p1');
  assert.equal(room.viewFor('p1').lastAction.type, 'kick');
  assert.match(room.viewFor('p2').lastAction.text, /房主 玩家1.*玩家3.*移出房间/);
  assert.throws(() => room.viewFor('p3'), /不在/);
});

test('active kick folds and advances current player while retaining contributed chips', () => {
  const { room } = setup(4);
  start(room);
  room.action('p1', { type: 'call' });
  const kicked = room.kick('p1', 'p2', 1050);
  assert.equal(kicked.folded, true);
  assert.equal(room.turnId, 'p3');
  assert.equal(room.turnDeadline, 1150);
  assert.equal(room.pot, 50);
  assert.equal(room.players.length, 3);
  assert.equal(room.viewFor('p1').lastAction.type, 'kick');
  assert.match(room.viewFor('p1').lastAction.text, /玩家2.*自动弃牌/);
  assert.equal(total(room) + kicked.chips, 0);
});

test('kick of last opponent settles once and keeps the kick visible over the payout log', () => {
  const { room } = setup();
  start(room);
  const kicked = room.kick('p1', 'p2');
  assert.equal(room.status, 'showdown');
  assert.deepEqual(room.result.winnerIds, ['p1']);
  assert.equal(room.players[0].chips, 10);
  assert.equal(room.pot, 0);
  assert.equal(room.viewFor('p1').lastAction.type, 'kick');
  assert.equal(total(room) + kicked.chips, 0);
  assert.equal(room.tick(5000), false);
});

test('significant actions have increasing immutable IDs and final fold remains visible', () => {
  const { room } = setup();
  assert.equal(room.viewFor('p1').lastAction, null);
  start(room);
  const started = room.viewFor('p1').lastAction;
  assert.equal(started.type, 'start');
  room.action('p1', { type: 'raise', amount: 12 });
  const raised = room.viewFor('p2').lastAction;
  assert.equal(raised.type, 'raise');
  assert.ok(raised.id > started.id);
  raised.text = 'edited';
  assert.notEqual(room.viewFor('p2').lastAction.text, 'edited');
  room.action('p2', { type: 'fold' });
  const folded = room.viewFor('p1').lastAction;
  assert.equal(folded.type, 'fold');
  assert.ok(folded.id > raised.id);
  assert.match(folded.text, /玩家2.*弃牌/);
  assert.ok(room.logs.at(-1).id > folded.id, 'separate settlement log keeps monotonic IDs');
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
  assert.equal(room.players[0].chips, 20);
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
  assert.equal(total(room), 0);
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
  assert.equal(total(room), 0);
  assert.equal(room.viewFor('p1').lastAction.type, 'showdown');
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
  assert.equal(total(room), 0);
});

test('refill no longer exists and cannot change scores or readiness', () => {
  const { room } = setup();
  assert.throws(() => room.action('p1', { type: 'refill' }), /未知操作/);
  start(room);
  assert.throws(() => room.action('p1', { type: 'ready' }), /进行中/);
  assert.throws(() => room.action('p1', { type: 'refill' }), /未知操作/);
  room.action('p1', { type: 'fold' });
  room.action('p1', { type: 'ready', ready: true });
  const before = room.viewFor('p1');
  assert.throws(() => room.action('p1', { type: 'refill' }), /未知操作/);
  assert.deepEqual(room.viewFor('p1'), before);
  assert.equal(room.players[0].chips, -10);
  assert.equal(room.players[0].ready, true);
});

test('legal action sequences preserve zero-sum points while allowing negative balances', () => {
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
      else if (choice === 1 && room.viewFor(actor.id).costs.canCompare) room.action(actor.id, { type: 'compare', targetId: room.activePlayers().find(p => p.id !== actor.id).id });
      else if (choice === 2 && room.viewFor(actor.id).costs.maxRaise > room.baseBet) {
        const max = Math.min(room.baseBet + 100000, room.viewFor(actor.id).costs.maxRaise);
        room.action(actor.id, { type: 'raise', amount: room.baseBet + 1 + random(max - room.baseBet) });
      }
      else room.action(actor.id, { type: room.viewFor(actor.id).costs.canCall ? 'call' : 'fold' });
      assert.equal(total(room), expected);
      assert.ok(room.players.every(p => Number.isSafeInteger(p.chips)));
      assert.ok(step <= room.maxRounds * room.participantCount);
    }
  }
});
