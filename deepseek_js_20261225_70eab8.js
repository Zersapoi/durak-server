const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;

const SUITS = ['spades', 'clubs', 'hearts', 'diamonds'];
const RANKS = [
  { label: '6', value: 6 }, { label: '7', value: 7 }, { label: '8', value: 8 },
  { label: '9', value: 9 }, { label: '10', value: 10 }, { label: 'В', value: 11 },
  { label: 'Д', value: 12 }, { label: 'К', value: 13 }, { label: 'Т', value: 14 }
];

const rooms = new Map();
const queue = [];

const server = http.createServer((req, res) => {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(__dirname, urlPath);
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath);
    const ct = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json'
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': ct });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server, path: '/ws' });

function createDeck() {
  const d = [];
  let id = 0;
  for (const suit of SUITS) {
    for (const rank of RANKS) d.push({ id: id++, suit, label: rank.label, value: rank.value });
  }
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function canBeat(trumpSuit, attack, defend) {
  if (defend.suit === attack.suit) return defend.value > attack.value;
  if (defend.suit === trumpSuit && attack.suit !== trumpSuit) return true;
  return false;
}

function tableRanks(game) {
  const set = new Set();
  game.table.forEach(p => {
    if (p.attack) set.add(p.attack.value);
    if (p.defense) set.add(p.defense.value);
  });
  return set;
}

function canThrowIn(game, card) {
  if (game.table.length >= 6) return false;
  const unbeaten = game.table.filter(p => !p.defense).length;
  if (unbeaten >= game.hands[game.defender].length) return false;
  if (game.table.length === 0) return true;
  return tableRanks(game).has(card.value);
}

function allBeaten(game) {
  return game.table.length > 0 && game.table.every(p => p.defense !== null);
}

function startGame(room) {
  const game = {
    deck: createDeck(),
    discard: [],
    trumpCard: null,
    trumpSuit: 'hearts',
    hands: [[], []],
    out: [false, false],
    attacker: 0,
    defender: 1,
    turn: 0,
    table: [],
    defenderTaking: false,
    passedThrowers: new Set(),
    gameOver: false,
    winner: null,
    loser: null
  };

  game.trumpCard = game.deck[0];
  game.trumpSuit = game.trumpCard.suit;

  for (let r = 0; r < 6; r++) {
    game.hands[0].push(game.deck.pop());
    game.hands[1].push(game.deck.pop());
  }

  let first = 0, lowest = Infinity;
  for (let p = 0; p < 2; p++) {
    for (const c of game.hands[p]) {
      if (c.suit === game.trumpSuit && c.value < lowest) {
        lowest = c.value;
        first = p;
      }
    }
  }
  game.attacker = first;
  game.defender = 1 - first;
  game.turn = first;
  room.game = game;
}

function refillHands(game) {
  for (const p of [game.attacker, game.defender]) {
    while (game.hands[p].length < 6 && game.deck.length > 0) {
      game.hands[p].push(game.deck.pop());
    }
  }
  if (game.deck.length === 0) {
    for (let p = 0; p < 2; p++) {
      if (game.hands[p].length === 0) game.out[p] = true;
    }
  }
}

function checkGameOver(game) {
  if (game.deck.length > 0) return false;
  if (game.out[0] || game.out[1]) {
    game.gameOver = true;
    if (game.out[0] && !game.out[1]) { game.winner = 1; game.loser = 0; }
    else if (game.out[1] && !game.out[0]) { game.winner = 0; game.loser = 1; }
    else { game.winner = null; game.loser = null; }
    return true;
  }
  return false;
}

function finishTake(game) {
  game.table.forEach(p => {
    game.hands[game.defender].push(p.attack);
    if (p.defense) game.hands[game.defender].push(p.defense);
  });
  game.table = [];
  game.defenderTaking = false;
  game.passedThrowers.clear();
  refillHands(game);
  if (checkGameOver(game)) return;
  game.attacker = game.out[game.defender] ? 1 - game.defender : game.defender;
  game.defender = 1 - game.attacker;
  game.turn = game.attacker;
}

function finishBito(game) {
  game.table.forEach(p => {
    game.discard.push(p.attack);
    if (p.defense) game.discard.push(p.defense);
  });
  game.table = [];
  refillHands(game);
  if (checkGameOver(game)) return;
  game.attacker = game.out[game.defender] ? 1 - game.defender : game.defender;
  game.defender = 1 - game.attacker;
  game.turn = game.attacker;
}

function handleAction(room, playerIdx, action) {
  const game = room.game;
  if (!game || game.gameOver) return { error: 'Игра окончена' };
  if (game.turn !== playerIdx) return { error: 'Сейчас не ваш ход' };

  if (action.type === 'attack') {
    if (playerIdx === game.defender) return { error: 'Вы защищаетесь' };
    const card = game.hands[playerIdx].find(c => c.id === action.cardId);
    if (!card) return { error: 'Карты нет в руке' };
    if (!canThrowIn(game, card)) return { error: 'Нельзя подкинуть' };
    game.hands[playerIdx] = game.hands[playerIdx].filter(c => c.id !== action.cardId);
    game.table.push({ attack: card, defense: null });
    game.passedThrowers.clear();
    if (!game.defenderTaking) game.turn = game.defender;
    return { events: [{ kind: 'attack', playerIdx, card }] };
  }

  if (action.type === 'defend') {
    if (playerIdx !== game.defender) return { error: 'Вы не защищаетесь' };
    const card = game.hands[playerIdx].find(c => c.id === action.cardId);
    const pair = game.table[action.pairIdx];
    if (!card || !pair || pair.defense) return { error: 'Неверный ход' };
    if (!canBeat(game.trumpSuit, pair.attack, card)) return { error: 'Карта не бьёт' };
    game.hands[playerIdx] = game.hands[playerIdx].filter(c => c.id !== action.cardId);
    pair.defense = card;
    if (allBeaten(game)) game.turn = game.attacker;
    return { events: [{ kind: 'defend', playerIdx, card, pairIdx: action.pairIdx }] };
  }

  if (action.type === 'take') {
    if (playerIdx !== game.defender) return { error: 'Вы не защищаетесь' };
    if (game.table.length === 0) return { error: 'Нечего брать' };
    game.defenderTaking = true;
    finishTake(game);
    return { events: [{ kind: 'take', playerIdx }] };
  }

  if (action.type === 'bito') {
    if (playerIdx !== game.attacker) return { error: 'Вы не атакуете' };
    if (!allBeaten(game)) return { error: 'Не все карты побиты' };
    finishBito(game);
    return { events: [{ kind: 'bito' }] };
  }

  return { error: 'Неизвестное действие' };
}

function serializeState(room, forPlayerIdx) {
  const game = room.game;
  return {
    roomId: room.id,
    myIndex: forPlayerIdx,
    players: room.players.map((p, i) => ({
      name: p.name,
      handCount: game ? game.hands[i].length : 0,
      out: game ? game.out[i] : false
    })),
    myHand: game ? game.hands[forPlayerIdx] : [],
    deckCount: game ? game.deck.length : 0,
    discardCount: game ? game.discard.length : 0,
    trumpCard: game && game.deck.length > 0 ? game.trumpCard : null,
    trumpSuit: game ? game.trumpSuit : null,
    table: game ? game.table : [],
    attacker: game ? game.attacker : 0,
    defender: game ? game.defender : 1,
    turn: game ? game.turn : 0,
    defenderTaking: game ? game.defenderTaking : false,
    gameOver: game ? game.gameOver : false,
    winner: game ? game.winner : null,
    loser: game ? game.loser : null
  };
}

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcastState(room, events = []) {
  room.players.forEach((p, i) => {
    send(p.ws, { type: 'state', state: serializeState(room, i), events });
  });
}

function broadcastToRoom(room, msg) {
  room.players.forEach(p => send(p.ws, msg));
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function createRoom() {
  const id = generateRoomCode();
  const room = { id, players: [], game: null, status: 'waiting', rematchVotes: new Set() };
  rooms.set(id, room);
  return room;
}

function attachPlayer(room, player) {
  const idx = room.players.length;
  room.players.push(player);
  player.ws.roomId = room.id;
  player.ws.playerIdx = idx;
  return idx;
}

function startMatch(p1, p2) {
  const room = createRoom();
  attachPlayer(room, { id: p1.playerId, name: p1.name, ws: p1.ws });
  attachPlayer(room, { id: p2.playerId, name: p2.name, ws: p2.ws });
  startGame(room);
  room.status = 'playing';
  broadcastState(room, [{ kind: 'start' }]);
}

function findGame(ws, playerId, name) {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].playerId === playerId) queue.splice(i, 1);
  }
  const oppIdx = queue.findIndex(p => p.playerId !== playerId && p.ws.readyState === WebSocket.OPEN);
  if (oppIdx !== -1) {
    const opp = queue.splice(oppIdx, 1)[0];
    opp.ws.inQueue = false;
    send(opp.ws, { type: 'game_found' });
    send(ws, { type: 'game_found' });
    startMatch(opp, { playerId, name, ws });
    return;
  }
  ws.inQueue = true;
  queue.push({ ws, playerId, name });
  send(ws, { type: 'searching' });
}

