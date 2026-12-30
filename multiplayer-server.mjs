#!/usr/bin/env node
// Drift Kralı: Tokyo Ultimate — multiplayer relay server (rooms + authoritative validation).
// Run: node server/multiplayer-server.mjs [port]   (or MP_PORT=8800 node server/multiplayer-server.mjs)
// The single-file game stays playable offline; this server is an optional separate component.
//
// Protocol (JSON over WebSocket):
//   connect: ws://host:port/?room=NAME&name=ALIAS&car=s13&color=%23c1121f
//   server -> client: {t:'welcome', id, room, tick, players:[...]} | {t:'join', p} | {t:'leave', id}
//                     {t:'snap', tick, players:[{id,name,car,color,x,y,z,h,v,drift,score}]}
//                     {t:'chat', id, name, text} | {t:'pong', c} | {t:'rooms', rooms:[...]} | {t:'error', code, msg}
//                     {t:'rules', rules:{time, weather, traffic}} | {t:'race', dur}  (room settings + online drift race, server-authoritative)
//                     {t:'raceEnd', result:[{id,name,score}]}  (sent by the server when the race timer expires)
//   client -> server: {t:'state', x, y, z, h, v, drift, pts}  (max 50 msg/s, validated + clamped, anti-teleport)
//                     {t:'chat', text} (max 1 / 700 ms, 120 chars) | {t:'ping', c} | {t:'rooms'}
//                     {t:'rules', rules} | {t:'race', dur}  (dur 30..180 s; server owns the timer and the race scores)
import { WebSocketServer } from 'ws';
import http from 'node:http';

const PORT = Number(process.env.PORT || process.env.MP_PORT || process.argv[2] || 8800);
const MAX_PLAYERS = 8, MAX_SPEED = 92, WORLD = 830, TICK_MS = 100, ROOM_EMPTY_TTL = 30000;
const MAX_MSG = 2048, STATE_MIN_MS = 20, MAX_VIOLATIONS = 15, MAX_PTS_PER_MSG = 25;
const CARS = new Set(['s13', 'eg6', 'ae86', '180sx', 'kei', 'r34', 'fd', 'jzx', 'alpen', 'evo', 's15', 'roadster', 'wide', 'fastback', 'm3', 'a90', 'drag', 'gt500']);

const rooms = new Map(); // id -> { id, players: Map<id, player>, emptyAt }
let nextId = 1, tick = 0;
const started = Date.now();

function log(...a) { if (!process.env.MP_QUIET) console.log(new Date().toISOString().slice(11, 19), ...a); }
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);

function sanitizeParams(url) {
  const q = new URL(url, 'http://x').searchParams;
  const room = (clean(q.get('room'), 16).replace(/[^A-Za-z0-9_-]/g, '') || 'tokyo');
  const name = (clean(q.get('name'), 16) || 'Sürücü');
  const car = CARS.has(q.get('car')) ? q.get('car') : 's13';
  const cm = /^#?[0-9a-fA-F]{6}$/.test(q.get('color') || '') ? q.get('color') : '#3f5fd6';
  return { room, name, car, color: '#' + cm.replace('#', '').toLowerCase() };
}
function pub(p, full = false) {
  const o = { id: p.id, name: p.name, car: p.car, color: p.color, x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2), h: +p.h.toFixed(3), v: +p.v.toFixed(1), drift: +p.drift.toFixed(0), score: p.score };
  if (full) o.joinedAt = p.joinedAt;
  return o;
}
function send(p, obj) { if (p.ws.readyState === 1) { try { p.ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ } } }
function broadcast(room, obj, except = null) { for (const p of room.players.values()) if (p !== except) send(p, obj); }

