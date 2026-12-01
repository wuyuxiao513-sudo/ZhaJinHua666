const $ = (id) => document.getElementById(id);
const storage = {
  get(key, session = false) { try { return (session ? sessionStorage : localStorage).getItem(key); } catch { return null; } },
  set(key, value, session = false) { try { (session ? sessionStorage : localStorage).setItem(key, value); } catch { /* Play still works without browser storage. */ } },
};
const suits = { S: '♠', H: '♥', D: '♦', C: '♣' };
const ranks = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const number = (value) => Number(value || 0).toLocaleString('zh-CN');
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
  const requestId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  pending = requestId;
  updateDisabled();
  try {
    socket.send(JSON.stringify({ ...data, type, requestId }));
  } catch {
    clearPending();
    notify('连接已中断，正在重新连接。', true);
    socket.close();
    return false;
  }
  pendingTimer = setTimeout(() => {
    // An action may already have reached the server. Reconnect for authoritative state,
    // rather than replaying a bet whose acknowledgement was lost.
    if (pending === requestId) {
      notify('响应较慢，正在重新同步牌局。');
      socket.close();
    }
  }, 10000);
  return true;
}

function revealMobileOutcome(previousRoom) {
  if (!matchMedia('(max-width: 520px)').matches || !previousRoom
      || previousRoom.id !== room.id || previousRoom.handNumber !== room.handNumber) return;
  const settled = previousRoom.status === 'betting' && room.status === 'showdown' && room.result;
  const revealed = room.status === 'betting' && !previousRoom.self?.cards?.length && room.self?.cards?.length;
  if (!settled && !revealed) return;
  const expectedRoom = room.id;
  const expectedHand = room.handNumber;
  requestAnimationFrame(() => {
    if (!room || room.id !== expectedRoom || room.handNumber !== expectedHand) return;
    const target = settled ? $('result-banner') : document.querySelector('.hand-panel');
    const rect = target.getBoundingClientRect();
    const dockTop = document.querySelector('.action-panel').getBoundingClientRect().top;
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
      render();
      // Initial/reconnect snapshots restore state without moving the reader's viewport.
      if (!firstSnapshot) revealMobileOutcome(previousRoom);
      firstSnapshot = false;
    } else if (message.type === 'ack') {
      if (message.requestId === pending) clearPending();
    } else if (message.type === 'error') {
      if (!message.requestId || message.requestId === pending) clearPending();
      notify(message.message || '这次操作未完成，请重试。', true);
    } else if (message.type === 'left') {
      room = null;
      clearPending();
      history.replaceState(null, '', location.pathname);
      render();
      notify('已离开房间。');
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

function renderSeats() {
  $('seats').replaceChildren();
  for (let index = 0; index < 6; index += 1) {
    const player = room.players[index];
    const seat = element('div', 'seat');
    if (!player) {
      seat.classList.add('empty-seat');
      seat.append(element('div', 'seat-avatar', '＋'), element('div', 'seat-name', '等朋友入座'));
    } else {
      seat.classList.toggle('current', room.status === 'betting' && room.turnId === player.id);
      seat.classList.toggle('folded', room.status === 'betting' && (player.folded || !player.inHand));
      seat.classList.toggle('offline', !player.connected);
      const avatar = element('div', `seat-avatar tone-${index}`, Array.from(player.name)[0] || '友');
      avatar.setAttribute('aria-hidden', 'true');
      const name = element('div', 'seat-name', player.name);
      name.title = player.name;
      if (player.id === playerId) name.append(element('span', 'me-tag', '我'));
      let status = player.id === room.hostId ? '房主' : '等待准备';
      if (!player.connected) status = '暂时离线';
      else if (room.status === 'betting') status = !player.inHand ? '本局旁观' : player.folded ? '已出局' : `${player.looked ? '已看牌' : '未看牌'} · 已投 ${number(player.bet)}`;
      else if (player.ready) status = '已准备';
      else if (room.result?.winnerIds.includes(player.id)) status = '本局赢家';
      seat.append(avatar, name, element('div', 'seat-money', number(player.chips)), element('div', 'seat-state', status));
      seat.setAttribute('aria-label', `${player.name}，${number(player.chips)} 积分，${status}`);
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
  if (subtext) node.append(element('span', '', subtext));
  node.addEventListener('click', () => typeof type === 'function' ? type() : command(type, data));
  return node;
}

function renderActions() {
  const actions = $('actions');
  actions.replaceChildren();
  const me = myPlayer();
  if (!me) return;
  const playing = room.status === 'betting';
  const myTurn = playing && room.turnId === playerId;
  if (!playing) {
    const online = room.players.filter((p) => p.connected);
    const readyCount = online.filter((p) => p.ready).length;
    const canStart = online.length >= 2 && online.every((p) => p.ready);
    $('action-description').textContent = online.length < 2 ? '一桌好时光，从邀请一位朋友开始。' : `${readyCount} / ${online.length} 人已准备${canStart ? '，等待房主开局。' : '，准备好后由房主开始。'}`;
    actions.append(button(me.ready ? '取消准备' : room.status === 'showdown' ? '准备下一局' : '我准备好了', 'ready', { ready: !me.ready }, !me.ready && me.chips < room.ante, me.ready ? 'button-outline' : 'button-gold'));
    if (room.hostId === playerId) actions.append(button('开始牌局', 'start', {}, !canStart, me.ready && canStart ? 'button-gold' : 'button-outline'));
    if (me.chips < 1000) actions.append(button('补充积分', 'refill'));
    $('action-help').textContent = '全员准备后由房主开局 · 开局每人投入底注 10 · 局间积分不足可补充';
  } else {
    $('action-description').textContent = myTurn ? '轮到你了，从容出手。' : me.folded ? '你已退出本局，稍等朋友们完成牌局。' : !me.inHand ? '本局正在进行，下一局一起加入。' : `等待 ${playerName(room.turnId)} 出手，你可以先看牌。`;
    const canAct = myTurn && me.inHand && !me.folded;
    actions.append(button(me.looked ? '已看牌' : '看牌', 'look', {}, !me.inHand || me.folded || me.looked));
    actions.append(button('跟注', 'call', {}, !canAct || me.chips < room.costs.call, 'button-gold', `${number(room.costs.call)} 积分`));
    const affordableRaises = room.costs.raises.filter((raise) => raise.cost <= me.chips);
    actions.append(button('加注', showRaise, {}, !canAct || !affordableRaises.length));
    actions.append(button('比牌', showCompare, {}, !canAct || me.chips < room.costs.compare, 'button-outline', `${number(room.costs.compare)} 积分`));
    actions.append(button('弃牌', showFold, {}, !canAct, 'button-danger'));
    $('action-help').textContent = `当前单注 ${number(room.baseBet)} · ${me.looked ? '你已看牌，跟注为双倍单注' : '未看牌按单注跟注'} · 超时自动弃牌`;
  }
  updateDisabled();
}

function render() {
  $('lobby').hidden = Boolean(room);
  $('room-view').hidden = !room;
  document.body.classList.toggle('in-room', Boolean(room));
  if (!room) {
    document.title = '炸金花 666 · 好友牌局';
    lastRenderPhase = null;
    updateDisabled();
    return;
  }
  document.title = `${room.id} · 炸金花 666`;
  $('room-id').textContent = room.id;
  $('phase-label').textContent = { waiting: '等待开局', betting: '牌局进行中', showdown: '本局已结算' }[room.status] || '好友房';
  $('round-label').textContent = room.status === 'betting' ? `第 ${room.handNumber} 局 · ${room.round} / ${room.maxRounds} 轮` : room.handNumber ? `已完成 ${room.handNumber} 局` : `${room.players.length} / 6 人入座`;
  $('pot').textContent = number(room.pot);
  $('turn-indicator').textContent = room.status === 'betting' ? `${room.turnId === playerId ? '轮到你' : `等待 ${playerName(room.turnId)}`}出手` : room.status === 'showdown' ? '一局尽兴，再来一局' : '等朋友入座，一起准备';
  $('turn-clock').hidden = room.status !== 'betting';
  renderSeats();
  renderResult();
  const me = myPlayer();
  $('hand-label').textContent = room.self?.handLabel || '';
  $('hand-hint').textContent = room.self?.cards?.length ? '只有你能看到这三张牌。' : room.status === 'betting' ? me?.folded ? '你已弃牌，手牌继续保密。' : !me?.inHand ? '本局旁观，下一局见。' : '保持神秘，或点击「看牌」。' : '准备好，等待这一局的好牌。';
  $('my-cards').replaceChildren(...Array.from({ length: 3 }, (_, index) => makeCard(room.self?.cards?.[index], !me?.inHand && !room.self?.cards)));
  const logs = [...(room.logs || [])].reverse().slice(0, 18);
  $('activity-log').replaceChildren(...(logs.length ? logs.map((log) => element('li', '', log.text)) : [element('li', '', '新牌桌已就绪，邀请朋友加入吧。')]));
  renderActions();
  updateCountdown();
  if (lastRenderPhase !== room.status && $('action-dialog').open) $('action-dialog').close();
  lastRenderPhase = room.status;
}

function updateCountdown() {
  if (!room || room.status !== 'betting' || !room.turnDeadline) return;
  const remaining = Math.max(0, room.turnDeadline - Date.now() - serverOffset);
  $('countdown').textContent = `${Math.ceil(remaining / 1000)} 秒`;
  $('timer-progress').style.transform = `scaleX(${Math.min(1, remaining / turnDuration)})`;
  $('turn-clock').classList.toggle('urgent', remaining <= 10000);
}

function openDialog(title, text, choices = []) {
  $('action-dialog-title').textContent = title;
  $('action-dialog-body').replaceChildren(element('p', '', text));
  $('dialog-buttons').replaceChildren();
  for (const choice of choices) {
    const node = element('button', `button ${choice.primary ? 'button-gold' : 'button-outline'}`, choice.text);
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
    { text: '确认', primary: true, run: () => command(type, data) },
  ]);
}

function showFold() {
  confirmAction('确定弃掉这手牌？', '弃牌后退出本局，已投入的积分留在底池。下一局还可以继续。', 'fold');
}

function showRaise() {
  if (!room) return;
  const me = myPlayer();
  openDialog('加注，让牌局更精彩', `选择新的单注。${me.looked ? '你已看牌，本次投入为新单注的两倍。' : '本次按新的单注投入积分。'}`);
  const list = element('div', 'choice-list');
  room.costs.raises.forEach((raise) => {
    const node = button(`单注 ${number(raise.amount)}`, () => {
      $('action-dialog').close();
      command('raise', { amount: raise.amount });
    }, {}, raise.cost > me.chips, 'button-outline', `本次投入 ${number(raise.cost)}`);
    list.append(node);
  });
  $('action-dialog-body').append(list);
  updateDisabled();
}

function showCompare() {
  if (!room) return;
  openDialog('选择一位朋友比牌', `本次花费 ${number(room.costs.compare)} 积分。相同大小时，你作为发起方判负。对手手牌不会公开。`);
  const list = element('div', 'choice-list');
  room.players.filter((player) => player.id !== playerId && player.inHand && !player.folded).forEach((player) => {
    const node = button(player.name, () => {
      confirmAction(`和 ${player.name} 比牌？`, `投入 ${number(room.costs.compare)} 积分，败方退出本局；牌型完全相同时你判负。`, 'compare', { targetId: player.id });
    }, {}, false, 'button-outline', player.looked ? '已看牌' : '未看牌');
    list.append(node);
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
document.querySelectorAll('[data-close]').forEach((node) => node.addEventListener('click', () => node.closest('dialog').close()));
document.querySelectorAll('dialog').forEach((dialog) => dialog.addEventListener('click', (event) => {
  const rect = dialog.getBoundingClientRect();
  if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) dialog.close();
}));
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
setInterval(updateCountdown, 250);
updateDisabled();
connect();
