var _a, _b;
import cors from 'cors';
import expressPkg from 'express';
const express = (_a = expressPkg.default) !== null && _a !== void 0 ? _a : expressPkg;
import * as http from 'http';
import { Server } from 'socket.io';
const app = express();
// ====== 本番向け CORS 設定 ======
// 環境変数 SOCKET_CORS_ORIGIN にカンマ区切りで許可オリジンを設定（例: https://app.example.com,https://staging.example.com）
// 未設定時は開発想定で '*'（必要なら変えてください）
const rawOrigins = (_b = process.env.SOCKET_CORS_ORIGIN) === null || _b === void 0 ? void 0 : _b.trim();
const ALLOW_ORIGINS = rawOrigins
    ? rawOrigins.split(',').map(s => s.trim())
    : '*';
app.use(cors({ origin: ALLOW_ORIGINS, credentials: true }));
app.use(express.json());
// 疎通チェック
app.get('/health', (_req, res) => res.send('ok'));
// ---- HTTP サーバを作り、Express を request ハンドラにぶら下げる ----
const httpServer = http.createServer();
httpServer.on('request', (req, res) => {
    if (typeof app === 'function')
        app(req, res);
    else {
        res.statusCode = 500;
        res.end('Express app is not a function');
    }
});
// Socket.IO（本番は CORS を環境変数で制御）
const io = new Server(httpServer, {
    cors: { origin: ALLOW_ORIGINS, credentials: true },
    path: '/socket.io',
});
const PORT = Number(process.env.PORT || 3001);
// ===== ルーム管理 =====
const rooms = new Map();
function makeCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++)
        code += chars[Math.floor(Math.random() * chars.length)];
    return rooms.has(code) ? makeCode() : code;
}
function getRoomBySocket(socket) {
    return Array.from(rooms.values()).find(r => r.players.some(p => p.id === socket.id));
}
function emitRoomState(room) {
    io.to(room.code).emit('room:state', room);
}
function sortPlayers(players) {
    return [...players].sort((a, b) => (b.score - a.score) || (a.avgMs - b.avgMs));
}
// ===== 抽選ユーティリティ =====
// 上位ほど当たりにくく、下位ほど当たりやすい重み（rank^2）
function buildDrawWeights(sorted) {
    const weights = {};
    sorted.forEach((p, i) => {
        const rank = i + 1; // 1位=1, 2位=2, ...
        weights[p.id] = rank * rank; // 二乗で差を強調（線形なら rank に変更）
    });
    return weights;
}
function weightedPick(weights) {
    const entries = Object.entries(weights);
    const total = entries.reduce((s, [, w]) => s + w, 0);
    let r = Math.random() * total;
    for (const [id, w] of entries) {
        if ((r -= w) <= 0)
            return id;
    }
    return entries[entries.length - 1][0];
}
function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}
// ★ 再戦用：スコアやラウンドを初期化
function resetForRematch(room) {
    room.players.forEach(p => { p.score = 0; p.avgMs = 0; });
    room.currentRound = 0;
    room.currentEvent = undefined;
}
// ★ 追加：どこかの部屋に入っていたら全てから抜ける（ソケットは常に1部屋制）
function leaveAllRooms(socket) {
    for (const room of rooms.values()) {
        const idx = room.players.findIndex(p => p.id === socket.id);
        if (idx >= 0) {
            room.players.splice(idx, 1);
            socket.leave(room.code);
            emitRoomState(room);
        }
    }
}
// ===== Socket.IO イベント =====
io.on('connection', (socket) => {
    // 明示的に部屋から抜ける（任意：再戦フローの保険）
    socket.on('room:leave', () => {
        leaveAllRooms(socket);
    });
    // ルーム作成（name を保存）
    socket.on('room:create', (payload, cb) => {
        try {
            leaveAllRooms(socket);
            const code = makeCode();
            const room = {
                code,
                targetPoint: Math.max(1, Math.min(50, Number((payload === null || payload === void 0 ? void 0 : payload.targetPoint) || 10))),
                players: [],
                status: 'lobby',
                hostId: socket.id,
                currentRound: 0,
            };
            rooms.set(code, room);
            socket.join(code);
            const hostName = ((payload === null || payload === void 0 ? void 0 : payload.name) || '').trim() || 'ホスト';
            const host = { id: socket.id, name: hostName, score: 0, avgMs: 0, connected: true };
            room.players.push(host);
            emitRoomState(room);
            cb({ ok: true, roomId: code, code });
        }
        catch (e) {
            cb({ ok: false, error: (e === null || e === void 0 ? void 0 : e.message) || 'room:create failed' });
        }
    });
    // ルーム参加
    socket.on('room:join', (payload, cb) => {
        try {
            leaveAllRooms(socket);
            const code = ((payload === null || payload === void 0 ? void 0 : payload.code) || '').toUpperCase();
            const name = ((payload === null || payload === void 0 ? void 0 : payload.name) || '').trim() || '名無しさん';
            const room = rooms.get(code);
            if (!room)
                return cb({ ok: false, error: 'Room not found' });
            socket.join(code);
            // 同一 id の残骸があれば除去（再接続対策）
            room.players = room.players.filter(p => p.id !== socket.id);
            const player = { id: socket.id, name, score: 0, avgMs: 0, connected: true };
            room.players.push(player);
            emitRoomState(room);
            cb({ ok: true, roomId: code });
        }
        catch (e) {
            cb({ ok: false, error: (e === null || e === void 0 ? void 0 : e.message) || 'room:join failed' });
        }
    });
    // ゲーム開始（ホストのみ）
    socket.on('host:start', async () => {
        const room = getRoomBySocket(socket);
        if (!room || room.hostId !== socket.id)
            return;
        if (room.status !== 'lobby')
            return;
        room.status = 'countdown';
        emitRoomState(room);
        for (let r = 3; r >= 1; r--) {
            io.to(room.code).emit('game:countdown', { remaining: r });
            await sleep(1000);
            if (room.status !== 'countdown')
                return;
        }
        room.status = 'playing';
        io.to(room.code).emit('game:state', { status: 'playing' });
        runGameLoop(room).catch(console.error);
    });
    // ★ 再戦（ホストのみ）
    socket.on('host:rematch', async () => {
        const room = getRoomBySocket(socket);
        if (!room || room.hostId !== socket.id)
            return;
        if (!(room.status === 'result' || room.status === 'drawing' || room.status === 'lobby'))
            return;
        resetForRematch(room);
        room.status = 'countdown';
        emitRoomState(room);
        for (let r = 3; r >= 1; r--) {
            io.to(room.code).emit('game:countdown', { remaining: r });
            await sleep(1000);
            if (room.status !== 'countdown')
                return;
        }
        room.status = 'playing';
        io.to(room.code).emit('game:state', { status: 'playing' });
        runGameLoop(room).catch(console.error);
    });
    // 最速入力のみ採用
    socket.on('react:tap', (payload) => {
        const room = getRoomBySocket(socket);
        if (!room || room.status !== 'playing')
            return;
        const ev = room.currentEvent;
        if (!ev || ev.eventId !== (payload === null || payload === void 0 ? void 0 : payload.eventId))
            return;
        if (ev.reacted)
            return; // 既に最速が決まっている
        const now = Date.now();
        const ms = now - ev.createdAt;
        if (ms > ev.timeoutMs)
            return;
        // 最速者を確定
        ev.reacted = { playerId: socket.id, ms };
        const p = room.players.find(p => p.id === socket.id);
        p.score += 1;
        p.avgMs = p.avgMs === 0 ? ms : Math.round((p.avgMs + ms) / 2);
        // UI 用更新
        io.to(room.code).emit('score:update', sortPlayers(room.players));
        // ラウンド結果（クライアントのフェーズ切替用）
        io.to(room.code).emit('round:result', {
            winnerId: socket.id,
            ms,
            round: ev.round,
            eventId: ev.eventId,
        });
        // 目標到達でゲーム終了 → 直後に抽選開始
        if (p.score >= room.targetPoint) {
            room.status = 'result';
            const ranking = sortPlayers(room.players);
            io.to(room.code).emit('game:over', ranking);
            // 重み作成（上位ほど当たりにくい）
            const weights = buildDrawWeights(ranking);
            // サーバーで当選者決定
            const winnerId = weightedPick(weights);
            // 全端末で同期して回す（winnerId はまだ送らない：先出し防止）
            const startAt = Date.now() + 1500;
            const spinDurationMs = 4000;
            const seed = cryptoRandomId();
            io.to(room.code).emit('draw:prepare', {
                weights,
                players: ranking.map(p => ({ id: p.id, name: p.name })),
                startAt,
                spinDurationMs,
                seed,
            });
            setTimeout(() => {
                io.to(room.code).emit('draw:result', { winnerId });
                room.status = 'drawing';
            }, (startAt - Date.now()) + spinDurationMs + 120);
            return;
        }
    });
    // 切断
    socket.on('disconnect', () => {
        const room = getRoomBySocket(socket);
        if (!room)
            return;
        const p = room.players.find(p => p.id === socket.id);
        if (p)
            p.connected = false;
        emitRoomState(room);
    });
});
// ==== ゲーム進行（1〜3秒ランダム待機→合図→結果通知→ポーズ）====
async function runGameLoop(room) {
    var _a, _b;
    const postRoundDelayMs = 700;
    while (room.status === 'playing') {
        await sleep(randomInt(1000, 3000));
        if (room.status !== 'playing')
            break;
        const round = ((_a = room.currentRound) !== null && _a !== void 0 ? _a : 0) + 1;
        room.currentRound = round;
        const ev = {
            eventId: cryptoRandomId(),
            round,
            createdAt: Date.now(),
            timeoutMs: 2000,
        };
        room.currentEvent = ev;
        io.to(room.code).emit('game:vibrate', ev);
        await sleep(ev.timeoutMs + 50);
        if (room.status !== 'playing')
            break;
        if (((_b = room.currentEvent) === null || _b === void 0 ? void 0 : _b.eventId) === ev.eventId && !ev.reacted) {
            io.to(room.code).emit('round:result', {
                winnerId: null,
                round: ev.round,
                eventId: ev.eventId,
            });
        }
        await sleep(postRoundDelayMs);
    }
}
function cryptoRandomId() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(4);
}
function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }
// ===== 起動（優雅終了対応）=====
const HOST = process.env.HOST || '0.0.0.0';
httpServer.listen(PORT, HOST, () => {
    console.log(`vibe-battle server listening on ${HOST}:${PORT}`);
});
function shutdown() {
    console.log('Shutting down...');
    io.close(() => {
        httpServer.close(() => process.exit(0));
    });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
