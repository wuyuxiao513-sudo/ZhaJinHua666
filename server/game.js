import { compareHands, handLabel, shuffleDeck, validateCards } from './ranking.js';

const INITIAL_CHIPS = 1000;
const RAISES = [10, 20, 50, 100];

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

/** Synchronous state machine: a WebSocket handler must never await inside an action. */
export class GameRoom {
  constructor({ id, ante = 10, turnMs = 30000, maxRounds = 20, now = () => Date.now(), deckFactory = shuffleDeck }) {
    insist(typeof id === 'string' && id.length > 0, '房间编号无效');
    insist(Number.isInteger(ante) && ante >= 1 && ante <= 100, '底注无效');
    insist(Number.isInteger(turnMs) && turnMs > 0 && turnMs <= 300000, '操作时限无效');
    insist(Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 100, '轮数无效');
    this.id = id;
    this.ante = ante;
    this.turnMs = turnMs;
    this.maxRounds = maxRounds;
    this.now = now;
    this.deckFactory = deckFactory;
    this.players = [];
    this.hostId = null;
    this.status = 'waiting';
    this.pot = 0;
    this.baseBet = ante;
    this.turnId = null;
    this.turnDeadline = null;
    this.round = 1;
    this.handNumber = 0;
    this.actionsTaken = 0;
    this.participantCount = 0;
    this.result = null;
    this.logs = [];
    this.logSequence = 0;
  }

  addPlayer({ id, name, connected = true }) {
    insist(this.status !== 'betting', '本局正在进行，请稍后加入');
    insist(this.players.length < 6, '房间已满，最多 6 人');
    insist(typeof id === 'string' && id.length > 0 && !this.players.some(p => p.id === id), '玩家身份无效');
    insist(typeof name === 'string' && [...name.trim()].length >= 1 && [...name.trim()].length <= 12 && !/[\u0000-\u001f\u007f]/.test(name), '昵称须为 1–12 个字符');
    const player = { id, name: name.trim(), chips: INITIAL_CHIPS, connected: Boolean(connected), ready: false, cards: null, looked: false, folded: false, bet: 0, inHand: false };
    this.players.push(player);
    this.selectHost();
    this.log(`${player.name} 加入了房间`);
    return player;
  }

  player(id) {
    const player = this.players.find(p => p.id === id);
    insist(player, '你不在此房间中');
    return player;
  }

  selectHost() {
    if (!this.players.some(p => p.id === this.hostId && p.connected)) {
      this.hostId = (this.players.find(p => p.connected) ?? this.players[0])?.id ?? null;
    }
  }

  setConnected(id, connected) {
    const player = this.player(id);
    if (player.connected === Boolean(connected)) return false;
    player.connected = Boolean(connected);
    if (!player.connected) player.ready = false;
    this.selectHost();
    this.log(`${player.name} ${player.connected ? '已重新连接' : '暂时离线'}`);
    return true;
  }

  removePlayer(id, now = this.now()) {
    const player = this.player(id);
    const wasTurn = this.turnId === id;
    if (this.status === 'betting' && player.inHand && !player.folded) {
      player.folded = true;
      this.log(`${player.name} 离开并弃牌`);
      this.afterAction(id, now, wasTurn);
    } else {
      this.log(`${player.name} 离开了房间`);
    }
    this.players = this.players.filter(p => p.id !== id);
    this.selectHost();
    return true;
  }

  log(text) {
    this.logs.push({ id: ++this.logSequence, text });
    if (this.logs.length > 60) this.logs.shift();
  }

  activePlayers() {
    return this.players.filter(p => p.inHand && !p.folded);
  }

  cost(player, base = this.baseBet) {
    return base * (player.looked ? 2 : 1);
  }

  pay(player, amount) {
    insist(Number.isSafeInteger(amount) && amount > 0 && player.chips >= amount, '筹码不足，请弃牌；本房间不支持部分下注');
    player.chips -= amount;
    player.bet += amount;
    this.pot += amount;
  }