const TIMES = new Set(['morning', 'noon', 'sunset', 'evening', 'night', 'dawn']);
const WEATHERS = new Set(['clear', 'cloudy', 'light_rain', 'heavy_rain', 'after_rain']);
function sanitizeRules(r) {
  const o = {}; if (!r || typeof r !== 'object') return o;
  if (TIMES.has(r.time)) o.time = r.time;
  if (WEATHERS.has(r.weather)) o.weather = r.weather;
  if (typeof r.traffic === 'number' && Number.isFinite(r.traffic)) o.traffic = clamp(r.traffic, 0, 1.5);
  return o;
}
function raceResult(room) {
  return [...room.players.values()].map(q => ({ id: q.id, name: q.name, score: Math.round(q.raceScore || 0) })).sort((a, b) => b.score - a.score);
}
function endRace(room) {
  if (!room.race) return;
  const res = raceResult(room); room.race = null;
  for (const q of room.players.values()) q.raceScore = 0;
  broadcast(room, { t: 'raceEnd', result: res });
  log('race end room=' + room.id, 'winner=' + (res[0] ? res[0].name + ' ' + res[0].score : '-'));
}
function leave(p) {
  const room = rooms.get(p.room); if (!room) return;
  room.players.delete(p.id);
  broadcast(room, { t: 'leave', id: p.id });
  if (room.players.size === 0) { room.emptyAt = Date.now(); }
  log('leave', p.name, 'room=' + room.id, 'players=' + room.players.size);
}

function onMessage(p, raw) {
  const text = String(raw); if (text.length > MAX_MSG) return;
  let m; try { m = JSON.parse(text); } catch (_) { return; }
  if (!m || typeof m !== 'object') return;
  const now = Date.now(); const room = rooms.get(p.room);
  if (m.t === 'ping') { send(p, { t: 'pong', c: m.c === undefined ? 0 : m.c }); return; }
  if (m.t === 'rooms') { send(p, { t: 'rooms', rooms: roomList() }); return; }
  if (m.t === 'rules') {
    if (!room) return;
    // only the room's longest-present player may change the room rules
    const first = [...room.players.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
    if (first !== p) { send(p, { t: 'error', code: 'RULES', msg: 'Oda ayarlarını sadece oda kurucusu değiştirebilir.' }); return; }
    room.rules = { ...room.rules, ...sanitizeRules(m.rules) };
    broadcast(room, { t: 'rules', rules: room.rules }); return;
  }
  if (m.t === 'race') {
    if (!room || room.race) return;
    const dur = clamp(Math.round(num(m.dur) || 60), 30, 180);
    room.race = { startAt: now, endsAt: now + dur * 1000, dur, target: 3000 };
    for (const q of room.players.values()) q.raceScore = 0;
    broadcast(room, { t: 'race', startAt: room.race.startAt, endsAt: room.race.endsAt, dur, target: room.race.target });
    log('race start room=' + room.id, dur + 's', 'players=' + room.players.size);
    return;
  }
  if (m.t === 'chat') {
    if (now - (p.chatAt || 0) < 700) return; p.chatAt = now;
    const s = clean(m.text, 120); if (!s || !room) return;
    broadcast(room, { t: 'chat', id: p.id, name: p.name, text: s }); return;
  }
  if (m.t === 'state') {
    if (now - p.stateAt < STATE_MIN_MS) return; p.stateAt = now;
    const x = num(m.x), z = num(m.z); if (Number.isNaN(x) || Number.isNaN(z)) return;
    const dt = Math.max(0.02, (now - p.posAt) / 1000);
    // authoritative clamp: world bounds, height, heading, speed, drift angle
    const cx = clamp(x, -WORLD, WORLD), cz = clamp(z, -WORLD, WORLD);
    const dist = Math.hypot(cx - p.x, cz - p.z);
    const maxDist = MAX_SPEED * dt * 1.8 + 8; // generous for lag, blocks teleports / speed hacks
    if (!p.posInit) {
      // first valid state of a player sets the spawn position (values are still clamped above)
      p.posInit = true; p.x = cx; p.z = cz; p.posAt = now; p.y = clamp(num(m.y) || 0, 0, 80);
      p.h = ((num(m.h) || 0) % (Math.PI * 2)); p.v = clamp(num(m.v) || 0, 0, MAX_SPEED); p.drift = clamp(num(m.drift) || 0, 0, 90);
    } else if (dist > maxDist) {
      p.violations++;
      if (p.violations > MAX_VIOLATIONS) { send(p, { t: 'error', code: 'KICKED', msg: 'Geçersiz hareket verisi' }); try { p.ws.close(4008, 'invalid movement'); } catch (_) { /* ignore */ } return; }
    } else {
      p.x = cx; p.z = cz; p.posAt = now;
      p.y = clamp(num(m.y) || 0, 0, 80);
      p.h = ((num(m.h) || 0) % (Math.PI * 2));
      p.v = clamp(num(m.v) || 0, 0, MAX_SPEED);
      p.drift = clamp(num(m.drift) || 0, 0, 90);
    }
    // score is never trusted as a cumulative total: the server adds a rate-limited amount only
    const pts = clamp(Math.floor(num(m.pts) || 0), 0, MAX_PTS_PER_MSG);
    p.score += pts;
    if (room && room.race && now < room.race.endsAt) p.raceScore = (p.raceScore || 0) + pts;
    // a valid receiver also accepts an empty state at join (posAt init)
    if (!p.posAt) p.posAt = now;
    return;
  }
}

function roomList() { return [...rooms.values()].filter(r => r.players.size > 0).map(r => ({ id: r.id, players: r.players.size, max: MAX_PLAYERS })); }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/status') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ ok: true, name: 'drift-krali-mp', port: PORT, rooms: roomList(), players: [...rooms.values()].reduce((s, r) => s + r.players.size, 0), tick, uptime: Math.round((Date.now() - started) / 1000), version: 1 }));
    return;
  }
  if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Drift Kralı MP relay. WebSocket: ws://host:' + PORT + '/?room=NAME&name=ALIAS&car=s13&color=%23c1121f  |  GET /status'); return; }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ server, maxPayload: MAX_MSG });
