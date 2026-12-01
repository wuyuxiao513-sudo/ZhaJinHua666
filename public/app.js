const $ = (id) => document.getElementById(id);
const storage = {
  get(key, session = false) { try { return (session ? sessionStorage : localStorage).getItem(key); } catch { return null; } },
  set(key, value, session = false) { try { (session ? sessionStorage : localStorage).setItem(key, value); } catch { /* Play still works without browser storage. */ } },
};
const suits = { S: '♠', H: '♥', D: '♦', C: '♣' };
const ranks = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const number = (value) => Number(value || 0).toLocaleString('zh-CN');
const points = (value) => Number(value) < 0 ? `−${number(Math.abs(Number(value)))}` : number(value);
let socket;
let room = null;
let connected = false;
let replaced = false;
let retryCount = 0;
let retryTimer;
let pending = null;
let pendingTimer;
let toastTimer;
let serverOffset = 0;
let turnDuration = 30000;
let lastDeadline = null;
let playerId = null;
let lastRenderPhase = null;
let feedbackKey = null;
let comparisonScope = null;
const comparisonNodes = new Map();
let chatRoomId = null;
const chatNodes = new Map();
let unreadChats = 0;
let chatPending = null;
let chatPendingTimer;
let chatCooldownUntil = 0;
let chatCooldownTimer;
const motionTimers = new WeakMap();
let dialogContext = null;
let revealScope = null;
let revealDeadline = null;
let bubbleRoomId = null;
const seatBubbles = new Map();
const requestId = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function notify(message, isError = false) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').classList.toggle('error', isError);
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}

function setConnection(label, status = '') {
  $('connection').textContent = label;
  $('connection').className = `connection ${status}`;
}

function updateDisabled() {
  document.querySelectorAll('[data-command]').forEach((button) => {
    button.disabled = !connected || Boolean(pending) || button.dataset.unavailable === 'true';
  });
  updateChatControls();
}

function clearPending() {
  pending = null;
  clearTimeout(pendingTimer);
  updateDisabled();
}

function command(type, data = {}) {
  if (!connected || socket?.readyState !== WebSocket.OPEN) {
    notify('正在恢复连接，请稍等。', true);
    return false;
  }
  if (pending) return false;
  const id = requestId();
  pending = id;
  document.body.dataset.selectedAction = type;
  updateDisabled();
  try {
    socket.send(JSON.stringify({ ...data, type, requestId: id }));
  } catch {
    clearPending();
    notify('连接已中断，正在重新连接。', true);
    socket.close();
    return false;
  }
  pendingTimer = setTimeout(() => {
    // An action may already have reached the server. Reconnect for authoritative state,
    // rather than replaying a bet whose acknowledgement was lost.
    if (pending === id) {
      notify('响应较慢，正在重新同步牌局。');
      socket.close();
    }
  }, 10000);
  return true;
}