  start(id, now) {
    insist(this.status !== 'betting', '本局尚未结束');
    insist(id === this.hostId, '只有房主可以开始');
    const participants = this.players.filter(p => p.connected);
    insist(participants.length >= 2, '至少需要 2 位在线玩家');
    insist(participants.every(p => p.ready), '请等待所有在线玩家准备');
    insist(participants.every(p => p.chips >= this.ante), '有玩家筹码不足，请补充筹码');
    // Validate before any mutation: a faulty deck provider must not debit players.
    const deck = this.deckFactory();
    insist(Array.isArray(deck) && deck.length >= participants.length * 3, '牌组不足');
    validateCards(deck, deck.length);
    for (const player of this.players) {
      player.cards = null;
      player.looked = false;
      player.folded = false;
      player.bet = 0;
      player.inHand = false;
      player.ready = false;
    }
    this.pot = 0;
    this.baseBet = this.ante;
    this.result = null;
    this.actionsTaken = 0;
    this.participantCount = participants.length;
    this.round = 1;
    this.handNumber++;
    participants.forEach((player, index) => {
      player.cards = deck.slice(index * 3, index * 3 + 3).map(card => ({ ...card }));
      player.inHand = true;
      this.pay(player, this.ante);
    });
    this.status = 'betting';
    // Rotate the opener each hand so one seat does not always act first.
    this.turnId = participants[(this.handNumber - 1) % participants.length].id;
    this.turnDeadline = now + this.turnMs;
    this.log(`第 ${this.handNumber} 局开始，每人底注 ${this.ante}`);
  }

  action(id, action, now = this.now()) {
    insist(action && typeof action === 'object' && !Array.isArray(action) && typeof action.type === 'string', '操作格式无效');
    const player = this.player(id);
    insist(player.connected, '请重新连接后操作');
    this.tick(now);
    if (action.type === 'ready') {
      insist(this.status !== 'betting', '本局进行中，无法更改准备状态');
      insist(action.ready === undefined || typeof action.ready === 'boolean', '准备状态无效');
      insist(player.chips >= this.ante, '筹码不足，请先补充筹码');
      player.ready = action.ready ?? !player.ready;
      return;
    }
    if (action.type === 'start') return this.start(id, now);
    if (action.type === 'refill') {
      insist(this.status !== 'betting', '请在本局结束后补充筹码');
      insist(player.chips < INITIAL_CHIPS, '筹码充足，无需补充');
      player.chips = INITIAL_CHIPS;
      player.ready = false;
      this.log(`${player.name} 已补充娱乐筹码至 ${INITIAL_CHIPS}`);
      return;
    }
    insist(['look', 'call', 'raise', 'fold', 'compare'].includes(action.type), '未知操作');
    insist(this.status === 'betting' && player.inHand && !player.folded, '你已不在本局中');
    if (action.type === 'look') {
      insist(!player.looked, '你已经看过牌了');
      player.looked = true;
      this.log(`${player.name} 看牌了`);
      return;
    }
    insist(this.turnId === id, '还没有轮到你');
    if (action.type === 'call') {
      const amount = this.cost(player);
      this.pay(player, amount);
      this.log(`${player.name} ${player.looked ? '跟注' : '闷牌'} ${amount}`);
    } else if (action.type === 'raise') {
      insist(RAISES.includes(action.amount) && action.amount > this.baseBet, '加注须选择更高的有效底注');
      this.pay(player, this.cost(player, action.amount));
      this.baseBet = action.amount;
      this.log(`${player.name} 加注，单注升至 ${this.baseBet}`);
    } else if (action.type === 'fold') {
      player.folded = true;
      this.log(`${player.name} 弃牌了`);
    } else {
      const target = this.players.find(p => p.id === action.targetId);
      insist(target && target.id !== id && target.inHand && !target.folded, '请选择仍在本局中的其他玩家');
      this.pay(player, 2 * this.cost(player));
      // Equal ranks eliminate the initiator; suit has no tie-breaking priority.
      const loser = compareHands(player.cards, target.cards) > 0 ? target : player;
      loser.folded = true;
      this.log(`${player.name} 与 ${target.name} 比牌，${loser.name} 出局`);
    }
    this.afterAction(id, now);
  }

