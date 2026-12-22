// Tiro na Câmera — jogo de tiro multiplayer estilo Light Wars AR (sem ARCore).
// Servidor autoritativo: salas por código, vida/dano/munição validados aqui.
//
// Como a mira funciona (pedido do vituu: tiro só conta se acertar a pessoa):
// - O cliente roda detecção de pessoa na câmera (TensorFlow.js COCO-SSD
//   lite, tudo no celular; nenhuma imagem é enviada pra cá). Ao atirar, ele
//   manda só dados mínimos: se havia pessoa na mira central, quão
//   centralizada ela estava e o tamanho aparente dela.
// - Com detecção ligada, o servidor SÓ aplica dano se: pessoa na mira E
//   direção/bússola plausível em relação ao oponente (tolerância generosa,
//   pra bússola que deriva não quebrar o jogo). Sem pessoa na mira = errou,
//   sem dano. Pessoa bem centralizada = "na mosca", dano dobrado.
// - Na calibração, cada jogador fica de frente pro amigo e aperta "Pronto";
//   isso define o "zero" da bússola. Cada jogador tem uma posição virtual
//   numa roda e o servidor calcula a direção de cada oponente pra checar a
//   plausibilidade. Botões ◀ ▶ andam de lado na roda (dê o passo também!).
// - Fallback: se o modelo não carregar ou não houver câmera, o cliente avisa
//   na tela e manda detectionMode=false; aí vale a regra antiga, só direção
//   com tolerância apertada.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const HP_MAX = 100;
const DAMAGE = 10;
const DAMAGE_HEADSHOT = 20;
const AMMO_MAX = 12;
const FIRE_INTERVAL_MS = 250;
const RELOAD_MS = 1500;
const RESPAWN_MS = 3000;
const INVULN_MS = 2000;
const KILLS_TO_WIN = 5;
const HIT_TOLERANCE_DEG = 14;      // fallback sem detecção: tolerância do acerto
const HEADSHOT_TOLERANCE_DEG = 4;  // fallback: mira bem no meio = dano dobrado
const PITCH_TOLERANCE_DEG = 35;    // fallback: tolerância de altura da mira
// Com detecção de pessoa: a pessoa na câmera é quem manda; a direção só
// precisa ser plausível (tolerância generosa pra bússola que deriva).
const PLAUSIBLE_TOLERANCE_DEG = 50;
const PLAUSIBLE_PITCH_DEG = 55;
const HEADSHOT_CENTRALITY = 0.72;  // pessoa bem no centro da mira = na mosca
const MIN_PERSON_SIZE = 0.008;     // tamanho aparente mínimo (fração da tela)
const clamp01 = (n) => (typeof n === 'number' && Number.isFinite(n)) ? Math.max(0, Math.min(1, n)) : 0;
const MOVE_SPEED_DEG_S = 28;       // andar de lado na roda
const COUNTDOWN_MS = 3000;

// ---------- util ----------
const norm180 = (d) => { d = ((d % 360) + 360) % 360; return d > 180 ? d - 360 : d; };
const rad = (d) => d * Math.PI / 180;
const deg = (r) => r * 180 / Math.PI;
let nextId = 1;

function makeCode(rooms) {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join(''); }
  while (rooms.has(code));
  return code;
}

// Posição virtual na roda (x leste, y norte), raio 10.
function posOf(p) { return { x: 10 * Math.cos(rad(p.posAngle)), y: 10 * Math.sin(rad(p.posAngle)) }; }

// Direção (graus, 0 = frente calibrada, + = direita) do oponente p/ o atirador.
function bearingRel(shooter, target) {
  const s = posOf(shooter), t = posOf(target);
  const facingMath = Math.atan2(-s.y, -s.x); // olhando pro centro da roda
  const toTargetMath = Math.atan2(t.y - s.y, t.x - s.x);
  return norm180(-deg(toTargetMath - facingMath));
}

// ---------- salas ----------
const rooms = new Map();

function newPlayer(ws, name) {
  return {
    id: nextId++, ws, name: (name || 'Jogador').toString().slice(0, 16) || 'Jogador',
    hp: HP_MAX, kills: 0, deaths: 0, ammo: AMMO_MAX,
    alive: true, ready: false, calibHeading: 0,
    aimRel: 0, pitch: 0, move: 0, posAngle: 90,
    lastShotAt: 0, reloadingUntil: 0, respawnAt: 0, invulnUntil: 0,
    lastAimAt: Date.now(),
  };
}

function assignSlots(room) {
  const players = [...room.players.values()];
  players.forEach((p, i) => { p.posAngle = 90 + i * (360 / Math.max(players.length, 2)); });
}

