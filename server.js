const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const TEACHER_PIN = '1234';
const rooms = {};

function makeRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return code;
}

app.use(express.static(path.join(__dirname, 'public')));

io.on('connection', (socket) => {
    socket.on('createRoom', ({ name }) => {
        const code = makeRoomCode();
        rooms[code] = {
            code,
            paused: false,
            mode: 'turn',   // 'turn' (giliran) atau 'race' (balapan)
            autoLock: true, // otomatis kunci akun jika keluar tab > 2 kali
            turnIdx: 0,
            alerts: [],
            players: [{
                id: socket.id,
                name: name || 'Host',
                pos: 0,
                score: 0,
                colorIdx: 0,
                warnings: 0,
                away: false,
                locked: false,
                lastWarnAt: 0,
                disconnected: false
            }],
            tiles: null
        };
        socket.join(code);
        socket.data.roomCode = code;
        socket.emit('roomJoined', { code, isHost: true, state: rooms[code] });
    });

    socket.on('joinRoom', ({ code, name }) => {
        const room = rooms[(code || '').toUpperCase()];
        if (!room) return socket.emit('errorMsg', 'Kode room tidak ditemukan.');

        const existing = room.players.find(
            p => p.name.toLowerCase() === (name || '').toLowerCase() && p.disconnected
        );
        if (existing) {
            existing.id = socket.id;
            existing.disconnected = false;
            socket.join(room.code);
            socket.data.roomCode = room.code;
            socket.emit('roomJoined', { code: room.code, isHost: existing.colorIdx === 0, state: room });
            io.to(room.code).emit('stateUpdate', room);
            return;
        }

        if (room.players.length >= 8) return socket.emit('errorMsg', 'Room sudah penuh (maks 8 pemain).');
        const player = {
            id: socket.id,
            name: name || `Pemain ${room.players.length + 1}`,
            pos: 0,
            score: 0,
            colorIdx: room.players.length,
            warnings: 0,
            away: false,
            locked: false,
            lastWarnAt: 0,
            disconnected: false
        };
        room.players.push(player);
        socket.join(room.code);
        socket.data.roomCode = room.code;
        socket.emit('roomJoined', { code: room.code, isHost: false, state: room });
        io.to(room.code).emit('stateUpdate', room);
    });

    socket.on('rollDice', ({ code }) => {
        const room = rooms[code];
        if (!room || room.paused) return;

        let roller;
        if (room.mode === 'turn') {
            roller = room.players[room.turnIdx];
            if (!roller || roller.id !== socket.id) return;
        } else {
            roller = room.players.find(p => p.id === socket.id);
            if (!roller) return;
        }
        if (roller.locked) return;

        const roll = Math.floor(Math.random() * 6) + 1;
        const target = Math.min(21, roller.pos + roll);
        roller.pos = target;
        io.to(code).emit('diceRolled', { playerId: roller.id, playerName: roller.name, roll, target, state: room });
    });

    socket.on('submitAnswer', ({ code, tileId, correct, isBonus }) => {
        const room = rooms[code];
        if (!room || room.paused) return;
        const player = room.players.find(p => p.id === socket.id);
        if (!player || player.locked) return;

        if (room.mode === 'turn') {
            const current = room.players[room.turnIdx];
            if (!current || current.id !== socket.id) return;
        }

        if (correct) {
            player.score += 100;
            if (isBonus && player.pos < 21) {
                player.pos += 1;
                player.score += 50;
            }
        }

        if (room.mode === 'turn') {
            room.turnIdx = (room.turnIdx + 1) % room.players.length;
        }
        io.to(code).emit('stateUpdate', room);
    });

    // Anti-nyontek: deteksi siswa pindah tab / keluar web + auto-kunci > 2x
    socket.on('playerVisibility', ({ code, away, reason }) => {
        const room = rooms[code];
        if (!room) return;
        const p = room.players.find(pl => pl.id === socket.id);
        if (!p) return;

        p.away = away;
        if (away) {
            const now = Date.now();
            // Debounce 1.5 detik agar blur + visibilitychange tidak dihitung 2x
            if (p.lastWarnAt && now - p.lastWarnAt < 1500) return;
            p.lastWarnAt = now;

            p.warnings += 1;
            const time = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            let msg = `[${time}] ${p.name} ${reason || 'keluar dari halaman'} (ke-${p.warnings})`;

            if (room.autoLock && p.warnings > 2 && !p.locked) {
                p.locked = true;
                msg += ' — AKUN TERKUNCI';
            }

            room.alerts.unshift(msg);
            if (room.alerts.length > 20) room.alerts.pop();
            io.to(code).emit('cheatAlert', { playerName: p.name, warnings: p.warnings, locked: p.locked, message: msg });
        }
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('teacherAuth', ({ code, pin }) => {
        const room = rooms[code];
        if (!room) return;
        if (pin !== TEACHER_PIN) return socket.emit('errorMsg', 'PIN Guru salah.');
        socket.data.isTeacher = true;
        socket.emit('teacherUnlocked', true);
    });

    socket.on('teacherSetMode', ({ code, mode }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        if (mode !== 'turn' && mode !== 'race') return;
        room.mode = mode;
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('teacherToggleAutoLock', ({ code }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        room.autoLock = !room.autoLock;
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('teacherSetLock', ({ code, playerId, locked }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        const p = room.players.find(pl => pl.id === playerId);
        if (!p) return;
        p.locked = !!locked;
        const time = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        room.alerts.unshift(`[${time}] Guru ${locked ? 'mengunci' : 'membuka kunci'} akun ${p.name}`);
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('teacherTogglePause', ({ code }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        room.paused = !room.paused;
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('teacherSkipTurn', ({ code }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        room.turnIdx = (room.turnIdx + 1) % room.players.length;
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('teacherAdjustScore', ({ code, delta }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        const current = room.players[room.turnIdx];
        if (current) current.score = Math.max(0, current.score + delta);
        io.to(code).emit('stateUpdate', room);
    });

    socket.on('syncCustomTiles', ({ code, tiles }) => {
        const room = rooms[code];
        if (!room || !socket.data.isTeacher) return;
        room.tiles = tiles;
        io.to(code).emit('tilesUpdated', tiles);
    });

    socket.on('disconnect', () => {
        const code = socket.data.roomCode;
        const room = rooms[code];
        if (!room) return;
        const p = room.players.find(pl => pl.id === socket.id);
        if (p) {
            p.disconnected = true;
            setTimeout(() => {
                if (!rooms[code]) return;
                const stillOut = rooms[code].players.find(pl => pl.id === p.id && pl.disconnected);
                if (stillOut) {
                    rooms[code].players = rooms[code].players.filter(pl => pl.id !== p.id);
                    if (rooms[code].players.length === 0) delete rooms[code];
                    else {
                        rooms[code].turnIdx = rooms[code].turnIdx % rooms[code].players.length;
                        io.to(code).emit('stateUpdate', rooms[code]);
                    }
                }
            }, 60000);
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`NUSALAND server aktif di http://localhost:${PORT}/nusaland.html`);
});