  afterAction(actorId, now, consumesTurn = true) {
    if (this.status !== 'betting') return;
    const survivors = this.activePlayers();
    if (survivors.length === 1) return this.settle(survivors, '其余玩家已弃牌或比牌出局');
    insist(survivors.length >= 2, '对局状态异常');
    if (!consumesTurn) return;
    this.actionsTaken++;
    if (this.actionsTaken >= this.maxRounds * this.participantCount) {
      let winners = [survivors[0]];
      for (const candidate of survivors.slice(1)) {
        const comparison = compareHands(candidate.cards, winners[0].cards);
        if (comparison > 0) winners = [candidate];
        else if (comparison === 0) winners.push(candidate);
      }
      return this.settle(winners, '达到轮数上限，系统自动比牌');
    }
    this.round = Math.floor(this.actionsTaken / this.participantCount) + 1;
    const actorIndex = this.players.findIndex(p => p.id === actorId);
    for (let step = 1; step <= this.players.length; step++) {
      const next = this.players[(actorIndex + step) % this.players.length];
      if (next.inHand && !next.folded) {
        this.turnId = next.id;
        this.turnDeadline = now + this.turnMs;
        return;
      }
    }
  }

  settle(winners, reason) {
    if (this.status !== 'betting') return;
    const totalPot = this.pot;
    const share = Math.floor(totalPot / winners.length);
    const remainder = totalPot % winners.length;
    const payouts = Object.create(null);
    winners.forEach((player, index) => {
      const amount = share + (index < remainder ? 1 : 0);
      player.chips += amount;
      payouts[player.id] = amount;
    });
    this.pot = 0;
    this.status = 'showdown';
    this.turnId = null;
    this.turnDeadline = null;
    this.players.forEach(player => { player.ready = false; });
    this.result = { winnerIds: winners.map(p => p.id), payouts, totalPot, reason };
    this.log(`${winners.map(p => p.name).join('、')} ${winners.length > 1 ? '平分' : '赢得'}底池 ${totalPot}`);
  }

  tick(now = this.now()) {
    if (this.status !== 'betting' || now < this.turnDeadline) return false;
    const actor = this.player(this.turnId);
    actor.folded = true;
    this.log(`${actor.name} 操作超时，自动弃牌`);
    this.afterAction(actor.id, now);
    return true;
  }

  viewFor(id) {
    const own = this.player(id);
    const visible = own.cards && (own.looked || this.status === 'showdown');
    return {
      id: this.id,
      hostId: this.hostId,
      status: this.status,
      players: this.players.map(({ id: playerId, name, chips, connected, ready, looked, folded, bet, inHand }) => ({ id: playerId, name, chips, connected, ready, looked, folded, bet, inHand })),
      pot: this.pot,
      baseBet: this.baseBet,
      ante: this.ante,
      turnId: this.turnId,
      round: this.round,
      maxRounds: this.maxRounds,
      turnDeadline: this.turnDeadline,
      handNumber: this.handNumber,
      logs: this.logs.map(entry => ({ ...entry })),
      result: this.result ? { ...this.result, winnerIds: [...this.result.winnerIds], payouts: { ...this.result.payouts } } : null,
      self: { id, cards: visible ? own.cards.map(card => ({ ...card })) : null, handLabel: visible ? handLabel(own.cards) : null },
      costs: {
        call: this.cost(own),
        compare: 2 * this.cost(own),
        raises: RAISES.filter(amount => amount > this.baseBet).map(amount => ({ amount, cost: this.cost(own, amount) })),
      },
    };
  }
}