function publicState(room, me) {
  return {
    type: 'state',
    code: room.code,
    phase: room.phase, // lobby | countdown | playing | ended
    countdownEndsAt: room.countdownEndsAt || 0,
    message: room.message || '',
    winner: room.winner || null,
    you: {
      id: me.id, hp: me.hp, ammo: me.ammo, alive: me.alive, kills: me.kills,
      reloading: Date.now() < me.reloadingUntil,
      respawnIn: me.alive ? 0 : Math.max(0, me.respawnAt - Date.now()),
    },
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, hp: p.hp, kills: p.kills, deaths: p.deaths,
      alive: p.alive, ready: p.ready, isYou: p.id === me.id,
      bearing: p.id === me.id ? 0 : Math.round(bearingRel(me, p) * 10) / 10,
    })),
  };
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (p.ws.readyState === 1) p.ws.send(JSON.stringify(publicState(room, p)));
  }
}

function sendEvent(room, event) {
  const msg = JSON.stringify({ type: 'event', ...event });
  for (const p of room.players.values()) if (p.ws.readyState === 1) p.ws.send(msg);
}

function startCountdown(room) {
  room.phase = 'countdown';
  room.countdownEndsAt = Date.now() + COUNTDOWN_MS;
  room.message = 'Preparem-se…';
  setTimeout(() => {
    if (room.phase !== 'countdown') return;
    room.phase = 'playing';
    room.message = 'Valendo! 🔫';
    for (const p of room.players.values()) { p.hp = HP_MAX; p.alive = true; p.ammo = AMMO_MAX; }
    broadcast(room);
  }, COUNTDOWN_MS);
  broadcast(room);
}

function checkStart(room) {
  const players = [...room.players.values()];
  if (room.phase === 'lobby' && players.length >= 2 && players.every((p) => p.ready)) {
    assignSlots(room);
    startCountdown(room);
  }
}

function endRound(room, winner) {
  room.phase = 'ended';
  room.winner = winner.name;
  room.message = `🏆 ${winner.name} venceu a partida!`;
  sendEvent(room, { kind: 'win', name: winner.name });
  broadcast(room);
  setTimeout(() => {
    if (!rooms.has(room.code)) return;
    for (const p of room.players.values()) {
      p.kills = 0; p.deaths = 0; p.hp = HP_MAX; p.alive = true; p.ammo = AMMO_MAX; p.ready = false;
    }
    room.phase = 'lobby'; room.winner = null;
    room.message = 'Nova partida: fiquem de frente e apertem Pronto!';
    broadcast(room);
  }, 6000);
}

function handleShoot(room, shooter, msg) {
  const now = Date.now();
  if (room.phase !== 'playing' || !shooter.alive) return;
  if (now - shooter.lastShotAt < FIRE_INTERVAL_MS) return; // anti-spam
  if (now < shooter.reloadingUntil) return;
  if (shooter.ammo <= 0) { // recarrega sozinho
    shooter.reloadingUntil = now + RELOAD_MS;
    sendEvent(room, { kind: 'reload', id: shooter.id });
    broadcast(room); return;
  }
  shooter.lastShotAt = now;
  shooter.ammo--;
  if (typeof msg.heading === 'number') shooter.aimRel = norm180(msg.heading - shooter.calibHeading);
  if (typeof msg.pitch === 'number') shooter.pitch = msg.pitch;

  // Acha o oponente mais perto da mira dentro da tolerância.
  let best = null, bestDiff = Infinity;
  for (const target of room.players.values()) {
    if (target.id === shooter.id || !target.alive || now < target.invulnUntil) continue;
    const diff = Math.abs(norm180(bearingRel(shooter, target) - shooter.aimRel));
    if (diff < bestDiff) { bestDiff = diff; best = target; }
  }
  // Detecção de pessoa (cliente): só dados mínimos do tiro, sem imagem.
  const detectionMode = msg.detectionMode === true;
  const centrality = clamp01(msg.centrality);
  const sizeRelative = clamp01(msg.sizeRelative);
  const personNaMira = detectionMode && msg.personNaMira === true && sizeRelative >= MIN_PERSON_SIZE;

  let hit = false, headshot = false, missReason = 'direction';
  if (detectionMode) {
    // Tiro só conta se acertar a pessoa de verdade na câmera.
    if (!personNaMira) {
      missReason = 'no-person';
    } else if (best && bestDiff <= PLAUSIBLE_TOLERANCE_DEG && Math.abs(shooter.pitch) <= PLAUSIBLE_PITCH_DEG) {
      hit = true;
      headshot = centrality >= HEADSHOT_CENTRALITY;
    }
  } else if (best && bestDiff <= HIT_TOLERANCE_DEG && Math.abs(shooter.pitch) <= PITCH_TOLERANCE_DEG) {
    // Fallback sem detecção (modelo/câmera indisponível): regra antiga.
    hit = true;
    headshot = bestDiff <= HEADSHOT_TOLERANCE_DEG && Math.abs(shooter.pitch) <= 8;
  }
  if (hit) {
    const dmg = headshot ? DAMAGE_HEADSHOT : DAMAGE;
    best.hp = Math.max(0, best.hp - dmg);
    sendEvent(room, { kind: 'hit', shooterId: shooter.id, targetId: best.id, damage: dmg, headshot });
    if (best.hp <= 0) {
      best.alive = false; best.deaths++; best.respawnAt = now + RESPAWN_MS;
      shooter.kills++;
      room.message = `💥 ${shooter.name} derrubou ${best.name}!`;
      sendEvent(room, { kind: 'kill', shooterId: shooter.id, targetId: best.id, name: shooter.name, victim: best.name });
      if (shooter.kills >= KILLS_TO_WIN) { broadcast(room); endRound(room, shooter); return; }
    }
  } else {
    sendEvent(room, { kind: 'miss', shooterId: shooter.id, reason: missReason });
  }
  if (shooter.ammo === 0) shooter.reloadingUntil = now + RELOAD_MS;
  broadcast(room);
}

