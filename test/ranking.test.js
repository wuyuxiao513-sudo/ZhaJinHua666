import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeck, shuffleDeck, handRank, compareHands, handLabel } from '../server/ranking.js';

const hand = (ranks, suits = ['S', 'H', 'D']) => ranks.map((rank, i) => ({ rank, suit: suits[i] }));

test('A23 is ace-high and suited A23 is a flush, never a straight', () => {
  assert.deepEqual(handRank(hand([14, 2, 3])), [1, 14, 3, 2]);
  assert.deepEqual(handRank(hand([14, 2, 3], ['S', 'S', 'S'])), [4, 14, 3, 2]);
  assert.equal(handLabel(hand([14, 2, 3])), '散牌');
  assert.equal(handLabel(hand([14, 2, 3], ['H', 'H', 'H'])), '金花');
  assert.equal(compareHands(hand([14, 3, 2]), hand([14, 4, 2])), -1);
});

test('exactly 234 through QKA are straights and rank by highest card', () => {
  for (let low = 2; low <= 12; low++) {
    assert.deepEqual(handRank(hand([low + 2, low, low + 1])), [3, low + 2]);
    assert.deepEqual(handRank(hand([low, low + 1, low + 2], ['C', 'C', 'C'])), [5, low + 2]);
  }
  assert.equal(compareHands(hand([12, 13, 14]), hand([11, 12, 13])), 1);
  assert.equal(handRank(hand([13, 14, 2]))[0], 1);
});

test('category precedence: trips > straight flush > flush > straight > pair > high card', () => {
  const hands = [hand([14, 13, 9]), hand([2, 2, 3]), hand([2, 3, 4]), hand([2, 4, 6], ['H', 'H', 'H']), hand([2, 3, 4], ['H', 'H', 'H']), hand([2, 2, 2])];
  for (let i = 0; i < hands.length; i++) {
    assert.equal(handRank(hands[i])[0], i + 1);
    for (let j = 0; j < i; j++) assert.equal(compareHands(hands[i], hands[j]), 1);
  }
});

test('pairs compare pair rank then kicker; other equal categories compare descending ranks', () => {
  assert.equal(compareHands(hand([10, 10, 2]), hand([9, 9, 14])), 1);
  assert.equal(compareHands(hand([10, 10, 3]), hand([10, 10, 2])), 1);
  assert.equal(compareHands(hand([14, 8, 4]), hand([14, 8, 3])), 1);
  assert.equal(compareHands(hand([14, 8, 4], ['C', 'C', 'C']), hand([14, 8, 3], ['S', 'S', 'S'])), 1);
  assert.equal(compareHands(hand([3, 3, 3]), hand([2, 2, 2])), 1);
});

test('suits do not break ties; card order does not matter', () => {
  assert.equal(compareHands(hand([14, 12, 9]), hand([9, 14, 12], ['C', 'D', 'H'])), 0);
  assert.equal(compareHands(hand([3, 4, 5], ['S', 'S', 'S']), hand([5, 3, 4], ['H', 'H', 'H'])), 0);
  assert.equal(compareHands(hand([3, 3, 14]), hand([14, 3, 3], ['C', 'S', 'D'])), 0);
});

test('52 unique cards remain unique after shuffling without modifying source', () => {
  const deck = createDeck();
  const before = structuredClone(deck);
  const shuffled = shuffleDeck(deck);
  assert.equal(deck.length, 52);
  assert.equal(new Set(shuffled.map(c => `${c.rank}${c.suit}`)).size, 52);
  assert.deepEqual(deck, before);
  assert.notEqual(shuffled[0], deck[0]);
});

test('invalid and duplicate cards are rejected', () => {
  for (const invalid of [null, [], hand([1, 2, 3]), hand([15, 2, 3]), hand([2.5, 3, 4]), hand([2, 3, 4], ['X', 'H', 'D']), hand([2, 2, 3], ['S', 'S', 'H'])]) {
    assert.throws(() => handRank(invalid), /牌组无效/);
  }
});

test('all 22,100 legal hands have the expected category distribution without A23 straights', () => {
  const deck = createDeck();
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (let a = 0; a < 50; a++) {
    for (let b = a + 1; b < 51; b++) {
      for (let c = b + 1; c < 52; c++) counts[handRank([deck[a], deck[b], deck[c]])[0]]++;
    }
  }
  assert.deepEqual(counts, [0, 16500, 3744, 660, 1100, 44, 52]);
});