function revealMobileOutcome(previousRoom) {
  if ($('showdown-dialog').open) return;
  if (!previousRoom
      || previousRoom.id !== room.id || previousRoom.handNumber !== room.handNumber) return;
  const settled = previousRoom.status === 'betting' && room.status === 'showdown' && room.result;
  const revealed = room.status === 'betting' && !previousRoom.self?.cards?.length && room.self?.cards?.length;
  const priorIds = new Set((previousRoom.self?.comparisons || []).map(record => record.id));
  const compared = (room.self?.comparisons || []).some(record => !priorIds.has(record.id));
  if (!settled && !revealed && !compared) return;
  const expectedRoom = room.id;
  const expectedHand = room.handNumber;
  requestAnimationFrame(() => {
    if (!room || room.id !== expectedRoom || room.handNumber !== expectedHand) return;
    const target = compared ? $('private-comparisons') : settled ? $('result-banner') : document.querySelector('.hand-panel');
    const rect = target.getBoundingClientRect();
    const dock = document.querySelector('.action-panel');
    const dockTop = getComputedStyle(dock).position === 'fixed' ? Math.min(window.innerHeight, dock.getBoundingClientRect().top) : window.innerHeight;
    if (rect.top >= 16 && rect.bottom <= dockTop - 16) return;
    // Center the new outcome in the usable viewport above the fixed action dock.
    const top = window.scrollY + rect.top - Math.max(16, (dockTop - rect.height) / 2);
    window.scrollTo({ top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  });
}

function connect() {
  clearTimeout(retryTimer);
  if (replaced) return;
  setConnection(retryCount ? '正在重连' : '正在连接');
  const nextSocket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
  socket = nextSocket;
  let greeted = false;
  let firstSnapshot = true;
  const helloTimer = setTimeout(() => { if (!greeted) nextSocket.close(); }, 10000);
  nextSocket.addEventListener('open', () => {
    nextSocket.send(JSON.stringify({ type: 'hello', token: storage.get('zjh-token', true) }));
  });
  nextSocket.addEventListener('message', (event) => {
    if (socket !== nextSocket) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'welcome') {
      greeted = true;
      clearTimeout(helloTimer);
      connected = true;
      retryCount = 0;
      playerId = message.playerId;
      storage.set('zjh-token', message.token, true);
      setConnection('已连接', 'online');
      if (!message.roomId) {
        const hadRoom = Boolean(room);
        room = null;
        render();
        if (hadRoom) notify('原房间已结束或会话已过期，可以重新开一桌。');
      }
      updateDisabled();
    } else if (message.type === 'state') {
      if (typeof message.serverTime === 'number') serverOffset = message.serverTime - Date.now();
      const previousRoom = room;
      room = message.room;
      if (room.turnDeadline && room.turnDeadline !== lastDeadline) {
        turnDuration = Math.max(1000, room.turnDeadline - Date.now() - serverOffset);
        lastDeadline = room.turnDeadline;
      }
      const gameState = (value) => value ? JSON.stringify({ ...value, chat: undefined }) : null;
      if (gameState(previousRoom) !== gameState(room)) render(!firstSnapshot, previousRoom);
      else renderChat(false);
      // Initial/reconnect snapshots restore state without moving the reader's viewport.
      if (!firstSnapshot) revealMobileOutcome(previousRoom);
      firstSnapshot = false;
    } else if (message.type === 'chat') {
      if (!room || message.roomId !== room.id || !message.message) return;
      room.chat ||= [];
      if (!room.chat.some(entry => entry.id === message.message.id)) {
        room.chat.push(message.message);
        room.chat = room.chat.slice(-50);
        renderChat(true);
        showSeatBubble(message.message);
      }
    } else if (message.type === 'ack') {
      if (message.requestId === pending) clearPending();
      if (message.requestId === chatPending?.id) finishChat(true);
    } else if (message.type === 'error') {
      if (message.requestId === chatPending?.id) {
        finishChat(false, message.message || '发送失败，请稍后重试。');
        return;
      }
      if (!message.requestId || message.requestId === pending) clearPending();
      notify(message.message || '这次操作未完成，请重试。', true);
    } else if (message.type === 'left' || message.type === 'kicked') {
      room = null;
      clearPending();
      history.replaceState(null, '', location.pathname);
      render();
      notify(message.type === 'kicked' ? message.message || '房主已将你移出房间，可以创建或加入其他房间。' : '已离开房间。', message.type === 'kicked');
    } else if (message.type === 'replaced') {
      replaced = true;
      connected = false;
      clearTimeout(retryTimer);
      clearPending();
      setConnection('会话已转移', 'offline');
      openDialog('当前会话已在另一页面打开', '为避免重复操作，这个页面已暂停。继续使用另一页面，或刷新当前页面重新连接。', [
        { text: '刷新并连接', primary: true, run: () => location.reload() },
      ]);
      nextSocket.close();
    }
  });
  nextSocket.addEventListener('error', () => { /* close drives the single retry loop */ });
  nextSocket.addEventListener('close', () => {
    clearTimeout(helloTimer);
    if (socket !== nextSocket) return;
    connected = false;
    clearPending();
    if (chatPending) finishChat(false, '连接中断，消息可能已送达；重连后请先查看聊天记录。');
    if (replaced) return;
    setConnection('连接中断', 'offline');
    if ($('action-dialog').open) $('action-dialog').close();
    retryCount += 1;
    retryTimer = setTimeout(connect, Math.min(1000 * 2 ** Math.min(retryCount - 1, 4), 10000));
  });
}

function makeCard(card, empty = false) {
  const node = element('div', `playing-card${card ? (['H', 'D'].includes(card.suit) ? ' red' : '') : ' back'}${empty ? ' empty' : ''}`);
  if (!card) {
    node.textContent = '♠';
    node.setAttribute('aria-label', empty ? '等待发牌' : '尚未看牌');
    return node;
  }
  const face = ranks[card.rank] || String(card.rank);
  node.setAttribute('aria-label', `${{ S: '黑桃', H: '红桃', D: '方块', C: '梅花' }[card.suit]}${face}`);
  node.append(element('span', 'rank', face), element('span', 'suit', suits[card.suit]), element('span', 'big-suit', suits[card.suit]));
  return node;
}

function myPlayer() { return room?.players.find((player) => player.id === playerId); }
function playerName(id) { return room?.players.find((player) => player.id === id)?.name || '玩家'; }

function updateDockHeight() {
  const dock = document.querySelector('.action-panel');
  if (!dock || !room) return;
  document.documentElement.style.setProperty('--action-dock-height', `${Math.ceil(dock.getBoundingClientRect().height)}px`);
}

function comparisonVisibility(target) {
  const me = myPlayer();
  const activeCount = room.players.filter(player => player.inHand && !player.folded).length;
  if (me.looked && target.looked) return { key: 'both-looked', label: '双方可看牌', text: '双方均已看牌，本次仅你和对方能查看双方手牌，其他人看不到。' };
  if (me.looked) return { key: 'self-looked', label: '仅你可看牌', text: '只有你已经看牌，本次仅你能查看双方手牌；对方仍保持闷牌，只知道胜负。' };
  if (target.looked) return { key: 'target-looked', label: '仅对方可看牌', text: '只有对方已经看牌，本次仅对方能查看双方手牌；你仍保持闷牌，只知道胜负。' };
  if (activeCount > 2) return { key: 'blind-multiplayer', label: '对方看牌，你仍闷牌', text: '双方都未看牌且场上多于两人，本次仅对方能查看双方手牌，并转为已看牌；你保持闷牌，只知道胜负。' };
  return { key: 'blind-final-two', label: '双方保持闷牌', text: '双方均未看牌且场上仅剩两人，本次比牌不会私下翻牌，也不会将任何一方改为已看牌。本局结算后仍会按规则全桌公开亮牌 5 秒。' };
}

function refreshCompareChoices() {
  document.querySelectorAll('[data-compare-target]').forEach(node => {
    const target = room.players.find(player => player.id === node.dataset.compareTarget && player.inHand && !player.folded);
    node.dataset.unavailable = String(!target);
    const subtitle = node.querySelector('span');
    if (!target) { if (subtitle) subtitle.textContent = '已退出本局'; return; }
    const visibility = comparisonVisibility(target);
    if (subtitle) subtitle.textContent = `${target.looked ? '对方已看' : '对方未看'} · ${visibility.label}`;
    node.title = visibility.text;
  });
}

function pulse(node, className) {
  clearTimeout(motionTimers.get(node));
  node.classList.remove(className);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  void node.offsetWidth;
  node.classList.add(className);
  motionTimers.set(node, setTimeout(() => node.classList.remove(className), 1100));
}

function renderFeedback(animate) {
  const action = room.lastAction;
  $('action-feedback').hidden = !action;
  if (!action) { feedbackKey = null; return; }
  const key = `${room.id}:${action.id}`;
  if (key === feedbackKey) return;
  feedbackKey = key;
  const headings = { raise: '加注了！', compare: '比牌结果', timeout: '超时自动弃牌', start: '新一局，好牌上桌', call: '跟注成功', fold: '有人弃牌', look: '已看牌', kick: '房间成员已调整', showdown: '本局已结算' };
  $('action-feedback').dataset.action = Object.hasOwn(headings, action.type) ? action.type : 'update';
  $('feedback-heading').textContent = headings[action.type] || '牌局有新动态';
  $('feedback-text').textContent = action.text;
  if (animate) {
    pulse($('action-feedback'), 'is-new');
    if (['raise', 'compare', 'timeout', 'fold'].includes(action.type)) notify(action.text);
  }
}

function hideShowdownReveal() {
  if ($('showdown-dialog').open) $('showdown-dialog').close();
  $('showdown-hands').replaceChildren();
  $('showdown-countdown').textContent = '';
  revealScope = null;
  revealDeadline = null;
}

function updateShowdownCountdown() {
  if (revealDeadline === null) return;
  const remaining = Math.max(0, revealDeadline - Date.now() - serverOffset);
  if (!remaining) { hideShowdownReveal(); return; }
  $('showdown-countdown').textContent = `还剩 ${Math.ceil(remaining / 1000)} 秒`;
}

function renderShowdownReveal() {
  const reveal = room.reveal;
  if (room.status !== 'showdown' || !reveal || !Array.isArray(reveal.players)
      || !Number.isFinite(reveal.endsAt) || reveal.endsAt <= Date.now() + serverOffset) {
    hideShowdownReveal();
    return;
  }
  const scope = `${room.id}:${room.handNumber}:${reveal.endsAt}`;
  if (revealScope !== scope) {
    $('showdown-hands').replaceChildren();
    for (const player of reveal.players) {
      const row = element('div', `showdown-player${room.result?.winnerIds.includes(player.id) ? ' is-winner' : ''}`);
      const info = element('div', 'showdown-player-info');
      const name = element('h3', '', `${player.name}${player.id === playerId ? '（我）' : ''}`);
      name.title = player.name;
      info.append(name, element('p', '', `${player.handLabel}${room.result?.winnerIds.includes(player.id) ? ' · 本局赢家' : ''}`));
      const cards = element('div', 'showdown-cards');
      cards.append(...player.cards.map(card => makeCard(card)));
      row.append(info, cards);
      $('showdown-hands').append(row);
    }
    revealScope = scope;
  }
  revealDeadline = reveal.endsAt;
  const me = myPlayer();
  $('showdown-ready').textContent = me?.ready ? '已准备 · 点击取消' : '准备下一局';
  $('showdown-ready').dataset.unavailable = String(!me);
  updateDisabled();
  updateShowdownCountdown();
  if (!$('showdown-dialog').open) $('showdown-dialog').showModal();
}

function renderComparisons(animate) {
  const scope = `${room.id}:${room.handNumber}`;
  if (comparisonScope !== scope) {
    comparisonNodes.clear();
    $('comparison-records').replaceChildren();
    comparisonScope = scope;
  }
  const records = (room.self?.comparisons || []).filter(record => record.players?.some(player => player.id === playerId));
  const currentIds = new Set(records.map(record => record.id));
  for (const [id, node] of comparisonNodes) {
    if (!currentIds.has(id)) { node.remove(); comparisonNodes.delete(id); }
  }
  $('private-comparisons').hidden = records.length === 0;
  let added = false;
  for (const record of records) {
    if (comparisonNodes.has(record.id)) continue;
    const node = element('details', 'comparison-record');
    node.open = true;
    const winner = record.players.find(player => player.id === record.winnerId);
    node.append(element('summary', '', `${record.winnerId === playerId ? '比牌获胜' : '比牌落败'} · ${winner?.name || '玩家'} 胜出`));
    const players = element('div', 'comparison-players');
    for (const player of record.players) {
      const playerNode = element('div', 'comparison-player');
      playerNode.dataset.winner = String(player.id === record.winnerId);
      playerNode.append(element('h3', '', `${player.name}${player.id === playerId ? '（我）' : ''}`), element('p', '', `${player.handLabel} · ${player.id === record.winnerId ? '胜出' : '出局'}`));
      const cards = element('div', 'comparison-cards');
      cards.append(...player.cards.map(card => makeCard(card)));
      playerNode.append(cards);
      players.append(playerNode);
    }
    node.append(players, element('p', 'comparison-note', `发起方：${record.players.find(player => player.id === record.initiatorId)?.name || '玩家'}。完全同大时发起方输。`));
    comparisonNodes.set(record.id, node);
    $('comparison-records').prepend(node);
    if (animate) pulse(node, 'is-new');
    added = true;
  }
  if (added && animate) notify('你获准查看本次比牌手牌，可在「我的比牌记录」再次查看。');
}

function updateChatControls() {
  const count = Array.from($('chat-input').value).length;
  $('chat-counter').textContent = `${count} / 200`;
  $('chat-counter').classList.toggle('is-invalid', count > 200);
  $('chat-send').disabled = !connected || !room || Boolean(chatPending) || Date.now() < chatCooldownUntil || !count || count > 200;
  $('chat-send').textContent = chatPending ? '发送中…' : Date.now() < chatCooldownUntil ? '稍等 1 秒' : '发送';
}

function finishChat(success, errorMessage) {
  clearTimeout(chatPendingTimer);
  if (success) {
    if ($('chat-input').value === chatPending?.draft) $('chat-input').value = '';
    $('chat-feedback').textContent = '已发送。';
  } else $('chat-feedback').textContent = errorMessage || '发送失败，草稿已保留。';
  $('chat-feedback').classList.toggle('is-error', !success);
  chatPending = null;
  updateChatControls();
}

function renderChat(live) {
  if (chatRoomId !== room.id) {
    chatRoomId = room.id;
    chatNodes.clear();
    $('chat-messages').replaceChildren();
    $('chat-input').value = '';
    unreadChats = 0;
  }
  const list = $('chat-messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 55;
  const entries = room.chat || [];
  const ids = new Set(entries.map(entry => entry.id));
  const previousHeight = list.scrollHeight;
  for (const [id, node] of chatNodes) {
    if (!ids.has(id)) { node.remove(); chatNodes.delete(id); }
  }
  list.querySelector('.chat-empty')?.remove();
  for (const entry of entries) {
    if (chatNodes.has(entry.id)) continue;
    const node = element('li', `chat-message${entry.playerId === playerId ? ' is-self' : ''}`);
    const meta = element('div', 'chat-meta');
    meta.append(element('strong', '', `${entry.name}${entry.playerId === playerId ? '（我）' : ''}`));
    const at = new Date(entry.at);
    meta.append(element('span', '', Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));
    node.append(meta, element('p', 'chat-text', entry.text));
    list.append(node);
    chatNodes.set(entry.id, node);
    if (live && entry.playerId !== playerId && ($('chat-panel').hidden || !nearBottom)) unreadChats += 1;
  }
  if (!entries.length) list.append(element('li', 'chat-empty', '还没有消息，和同桌朋友打个招呼吧。'));
  if (nearBottom && !$('chat-panel').hidden) list.scrollTop = list.scrollHeight;
  else if (previousHeight && list.scrollHeight < previousHeight) list.scrollTop = Math.max(0, list.scrollTop - previousHeight + list.scrollHeight);
  $('chat-toggle').textContent = unreadChats ? `房间聊天（${unreadChats}）` : '房间聊天';
  $('chat-toggle').classList.toggle('has-unread', unreadChats > 0);
  updateChatControls();
}

function setChatOpen(open) {
  $('chat-panel').hidden = !open;
  $('chat-toggle').setAttribute('aria-expanded', String(open));
  if (open) {
    unreadChats = 0;
    $('chat-toggle').textContent = '房间聊天';
    $('chat-toggle').classList.remove('has-unread');
    $('chat-messages').scrollTop = $('chat-messages').scrollHeight;
    $('chat-panel').scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  } else $('chat-toggle').focus({ preventScroll: true });
}

function sendChat(event) {
  event.preventDefault();
  if (chatPending || !connected || !room) return;
  const draft = $('chat-input').value;
  const text = draft.trim();
  if (!text || Array.from(draft).length > 200) {
    $('chat-feedback').textContent = '请输入 1—200 字的消息。';
    $('chat-feedback').classList.add('is-error');
    return;
  }
  if (Date.now() < chatCooldownUntil) return;
  chatPending = { id: requestId(), draft };
  chatCooldownUntil = Date.now() + 1000;
  clearTimeout(chatCooldownTimer);
  chatCooldownTimer = setTimeout(updateChatControls, 1050);
  $('chat-feedback').textContent = '正在发送…';
  $('chat-feedback').classList.remove('is-error');
  updateChatControls();
  try { socket.send(JSON.stringify({ type: 'chat', text, requestId: chatPending.id })); }
  catch { finishChat(false, '连接中断，草稿已保留。'); return; }
  chatPendingTimer = setTimeout(() => finishChat(false, '暂未收到发送确认，请查看聊天记录后再决定是否重发。'), 10000);
}

function clearSeatBubbles() {
  for (const bubble of seatBubbles.values()) clearTimeout(bubble.timer);
  seatBubbles.clear();
  bubbleRoomId = null;
  document.querySelectorAll('.seat-chat-bubble').forEach(node => node.remove());
}

function addSeatBubble(seat, bubble) {
  seat.querySelector('.seat-chat-bubble')?.remove();
  const node = element('div', 'seat-chat-bubble', bubble.text);
  node.title = bubble.text;
  node.setAttribute('role', 'status');
  seat.append(node);
}

function showSeatBubble(entry) {
  if (!room || !room.players.some(player => player.id === entry.playerId)) return;
  if (bubbleRoomId !== room.id) { clearSeatBubbles(); bubbleRoomId = room.id; }
  const prior = seatBubbles.get(entry.playerId);
  if (prior) clearTimeout(prior.timer);
  const bubble = { text: entry.text, expiresAt: Date.now() + 6000, timer: null };
  const expectedRoom = room.id;
  bubble.timer = setTimeout(() => {
    if (seatBubbles.get(entry.playerId) !== bubble) return;
    seatBubbles.delete(entry.playerId);
    if (room?.id === expectedRoom) {
      [...$('seats').children].find(seat => seat.dataset.playerId === entry.playerId)?.querySelector('.seat-chat-bubble')?.remove();
    }
  }, 6000);
  seatBubbles.set(entry.playerId, bubble);
  const seat = [...$('seats').children].find(node => node.dataset.playerId === entry.playerId);
  if (seat) addSeatBubble(seat, bubble);
}

function renderSeats() {
  if (bubbleRoomId && bubbleRoomId !== room.id) clearSeatBubbles();
  for (const [id, bubble] of seatBubbles) {
    if (!room.players.some(player => player.id === id) || bubble.expiresAt <= Date.now()) {
      clearTimeout(bubble.timer);
      seatBubbles.delete(id);
    }
  }
  $('seats').replaceChildren();
  for (let index = 0; index < 6; index += 1) {
    const player = room.players[index];
    const seat = element('div', 'seat');
    if (!player) {
      seat.classList.add('empty-seat');
      seat.append(element('div', 'seat-avatar', '＋'), element('div', 'seat-name', '等朋友入座'));
    } else {
      seat.dataset.playerId = player.id;
      const eliminated = player.inHand && player.folded;
      seat.classList.toggle('current', room.status === 'betting' && room.turnId === player.id);
      seat.classList.toggle('folded', eliminated);
      seat.classList.toggle('eliminated', eliminated);
      seat.classList.toggle('spectating', room.status === 'betting' && !player.inHand);
      seat.classList.toggle('offline', !player.connected);
      const avatar = element('div', `seat-avatar tone-${index}`, Array.from(player.name)[0] || '友');
      avatar.setAttribute('aria-hidden', 'true');
      const name = element('div', 'seat-name', player.name);
      name.title = player.name;
      if (player.id === playerId) name.append(element('span', 'me-tag', '我'));
      let status = player.id === room.hostId ? '房主' : '等待准备';
      if (eliminated) status = player.ready ? '已准备下一局' : !player.connected ? '已淘汰 · 暂时离线' : '本局已淘汰';
      else if (!player.connected) status = '暂时离线';
      else if (room.status === 'betting') status = !player.inHand ? '本局旁观' : `${player.looked ? '已看牌' : '未看牌'} · 已投 ${number(player.bet)}`;
      else if (player.ready) status = '已准备';
      else if (room.result?.winnerIds.includes(player.id)) status = '本局赢家';
      const score = element('div', 'seat-money', points(player.chips));
      score.dataset.negative = String(player.chips < 0);
      score.setAttribute('aria-label', `当前积分${player.chips < 0 ? '负' : ''}${number(Math.abs(player.chips))}`);
      seat.append(avatar, name, score, element('div', 'seat-state', status));
      if (eliminated) seat.append(element('span', 'elimination-badge', '已淘汰'));
      const bubble = seatBubbles.get(player.id);
      if (bubble) addSeatBubble(seat, bubble);
      seat.setAttribute('aria-label', `${player.name}，${player.chips < 0 ? '负' : ''}${number(Math.abs(player.chips))} 积分，${status}`);
    }
    $('seats').append(seat);
  }
}

function renderResult() {
  const node = $('result-banner');
  node.replaceChildren();
  node.hidden = !room.result || room.status !== 'showdown';
  if (node.hidden) return;
  const winnerNames = room.result.winnerIds.map(playerName).join('、');
  const isWinner = room.result.winnerIds.includes(playerId);
  node.append(element('strong', '', `${isWinner ? '好牌！' : '本局结束 · '}${winnerNames}${room.result.winnerIds.length > 1 ? ' 平分底池' : ' 赢得底池'}`));
  const payout = room.result.payouts?.[playerId];
  node.append(element('p', '', `${payout ? `你收获 ${number(payout)} 积分（含本局投入）。` : '好戏不止一局，下一手继续。'}准备好即可开始下一局。`));
}

function button(text, type, data = {}, disabled = false, style = 'button-outline', subtext) {
  const node = element('button', `button ${style}`, text);
  node.type = 'button';
  node.dataset.command = '';
  node.dataset.unavailable = String(disabled);
  const action = typeof type === 'string' ? type : { showRaise: 'raise', showCompare: 'compare', showFold: 'fold' }[type.name];
  if (action) node.dataset.action = action;
  if (subtext) node.append(element('span', '', subtext));
  node.addEventListener('click', () => {
    if (action) document.body.dataset.selectedAction = action;
    node.classList.add('is-selected');
    return typeof type === 'function' ? type() : command(type, data);
  });
  return node;
}

function renderActions() {
  const actions = $('actions');
  actions.replaceChildren();
  const me = myPlayer();
  if (!me) return;
  const playing = room.status === 'betting';
  const myTurn = playing && room.turnId === playerId;
  const eliminated = Boolean(me.inHand && me.folded);
  document.querySelector('.action-panel').classList.toggle('is-eliminated', eliminated);
  $('personal-status').dataset.status = eliminated ? 'eliminated' : playing ? me.inHand ? 'active' : 'spectating' : 'waiting';
  $('personal-status').hidden = !eliminated;
  $('personal-status').textContent = eliminated ? playing ? '本局已淘汰 · 正在观战，下一局可继续' : '本局已淘汰 · 可以准备下一局' : '';
  if (!playing) {
    const online = room.players.filter((p) => p.connected);
    const readyCount = online.filter((p) => p.ready).length;
    const canStart = online.length >= 2 && online.every((p) => p.ready) && !room.revealEndsAt;
    $('action-description').textContent = room.revealEndsAt ? '本局公开亮牌中，可以准备，亮牌结束后再开局。' : online.length < 2 ? '一桌好时光，从邀请一位朋友开始。' : `${readyCount} / ${online.length} 人已准备${canStart ? '，等待房主开局。' : '，准备好后由房主开始。'}`;
    actions.append(button(me.ready ? '取消准备' : room.status === 'showdown' ? '准备下一局' : '我准备好了', 'ready', { ready: !me.ready }, false, me.ready ? 'button-outline' : 'button-gold'));
    if (room.hostId === playerId) actions.append(button('开始牌局', 'start', {}, !canStart, me.ready && canStart ? 'button-gold' : 'button-outline'));
    $('action-help').textContent = `初始 0 积分 · 积分可以为负，无需补充 · 开局每人投入底注 ${number(room.ante)}`;
  } else {
    $('action-description').textContent = myTurn ? '轮到你了，从容出手。' : me.folded ? '可以继续观看和聊天，结算后准备下一局。' : !me.inHand ? '本局正在进行，下一局一起加入。' : `等待 ${playerName(room.turnId)} 出手，你可以先看牌。`;
    const canAct = myTurn && me.inHand && !me.folded;
    actions.append(button(me.looked ? '已看牌' : '看牌', 'look', {}, !me.inHand || me.folded || me.looked));
    actions.append(button('跟注', 'call', {}, !canAct || room.costs.canCall === false, 'button-gold', `${number(room.costs.call)} 积分`));
    const canRaise = room.costs.maxRaise >= room.costs.minRaise;
    actions.append(button('加注', showRaise, {}, !canAct || !canRaise));
    actions.append(button('比牌', showCompare, {}, !canAct || room.costs.canCompare === false, 'button-outline', `${number(room.costs.compare)} 积分`));
    actions.append(button('弃牌', showFold, {}, !canAct, 'button-danger'));
    $('action-help').textContent = `当前单注 ${number(room.baseBet)} · ${me.looked ? '你已看牌，跟注为双倍单注' : '未看牌按单注跟注'} · 超时自动弃牌`;
  }
  updateDisabled();
  updateDockHeight();
}

function render(animate = false, previousRoom = null) {
  $('lobby').hidden = Boolean(room);
  $('room-view').hidden = !room;
  document.body.classList.toggle('in-room', Boolean(room));
  if (!room) {
    document.title = '炸金花 666 · 好友牌局';
    lastRenderPhase = null;
    feedbackKey = null;
    comparisonScope = null;
    comparisonNodes.clear();
    chatNodes.clear();
    chatRoomId = null;
    unreadChats = 0;
    clearSeatBubbles();
    clearTimeout(chatPendingTimer);
    chatPending = null;
    ['my-cards', 'seats', 'activity-log', 'comparison-records', 'chat-messages'].forEach(id => $(id).replaceChildren());
    $('chat-input').value = '';
    $('chat-panel').hidden = true;
    $('chat-toggle').setAttribute('aria-expanded', 'false');
    $('private-comparisons').hidden = true;
    $('action-feedback').hidden = true;
    hideShowdownReveal();
    if ($('action-dialog').open) $('action-dialog').close();
    document.body.dataset.phase = 'lobby';
    updateDisabled();
    return;
  }
  document.title = `${room.id} · 炸金花 666`;
  document.body.dataset.phase = room.status;
  $('host-manage-button').hidden = room.hostId !== playerId;
  $('host-manage-button').dataset.unavailable = String(room.players.length < 2);
  $('room-id').textContent = room.id;
  $('table-ante').textContent = `${number(room.ante)} 积分`;
  $('phase-label').textContent = { waiting: '等待开局', betting: '牌局进行中', showdown: '本局已结算' }[room.status] || '好友房';
  $('round-label').textContent = room.status === 'betting' ? `第 ${room.handNumber} 局 · ${room.round} / ${room.maxRounds} 轮` : room.handNumber ? `已完成 ${room.handNumber} 局` : `${room.players.length} / 6 人入座`;
  $('pot').textContent = number(room.pot);
  $('turn-indicator').textContent = room.status === 'betting' ? `${room.turnId === playerId ? '轮到你' : `等待 ${playerName(room.turnId)}`}出手` : room.status === 'showdown' ? '一局尽兴，再来一局' : '等朋友入座，一起准备';
  $('turn-clock').hidden = room.status !== 'betting';
  renderSeats();
  renderResult();
  renderFeedback(animate);
  renderComparisons(animate);
  renderChat(false);
  const me = myPlayer();
  $('hand-label').textContent = room.self?.handLabel || '';
  $('hand-hint').textContent = room.self?.cards?.length ? room.self?.comparisons?.length ? '比牌记录仅向获准看牌的人展示。' : '只有你能看到这三张牌。' : room.status === 'betting' ? me?.folded ? '你已弃牌，手牌继续保密。' : !me?.inHand ? '本局旁观，下一局见。' : '保持神秘，或点击「看牌」。' : '准备好，等待这一局的好牌。';
  $('my-cards').replaceChildren(...Array.from({ length: 3 }, (_, index) => makeCard(room.self?.cards?.[index], !me?.inHand && !room.self?.cards)));
  const logs = [...(room.logs || [])].reverse().slice(0, 18);
  $('activity-log').replaceChildren(...(logs.length ? logs.map((log) => element('li', '', log.text)) : [element('li', '', '新牌桌已就绪，邀请朋友加入吧。')]));
  refreshCompareChoices();
  renderActions();
  updateCountdown();
  const compareTarget = dialogContext?.targetId ? room.players.find(player => player.id === dialogContext.targetId && player.inHand && !player.folded) : null;
  const comparisonChanged = dialogContext?.targetId && (!compareTarget || comparisonVisibility(compareTarget).key !== dialogContext.visibilityKey);
  if ($('action-dialog').open && dialogContext && (dialogContext.roomId !== room.id || dialogContext.handNumber !== room.handNumber || dialogContext.turnId !== room.turnId || room.status !== 'betting' || comparisonChanged)) {
    $('action-dialog').close();
    dialogContext = null;
  } else if (lastRenderPhase !== room.status && $('action-dialog').open) $('action-dialog').close();
  if (animate && previousRoom?.id === room.id) {
    if (previousRoom.handNumber !== room.handNumber) pulse(document.querySelector('.game-table'), 'is-new-hand');
    if (!previousRoom.self?.cards?.length && room.self?.cards?.length) pulse(document.querySelector('.hand-panel'), 'is-revealed');
  }
  lastRenderPhase = room.status;
  renderShowdownReveal();
}

function updateCountdown() {
  if (!room || room.status !== 'betting' || !room.turnDeadline) return;
  const remaining = Math.max(0, room.turnDeadline - Date.now() - serverOffset);
  $('countdown').textContent = `${Math.ceil(remaining / 1000)} 秒`;
  $('timer-progress').style.transform = `scaleX(${Math.min(1, remaining / turnDuration)})`;
  $('turn-clock').classList.toggle('urgent', remaining <= 10000);
}

function openDialog(title, text, choices = []) {
  dialogContext = null;
  $('action-dialog-title').textContent = title;
  $('action-dialog-body').replaceChildren(element('p', '', text));
  $('dialog-buttons').replaceChildren();
  for (const choice of choices) {
    const node = element('button', `button ${choice.danger ? 'button-danger' : choice.primary ? 'button-gold' : 'button-outline'}`, choice.text);
    node.addEventListener('click', () => {
      $('action-dialog').close();
      choice.run?.();
    });
    $('dialog-buttons').append(node);
  }
  if (!$('action-dialog').open) $('action-dialog').showModal();
}

function confirmAction(title, text, type, data = {}) {
  openDialog(title, text, [
    { text: '再想想' },
    { text: type === 'kick' ? '确认移出' : '确认', primary: true, danger: type === 'kick', run: () => command(type, data) },
  ]);
  if (['compare', 'fold', 'raise'].includes(type)) dialogContext = { roomId: room.id, handNumber: room.handNumber, turnId: room.turnId };
}

function showFold() {
  confirmAction('确定弃掉这手牌？', '弃牌后退出本局，已投入的积分留在底池。下一局还可以继续。', 'fold');
}

function showRaise() {
  if (!room) return;
  const me = myPlayer();
  const min = room.costs.minRaise;
  const max = room.costs.maxRaise;
  openDialog('自定义加注', `输入大于当前单注 ${number(room.baseBet)} 的整数。积分可以为负，无需补充。${me.looked ? '你已看牌，本次实际投入为新单注的两倍。' : '本次实际投入等于新单注。'}`);
  dialogContext = { roomId: room.id, handNumber: room.handNumber, turnId: room.turnId };
  const form = element('form', 'custom-raise-form');
  const label = element('label', 'field-label', '新的单注（整数）');
  label.htmlFor = 'custom-raise';
  const input = element('input', 'custom-raise-input');
  input.id = 'custom-raise';
  input.type = 'number';
  input.inputMode = 'numeric';
  input.min = String(min);
  input.max = String(max);
  input.step = '1';
  input.required = true;
  input.value = String(min);
  input.setAttribute('aria-describedby', 'raise-summary');
  const summary = element('p', 'raise-summary');
  summary.id = 'raise-summary';
  summary.setAttribute('role', 'status');
  const submit = element('button', 'button button-gold button-wide', '确认加注');
  submit.type = 'submit';
  submit.dataset.command = '';
  const preview = () => {
    const amount = Number(input.value);
    const valid = /^\d+$/.test(input.value) && Number.isSafeInteger(amount) && amount >= min && amount <= max;
    submit.dataset.unavailable = String(!valid);
    summary.textContent = valid ? `新的单注 ${number(amount)} · 实际投入 ${number(amount * (me.looked ? 2 : 1))} 积分${me.looked ? '（已看牌 ×2）' : ''}` : !Number.isFinite(amount) || amount > max ? '加注数字过大，请调低金额。' : `请输入不小于 ${number(min)} 的整数。`;
    summary.classList.toggle('is-invalid', !valid);
    updateDisabled();
  };
  input.addEventListener('input', preview);
  const quick = element('div', 'raise-quick-options');
  [...new Set([min, room.baseBet * 2, room.baseBet + 100])].filter(value => Number.isSafeInteger(value) && value >= min && value <= max).forEach(value => {
    const option = element('button', 'button button-outline', number(value));
    option.type = 'button';
    option.addEventListener('click', () => { input.value = String(value); preview(); });
    quick.append(option);
  });
  form.append(label, input, quick, summary, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    preview();
    if (submit.disabled || !input.reportValidity()) return;
    if (command('raise', { amount: Number(input.value) })) $('action-dialog').close();
  });
  $('action-dialog-body').append(form);
  preview();
  input.focus();
  input.select();
}

function showCompare() {
  if (!room) return;
  openDialog('选择一位朋友比牌', `本次花费 ${number(room.costs.compare)} 积分。相同大小时，发起方判负。每位朋友下方会说明谁能看到手牌，选择后再次确认。`);
  dialogContext = { roomId: room.id, handNumber: room.handNumber, turnId: room.turnId };
  const list = element('div', 'choice-list');
  room.players.filter((player) => player.id !== playerId && player.inHand && !player.folded).forEach((player) => {
    const visibility = comparisonVisibility(player);
    const node = button(player.name, () => {
      const target = room.players.find(candidate => candidate.id === player.id && candidate.inHand && !candidate.folded);
      if (!target) { $('action-dialog').close(); notify('对方已退出本局，请重新选择。'); return; }
      const currentVisibility = comparisonVisibility(target);
      confirmAction(`和 ${target.name} 比牌？`, `投入 ${number(room.costs.compare)} 积分，败方退出本局；牌型完全相同时你判负。${currentVisibility.text}`, 'compare', { targetId: target.id });
      dialogContext.targetId = target.id;
      dialogContext.visibilityKey = currentVisibility.key;
    }, {}, false, 'button-outline', `${player.looked ? '对方已看' : '对方未看'} · ${visibility.label}`);
    node.title = visibility.text;
    node.dataset.compareTarget = player.id;
    list.append(node);
  });
  $('action-dialog-body').append(list);
  updateDisabled();
}

function showHostManagement() {
  if (!room || room.hostId !== playerId) return;
  openDialog('房主管理 · 移出成员', '选择要移出的成员。进行中的成员会被视为弃牌；该会话之后无法再次加入这个房间。');
  const list = element('div', 'choice-list host-player-list');
  room.players.filter(player => player.id !== playerId).forEach(player => {
    list.append(button(player.name, () => confirmAction(`将 ${player.name} 移出房间？`, '本次操作会将对方送回大厅。如果正在参与牌局，将自动弃牌并保留底池中的投入。该会话无法再次加入当前房间。', 'kick', { targetId: player.id }), {}, false, 'button-danger', player.connected ? '在线 · 可移出' : '离线 · 可移出'));
  });
  $('action-dialog-body').append(list);
  updateDisabled();
}

function nickname() {
  const value = $('nickname').value.trim();
  if (!value) {
    $('nickname').setCustomValidity('先取一个昵称吧。');
    $('nickname').reportValidity();
    $('nickname').focus();
    return null;
  }
  storage.set('zjh-name', value);
  return value;
}

$('nickname').value = storage.get('zjh-name') || '';
$('nickname').addEventListener('input', () => $('nickname').setCustomValidity(''));
const invitedRoom = new URL(location.href).searchParams.get('room');
if (invitedRoom && /^\d{6}$/.test(invitedRoom)) {
  $('room-code').value = invitedRoom;
  $('invite-hint').hidden = false;
}
$('room-code').addEventListener('input', () => { $('room-code').value = $('room-code').value.replace(/\D/g, '').slice(0, 6); });
$('create-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = nickname();
  if (name) command('create', { name });
});
$('join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = nickname();
  if (name && $('room-code').reportValidity()) command('join', { name, roomId: $('room-code').value });
});
$('rules-button').addEventListener('click', () => $('rules-dialog').showModal());
$('host-manage-button').addEventListener('click', showHostManagement);
$('chat-toggle').addEventListener('click', () => setChatOpen($('chat-panel').hidden));
$('chat-close').addEventListener('click', () => setChatOpen(false));
$('chat-input').addEventListener('input', updateChatControls);
$('chat-form').addEventListener('submit', sendChat);
$('chat-input').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) sendChat(event);
});
$('chat-messages').addEventListener('scroll', () => {
  const list = $('chat-messages');
  if (list.scrollHeight - list.scrollTop - list.clientHeight < 55) {
    unreadChats = 0;
    $('chat-toggle').textContent = '房间聊天';
    $('chat-toggle').classList.remove('has-unread');
  }
});
document.querySelectorAll('[data-close]').forEach((node) => node.addEventListener('click', () => node.closest('dialog').close()));
document.querySelectorAll('dialog').forEach((dialog) => dialog.addEventListener('click', (event) => {
  if (dialog.id === 'showdown-dialog') return;
  const rect = dialog.getBoundingClientRect();
  if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) dialog.close();
}));
$('showdown-dialog').addEventListener('cancel', event => event.preventDefault());
$('showdown-ready').addEventListener('click', () => {
  const me = myPlayer();
  if (me) command('ready', { ready: !me.ready });
});
$('leave-button').addEventListener('click', () => {
  confirmAction('暂时离开这一桌？', room.status === 'betting' ? '离开会退出本局，已投入的积分留在底池。进行中的房间不能重新加入。' : '离开会清除你在本房间的积分。可以用房间号再次加入。', 'leave');
});
$('invite-button').addEventListener('click', async () => {
  if (!room) return;
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', room.id);
  try {
    await navigator.clipboard.writeText(url.href);
    notify(`邀请链接已复制 · 房间 ${room.id}`);
  } catch {
    openDialog('邀请朋友入座', `房间号：${room.id}。复制下面的链接发给朋友。`, [{ text: '知道了', primary: true }]);
    const input = element('input', 'invite-url');
    input.readOnly = true;
    input.value = url.href;
    input.setAttribute('aria-label', '好友邀请链接');
    input.addEventListener('focus', () => input.select());
    $('action-dialog-body').append(input);
    input.focus();
    input.select();
  }
});
window.addEventListener('online', () => { if (!connected && !replaced && socket?.readyState === WebSocket.CLOSED) connect(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    updateCountdown();
    if (!connected && !replaced && socket?.readyState === WebSocket.CLOSED) connect();
  }
});
setInterval(() => { updateCountdown(); updateShowdownCountdown(); }, 250);
if ('ResizeObserver' in window) {
  new ResizeObserver(updateDockHeight).observe(document.querySelector('.action-panel'));
}
window.addEventListener('resize', updateDockHeight);
updateDisabled();
connect();