// Tick: movimento lateral, respawn, fim de recarga.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    let changed = false;
    for (const p of room.players.values()) {
      if (room.phase === 'playing' && p.alive && p.move !== 0) {
        p.posAngle = (p.posAngle + p.move * MOVE_SPEED_DEG_S * 0.1 + 360) % 360;
        changed = true;
      }
      if (!p.alive && room.phase === 'playing' && now >= p.respawnAt) {
        p.alive = true; p.hp = HP_MAX; p.ammo = AMMO_MAX; p.invulnUntil = now + INVULN_MS;
        room.message = `${p.name} voltou!`;
        changed = true;
      }
      if (p.ammo === 0 && p.reloadingUntil && now >= p.reloadingUntil) {
        p.ammo = AMMO_MAX; p.reloadingUntil = 0; changed = true;
      }
    }
    if (changed || room.phase === 'playing') broadcast(room);
  }
}, 100);

// ---------- HTTP + WS ----------
const indexHtml = () => fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml());
  } else { res.writeHead(404); res.end('Não encontrado'); }
});

const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  let room = null, me = null;
  const fail = (text) => ws.send(JSON.stringify({ type: 'error', text }));

  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'create') {
      const code = makeCode(rooms);
      room = { code, players: new Map(), phase: 'lobby', message: 'Sala criada! Manda o código pro amigo.', winner: null };
      rooms.set(code, room);
      me = newPlayer(ws, msg.name);
      room.players.set(me.id, me);
      assignSlots(room);
      ws.send(JSON.stringify({ type: 'joined', code, id: me.id }));
      broadcast(room);
      return;
    }
    if (msg.type === 'join') {
      const code = (msg.code || '').toString().toUpperCase().trim();
      room = rooms.get(code);
      if (!room) return fail('Sala não encontrada. Confere o código 😉');
      if (room.players.size >= MAX_PLAYERS) return fail('Essa sala já tá cheia (máx. 4).');
      me = newPlayer(ws, msg.name);
      room.players.set(me.id, me);
      if (room.phase === 'lobby') assignSlots(room);
      room.message = `${me.name} entrou na sala!`;
      ws.send(JSON.stringify({ type: 'joined', code, id: me.id }));
      broadcast(room);
      return;
    }
    if (!room || !me) return;

    if (msg.type === 'ready') {
      me.ready = true;
      if (typeof msg.heading === 'number') me.calibHeading = msg.heading;
      me.aimRel = 0;
      room.message = `${me.name} tá pronto!`;
      broadcast(room);
      checkStart(room);
    } else if (msg.type === 'aim') {
      if (typeof msg.heading === 'number') me.aimRel = norm180(msg.heading - me.calibHeading);
      if (typeof msg.pitch === 'number') me.pitch = msg.pitch;
      me.move = [-1, 0, 1].includes(msg.move) ? msg.move : 0;
    } else if (msg.type === 'shoot') {
      handleShoot(room, me, msg);
    } else if (msg.type === 'reload') {
      const now = Date.now();
      if (me.alive && me.ammo < AMMO_MAX && now >= me.reloadingUntil) {
        me.reloadingUntil = now + RELOAD_MS; me.ammo = 0;
        broadcast(room);
      }
    }
  });

  ws.on('close', () => {
    if (!room || !me) return;
    room.players.delete(me.id);
    if (room.players.size === 0) { rooms.delete(room.code); return; }
    room.message = `${me.name} saiu.`;
    if (room.phase !== 'lobby' && room.players.size < 2) {
      room.phase = 'lobby';
      for (const p of room.players.values()) p.ready = false;
    }
    broadcast(room);
  });
});

server.listen(PORT, () => console.log(`Tiro na Câmera rodando na porta ${PORT}`));