wss.on('connection', (ws, req) => {
  const { room: roomId, name, car, color } = sanitizeParams(req.url);
  let room = rooms.get(roomId);
  if (room && room.players.size >= MAX_PLAYERS) { try { ws.send(JSON.stringify({ t: 'error', code: 'FULL', msg: 'Oda dolu (' + MAX_PLAYERS + ')' })); } catch (_) { /* ignore */ } ws.close(4001, 'room full'); return; }
  if (!room) { room = { id: roomId, players: new Map(), emptyAt: null, createdAt: Date.now(), rules: { time: 'night', weather: 'clear', traffic: 1 }, race: null }; rooms.set(roomId, room); }
  room.emptyAt = null;
  const now = Date.now();
  const p = { id: nextId++, name, car, color, room: roomId, ws, x: 0, y: 0, z: 20, h: 0, v: 0, drift: 0, score: 0, raceScore: 0, posAt: now, stateAt: 0, chatAt: 0, violations: 0, joinedAt: now };
  room.players.set(p.id, p);
  send(p, { t: 'welcome', id: p.id, room: roomId, tick, rules: room.rules, race: room.race, players: [...room.players.values()].map(q => pub(q, true)) });
  broadcast(room, { t: 'join', p: pub(p, true) }, p);
  log('join', name, '#' + p.id, 'room=' + roomId, 'players=' + room.players.size);
  ws.on('message', (data) => { try { onMessage(p, data); } catch (e) { log('msg error', e.message); } });
  ws.on('close', () => leave(p));
  ws.on('error', () => { try { ws.terminate(); } catch (_) { /* ignore */ } });
});

setInterval(() => {
  tick++;
  for (const room of rooms.values()) {
    if (room.players.size === 0) continue;
    if (room.race && Date.now() >= room.race.endsAt) endRace(room);
    const players = [...room.players.values()].map(q => pub(q));
    const snap = JSON.stringify({ t: 'snap', tick, players });
    for (const q of room.players.values()) if (q.ws.readyState === 1) { try { q.ws.send(snap); } catch (_) { /* ignore */ } }
  }
}, TICK_MS).unref();

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (room.players.size === 0 && room.emptyAt && now - room.emptyAt > ROOM_EMPTY_TTL) { rooms.delete(id); log('room removed', id); }
  }
  for (const room of rooms.values()) for (const p of room.players.values()) { if (p.ws.readyState !== 1) leave(p); }
}, 5000).unref();

server.listen(PORT, () => { log('Drift Kralı MP sunucusu hazır: ws://localhost:' + PORT + '  (status: http://localhost:' + PORT + '/status)'); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { wss.close(); server.close(); } catch (_) { /* ignore */ } process.exit(0); });