function removeFromQueue(ws) {
  const idx = queue.findIndex(p => p.ws === ws);
  if (idx !== -1) queue.splice(idx, 1);
  ws.inQueue = false;
}

wss.on('connection', ws => {
  ws.on('message', data => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    if (msg.type === 'find_game') {
      findGame(ws, msg.playerId, msg.name);
      return;
    }

    if (msg.type === 'cancel_search') {
      removeFromQueue(ws);
      send(ws, { type: 'search_cancelled' });
      return;
    }

    if (msg.type === 'action') {
      const room = rooms.get(ws.roomId);
      if (!room) return;
      const result = handleAction(room, ws.playerIdx, msg.action);
      if (result.error) send(ws, { type: 'error', message: result.error });
      else broadcastState(room, result.events || []);
      return;
    }

    if (msg.type === 'rematch') {
      const room = rooms.get(ws.roomId);
      if (!room) return;
      room.rematchVotes.add(ws.playerIdx);
      if (room.rematchVotes.size === 2) {
        room.rematchVotes.clear();
        startGame(room);
        room.status = 'playing';
        broadcastState(room, [{ kind: 'rematch' }]);
      } else {
        broadcastToRoom(room, { type: 'rematch_requested', by: ws.playerIdx });
      }
      return;
    }

    if (msg.type === 'leave_room') {
      removeFromQueue(ws);
      if (ws.roomId) {
        const room = rooms.get(ws.roomId);
        if (room) {
          broadcastToRoom(room, { type: 'opponent_left' });
          rooms.delete(room.id);
        }
        ws.roomId = null;
        ws.playerIdx = null;
      }
      return;
    }

    if (msg.type === 'ping') send(ws, { type: 'pong' });
  });

  ws.on('close', () => {
    removeFromQueue(ws);
    if (ws.roomId) {
      const room = rooms.get(ws.roomId);
      if (room) {
        broadcastToRoom(room, { type: 'opponent_left' });
        rooms.delete(room.id);
      }
    }
  });
});

server.listen(PORT, () => console.log(`Server on :${PORT}`));