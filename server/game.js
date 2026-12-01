import { compareHands, handLabel, shuffleDeck, validateCards } from './ranking.js';

const INITIAL_CHIPS = 0;
const MAX_POINTS = Number.MAX_SAFE_INTEGER;
const RAISE_SUGGESTIONS = [20, 50, 100, 200, 500];
const COMPARISON_LIMIT = 20;

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

/** Synchronous state machine: a WebSocket handler must never await inside an action. */
export class GameRoom {
  constructor({ id, ante = 1, turnMs = 30000, maxRounds = 20, revealMs = 5000, now = () => Date.now(), deckFactory = shuffleDeck }) {
    insist(typeof id === 'string' && id.length > 0, '房间编号无效');
    insist(Number.isInteger(ante) && ante >= 1 && ante <= 100, '底注无效');
    insist(Number.isInteger(turnMs) && turnMs > 0 && turnMs <= 300000, '操作时限无效');
    insist(Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 100, '轮数无效');
    insist(Number.isInteger(revealMs) && revealMs >= 0 && revealMs <= 60000, '亮牌时限无效');
    this.id = id;
    this.ante = ante;
    this.turnMs = turnMs;
    this.maxRounds = maxRounds;
    this.revealMs = revealMs;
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
    this.lastAction = null;
    this.comparisons = [];
    // Table-wide, including cards held by players who later leave the room.
    this.lastDeal = new Set();
    this.dealtHands = [];
    this.reveal = null;
    this.revealEndsAt = null;
    this.revealAudience = new Set();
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

  removePlayer(id, now = this.now(), notice = null) {
    const player = this.player(id);
    const wasTurn = this.turnId === id;
    if (this.status === 'betting' && player.inHand && !player.folded) {
      player.folded = true;
      this.log(notice?.text ?? `${player.name} 离开并弃牌`, notice?.type ?? 'fold');
      this.afterAction(id, now, wasTurn);
    } else {
      this.log(notice?.text ?? `${player.name} 离开了房间`, notice?.type ?? 'leave');
    }
    this.players = this.players.filter(p => p.id !== id);
    this.revealAudience.delete(id);
    this.selectHost();
    return true;
  }

  kick(hostId, targetId, now = this.now()) {
    const host = this.player(hostId);
    insist(host.connected, '请重新连接后操作');
    insist(hostId === this.hostId, '只有房主可以移出玩家');
    insist(targetId !== hostId, '不能移出自己，请使用离开房间');
    const target = this.player(targetId);
    this.tick(now);
    const active = this.status === 'betting' && target.inHand && !target.folded;
    this.removePlayer(targetId, now, {
      type: 'kick',
      text: `房主 ${host.name} 将 ${target.name} 移出房间${active ? '，该玩家自动弃牌' : ''}`,
    });
    return target;
  }

  log(text, type = null) {
    const entry = { id: ++this.logSequence, text };
    this.logs.push(entry);
    if (this.logs.length > 60) this.logs.shift();
    if (type) this.lastAction = { ...entry, type };
    return entry;
  }

  activePlayers() {
    return this.players.filter(p => p.inHand && !p.folded);
  }

  cost(player, base = this.baseBet) {
    return base * (player.looked ? 2 : 1);
  }

  /** A precision boundary, never a wallet/credit limit: negative scores are legal. */
  paymentLimit(player) {
    if (!Number.isSafeInteger(player.chips) || !Number.isSafeInteger(player.bet) || player.bet < 0 || !Number.isSafeInteger(this.pot) || this.pot < 0) return 0;
    let limit = Math.min(
      player.chips < 0 ? MAX_POINTS + player.chips : MAX_POINTS,
      MAX_POINTS - player.bet,
      MAX_POINTS - this.pot,
    );
    for (const candidate of this.activePlayers()) {
      const possiblePayoutBalance = candidate.chips + this.pot;
      if (!Number.isSafeInteger(candidate.chips) || !Number.isSafeInteger(possiblePayoutBalance)) return 0;
      // The payer's deduction and contribution cancel if they later win the pot.
      if (candidate.id !== player.id && possiblePayoutBalance > 0) {
        limit = Math.min(limit, MAX_POINTS - possiblePayoutBalance);
      }
    }
    return Math.max(0, limit);
  }

  pay(player, amount) {
    insist(Number.isSafeInteger(amount) && amount > 0 && amount <= this.paymentLimit(player), '积分数值超出安全范围，无法精确计算此操作');
    player.chips -= amount;
    player.bet += amount;
    this.pot += amount;
  }

  start(id, now) {
    insist(this.status !== 'betting', '本局尚未结束');
    insist(this.revealEndsAt === null || now >= this.revealEndsAt, '正在亮牌，请等待亮牌倒计时结束');
    insist(id === this.hostId, '只有房主可以开始');
    const participants = this.players.filter(p => p.connected);
    insist(participants.length >= 2, '至少需要 2 位在线玩家');
    insist(participants.every(p => p.ready), '请等待所有在线玩家准备');
    const antePot = this.ante * participants.length;
    insist(Number.isSafeInteger(antePot) && participants.every(player =>
      Number.isSafeInteger(player.chips) && Number.isSafeInteger(player.chips - this.ante)
      && Number.isSafeInteger(player.chips - this.ante + antePot)
    ), '底注结算将超出积分安全范围');
    // Validate before any mutation: a faulty deck provider must not debit players.
    const deck = this.deckFactory();
    insist(Array.isArray(deck) && deck.length >= participants.length * 3, '牌组不足');
    validateCards(deck, deck.length);
    // Shuffle a fresh deck first, then exclude every card dealt in the previous
    // hand. Only the immediately preceding deal is excluded, not all history.
    const eligibleDeck = deck.filter(card => !this.lastDeal.has(`${card.rank}${card.suit}`));
    insist(eligibleDeck.length >= participants.length * 3, '排除上一局牌后，可用牌组不足');
    for (const player of this.players) {
      player.cards = null;
      player.looked = false;
      player.folded = false;
      player.bet = 0;
      player.inHand = false;
      player.ready = false;
    }
    this.pot = antePot;
    this.baseBet = this.ante;
    this.result = null;
    this.comparisons = [];
    this.reveal = null;
    this.revealEndsAt = null;
    this.revealAudience.clear();
    this.actionsTaken = 0;
    this.participantCount = participants.length;
    this.round = 1;
    this.handNumber++;
    participants.forEach((player, index) => {
      player.cards = eligibleDeck.slice(index * 3, index * 3 + 3).map(card => ({ ...card }));
      player.inHand = true;
      // Every ante and possible payout was validated before resetting the hand.
      player.chips -= this.ante;
      player.bet = this.ante;
    });
    this.lastDeal = new Set(participants.flatMap(player => player.cards.map(card => `${card.rank}${card.suit}`)));
    this.dealtHands = participants.map(player => ({
      id: player.id,
      name: player.name,
      cards: player.cards.map(card => ({ ...card })),
      handLabel: handLabel(player.cards),
    }));
    this.status = 'betting';
    // Rotate the opener each hand so one seat does not always act first.
    this.turnId = participants[(this.handNumber - 1) % participants.length].id;
    this.turnDeadline = now + this.turnMs;
    this.log(`第 ${this.handNumber} 局开始，每人底注 ${this.ante}`, 'start');
  }

  action(id, action, now = this.now()) {
    insist(action && typeof action === 'object' && !Array.isArray(action) && typeof action.type === 'string', '操作格式无效');
    const player = this.player(id);
    insist(player.connected, '请重新连接后操作');
    this.tick(now);
    if (action.type === 'ready') {
      insist(this.status !== 'betting', '本局进行中，无法更改准备状态');
      insist(action.ready === undefined || typeof action.ready === 'boolean', '准备状态无效');
      player.ready = action.ready ?? !player.ready;
      return;
    }
    if (action.type === 'start') return this.start(id, now);
    insist(['look', 'call', 'raise', 'fold', 'compare'].includes(action.type), '未知操作');
    insist(this.status === 'betting' && player.inHand && !player.folded, '你已不在本局中');
    if (action.type === 'look') {
      insist(!player.looked, '你已经看过牌了');
      player.looked = true;
      this.log(`${player.name} 看牌了`, 'look');
      return;
    }
    insist(this.turnId === id, '还没有轮到你');
    if (action.type === 'call') {
      const amount = this.cost(player);
      this.pay(player, amount);
      this.log(`${player.name} ${player.looked ? '跟注' : '闷牌'} ${amount}`, 'call');
    } else if (action.type === 'raise') {
      insist(Number.isSafeInteger(action.amount) && action.amount > this.baseBet, '加注金额须为大于当前单注的安全整数');
      this.pay(player, this.cost(player, action.amount));
      this.baseBet = action.amount;
      this.log(`${player.name} 加注，单注升至 ${this.baseBet}`, 'raise');
    } else if (action.type === 'fold') {
      player.folded = true;
      this.log(`${player.name} 弃牌了`, 'fold');
    } else {
      const target = this.players.find(p => p.id === action.targetId);
      insist(target && target.id !== id && target.inHand && !target.folded, '请选择仍在本局中的其他玩家');
      const seenParticipants = [player, target].filter(participant => participant.looked);
      // Seen players alone receive a private receipt. With two blind players,
      // a multiway compare reveals to its target; a heads-up compare reveals to
      // neither player privately and leaves the ordinary end-of-hand reveal intact.
      const recipientIds = seenParticipants.length
        ? seenParticipants.map(participant => participant.id)
        : this.activePlayers().length > 2 ? [target.id] : [];
      this.pay(player, 2 * this.cost(player));
      // Equal ranks eliminate the initiator; suit has no tie-breaking priority.
      const loser = compareHands(player.cards, target.cards) > 0 ? target : player;
      const winner = loser === player ? target : player;
      // Charge the original fee before changing any seen status. A blind player
      // stays blind unless they actually receive the comparison receipt.
      if (recipientIds.includes(player.id)) player.looked = true;
      if (recipientIds.includes(target.id)) target.looked = true;
      loser.folded = true;
      const entry = this.log(`${player.name} 与 ${target.name} 比牌，${loser.name} 出局`, 'compare');
      if (recipientIds.length) this.comparisons.push({
        id: entry.id,
        initiatorId: player.id,
        targetId: target.id,
        winnerId: winner.id,
        recipientIds,
        players: [player, target].map(participant => ({
          id: participant.id,
          name: participant.name,
          cards: participant.cards.map(card => ({ ...card })),
          handLabel: handLabel(participant.cards),
        })),
      });
      if (this.comparisons.length > COMPARISON_LIMIT) this.comparisons.shift();
    }
    this.afterAction(id, now);
  }

  afterAction(actorId, now, consumesTurn = true) {
    if (this.status !== 'betting') return;
    const survivors = this.activePlayers();
    if (survivors.length === 1) return this.settle(survivors, '其余玩家已弃牌或比牌出局', now);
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
      return this.settle(winners, '达到轮数上限，系统自动比牌', now);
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

  settle(winners, reason, now = this.now()) {
    if (this.status !== 'betting') return;
    const totalPot = this.pot;
    const share = Math.floor(totalPot / winners.length);
    const remainder = totalPot % winners.length;
    const payouts = Object.create(null);
    winners.forEach((player, index) => {
      const amount = share + (index < remainder ? 1 : 0);
      insist(Number.isSafeInteger(amount) && Number.isSafeInteger(player.chips + amount), '结算将超出积分安全范围');
      payouts[player.id] = amount;
    });
    for (const player of winners) player.chips += payouts[player.id];
    this.pot = 0;
    this.status = 'showdown';
    this.turnId = null;
    this.turnDeadline = null;
    this.players.forEach(player => { player.ready = false; });
    this.result = { winnerIds: winners.map(p => p.id), payouts, totalPot, reason };
    if (this.revealMs > 0) {
      this.revealEndsAt = now + this.revealMs;
      this.revealAudience = new Set(this.players.map(player => player.id));
      this.reveal = { endsAt: this.revealEndsAt, players: this.dealtHands };
    }
    // Keep the triggering compare/fold/timeout/kick prominent when it ends the
    // hand; the result separately communicates the payout to all players.
    const preserveAction = ['compare', 'fold', 'timeout', 'kick'].includes(this.lastAction?.type);
    this.log(`${winners.map(p => p.name).join('、')} ${winners.length > 1 ? '平分' : '赢得'}底池 ${totalPot}`, preserveAction ? null : 'showdown');
  }

  tick(now = this.now()) {
    let changed = false;
    if (this.revealEndsAt !== null && now >= this.revealEndsAt) {
      this.reveal = null;
      this.revealEndsAt = null;
      this.revealAudience.clear();
      changed = true;
    }
    if (this.status !== 'betting' || now < this.turnDeadline) return changed;
    const actor = this.player(this.turnId);
    actor.folded = true;
    this.log(`${actor.name} 操作超时，自动弃牌`, 'timeout');
    this.afterAction(actor.id, now);
    return true;
  }

  viewFor(id) {
    const own = this.player(id);
    const visible = own.cards && (own.looked || this.status === 'showdown');
    const revealVisible = this.reveal && this.revealAudience.has(id) && this.now() < this.revealEndsAt;
    const paymentLimit = this.paymentLimit(own);
    const maxRaise = Math.floor(paymentLimit / (own.looked ? 2 : 1));
    const call = this.cost(own);
    const compare = 2 * call;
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
      lastAction: this.lastAction ? { ...this.lastAction } : null,
      revealEndsAt: this.revealEndsAt,
      reveal: revealVisible ? {
        endsAt: this.reveal.endsAt,
        players: this.reveal.players.map(player => ({ ...player, cards: player.cards.map(card => ({ ...card })) })),
      } : null,
      result: this.result ? { ...this.result, winnerIds: [...this.result.winnerIds], payouts: { ...this.result.payouts } } : null,
      self: {
        id,
        cards: visible ? own.cards.map(card => ({ ...card })) : null,
        handLabel: visible ? handLabel(own.cards) : null,
        comparisons: this.comparisons.filter(record => record.recipientIds.includes(id)).map(record => ({
          id: record.id,
          initiatorId: record.initiatorId,
          targetId: record.targetId,
          winnerId: record.winnerId,
          players: record.players.map(participant => ({ ...participant, cards: participant.cards.map(card => ({ ...card })) })),
        })),
      },
      costs: {
        call,
        compare,
        canCall: Number.isSafeInteger(call) && call <= paymentLimit,
        canCompare: Number.isSafeInteger(compare) && compare <= paymentLimit,
        minRaise: this.baseBet + 1,
        maxRaise,
        raises: RAISE_SUGGESTIONS.filter(amount => amount > this.baseBet && amount <= maxRaise).map(amount => ({ amount, cost: this.cost(own, amount) })),
      },
    };
  }
}
