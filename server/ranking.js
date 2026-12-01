import { randomInt } from 'node:crypto';

export const SUITS = Object.freeze(['S', 'H', 'D', 'C']);
const LABELS = ['散牌', '对子', '顺子', '金花', '顺金', '豹子'];

export function createDeck() {
  return SUITS.flatMap(suit => Array.from({ length: 13 }, (_, i) => ({ rank: i + 2, suit })));
}

/** Fisher–Yates with unbiased cryptographic randomness; never runs in the client. */
export function shuffleDeck(deck = createDeck()) {
  const shuffled = deck.map(card => ({ ...card }));
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export function validateCards(cards, expectedLength = 3) {
  if (!Array.isArray(cards) || cards.length !== expectedLength || cards.some(card =>
    !card || !Number.isInteger(card.rank) || card.rank < 2 || card.rank > 14 || !SUITS.includes(card.suit)
  ) || new Set(cards.map(card => `${card.rank}${card.suit}`)).size !== cards.length) {
    throw new Error('牌组无效');
  }
}

/** Lexicographic rank: suit never breaks a tie. A is always 14, including A23. */
export function handRank(cards) {
  validateCards(cards);
  const ranks = cards.map(card => card.rank).sort((a, b) => b - a);
  const distinct = new Set(ranks).size;
  const flush = cards.every(card => card.suit === cards[0].suit);
  const straight = distinct === 3 && ranks[0] - ranks[2] === 2;
  if (distinct === 1) return [6, ranks[0]];
  if (flush && straight) return [5, ranks[0]];
  if (flush) return [4, ...ranks];
  if (straight) return [3, ranks[0]];
  if (distinct === 2) {
    const pair = ranks[0] === ranks[1] ? ranks[0] : ranks[1];
    return [2, pair, ranks.find(rank => rank !== pair)];
  }
  return [1, ...ranks];
}

export function compareHands(left, right) {
  const a = handRank(left);
  const b = handRank(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function handLabel(cards) {
  return LABELS[handRank(cards)[0] - 1];
}
