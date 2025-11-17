const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// In-memory storage (demo only)
// socketId -> { name, currentRoom, email }
const users = new Map();
// roomId -> [ { from, text, time } ]
const roomMessages = new Map();
// email -> { email, username, password, createdRooms: [] }
const userAccounts = new Map();
// roomId -> email (owner)
const roomOwners = new Map();

const DB_PATH = path.join(__dirname, 'db.json');

function loadDb() {
  try {
    if (!fs.existsSync(DB_PATH)) return;
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const data = JSON.parse(raw || '{}');
    if (data.rooms && typeof data.rooms === 'object') {
      Object.entries(data.rooms).forEach(([roomId, msgs]) => {
        roomMessages.set(roomId, Array.isArray(msgs) ? msgs : []);
      });
    }
    if (data.users && typeof data.users === 'object') {
      Object.entries(data.users).forEach(([email, user]) => {
        if (user && typeof user === 'object') {
          const createdRooms = Array.isArray(user.createdRooms) ? user.createdRooms : [];
          userAccounts.set(email, {
            email: user.email || email,
            username: user.username || 'User',
            password: user.password || '',
            createdRooms,
          });
        }
      });
    }
    if (data.roomOwners && typeof data.roomOwners === 'object') {
      Object.entries(data.roomOwners).forEach(([roomId, email]) => {
        if (typeof email === 'string') {
          roomOwners.set(roomId, email);
        }
      });
    }
  } catch (e) {
    console.error('Failed to load db.json:', e.message);
  }
}

function saveDb() {
  try {
    const obj = { rooms: {}, users: {}, roomOwners: {} };
    roomMessages.forEach((msgs, roomId) => {
      obj.rooms[roomId] = msgs;
    });
    userAccounts.forEach((user, email) => {
      obj.users[email] = {
        email: user.email,
        username: user.username,
        password: user.password,
        createdRooms: Array.isArray(user.createdRooms) ? user.createdRooms : [],
      };
    });
    roomOwners.forEach((email, roomId) => {
      obj.roomOwners[roomId] = email;
    });
    fs.writeFileSync(DB_PATH, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save db.json:', e.message);
  }
}

// загрузка БД при старте
loadDb();

app.use(express.static(__dirname));

// --- Simple JSON APIs for auth (demo only, NOT secure for production) ---

// Register new account
app.post('/api/register', (req, res) => {
  const { email, password, username } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = String(password || '').trim();
  const cleanUsername = (String(username || '').trim()) || 'User';

  if (!cleanEmail || !cleanPassword) {
    return res.status(400).json({ ok: false, error: 'Email и пароль обязательны' });
  }
  if (userAccounts.has(cleanEmail)) {
    return res.status(400).json({ ok: false, error: 'Пользователь с таким email уже существует' });
  }

  const user = {
    email: cleanEmail,
    username: cleanUsername,
    password: cleanPassword,
    createdRooms: [],
  };
  userAccounts.set(cleanEmail, user);
  saveDb();

  return res.json({ ok: true, user: { email: user.email, username: user.username } });
});

// Login
app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = String(password || '').trim();

  if (!cleanEmail || !cleanPassword) {
    return res.status(400).json({ ok: false, error: 'Email и пароль обязательны' });
  }

  const user = userAccounts.get(cleanEmail);
  if (!user || user.password !== cleanPassword) {
    return res.status(400).json({ ok: false, error: 'Неверный email или пароль' });
  }

  return res.json({ ok: true, user: { email: user.email, username: user.username } });
});

function getRoomHistory(roomId) {
  if (!roomMessages.has(roomId)) roomMessages.set(roomId, []);
  return roomMessages.get(roomId);
}

io.on('connection', (socket) => {
  users.set(socket.id, { name: 'Anon', currentRoom: null, email: null });

  // Отправляем список комнат, которые уже есть в БД
  socket.emit('rooms', Array.from(roomMessages.keys()));

  socket.on('setName', (name) => {
    const user = users.get(socket.id) || { currentRoom: null, email: null };
    user.name = name || 'Anon';
    users.set(socket.id, user);
  });

  // Optionally bind socket to email (sent from client after login)
  socket.on('setEmail', (email) => {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const user = users.get(socket.id) || { currentRoom: null, name: 'Anon', email: null };
    user.email = cleanEmail || null;
    users.set(socket.id, user);
    if (cleanEmail) {
      socket.join(`user:${cleanEmail}`);
    }
  });

  // Register a newly created room for a specific user
  socket.on('registerRoom', ({ roomId, title, ownerEmail }) => {
    if (!roomId) return;
    const cleanRoomId = String(roomId);
    const cleanEmail = ownerEmail ? String(ownerEmail).trim().toLowerCase() : null;

    if (!roomMessages.has(cleanRoomId)) {
      roomMessages.set(cleanRoomId, []);
    }

    if (cleanEmail && userAccounts.has(cleanEmail)) {
      roomOwners.set(cleanRoomId, cleanEmail);
      const acc = userAccounts.get(cleanEmail);
      if (!Array.isArray(acc.createdRooms)) acc.createdRooms = [];
      if (!acc.createdRooms.includes(cleanRoomId)) {
        acc.createdRooms.push(cleanRoomId);
      }
      userAccounts.set(cleanEmail, acc);
    }

    saveDb();
  });

  // --- WebRTC signaling (1-на-1 или малые комнаты) ---
  socket.on('webrtc-offer', ({ roomId, sdp, isVideo, targetEmail }) => {
    if (!roomId || !sdp) return;
    const payload = { from: socket.id, roomId, sdp, isVideo: !!isVideo };
    socket.to(roomId).emit('webrtc-offer', payload);

    const cleanTarget = targetEmail ? String(targetEmail).trim().toLowerCase() : null;
    if (cleanTarget) {
      socket.to(`user:${cleanTarget}`).emit('webrtc-offer', payload);
    }
  });

  socket.on('webrtc-answer', ({ roomId, sdp }) => {
    if (!roomId || !sdp) return;
    socket.to(roomId).emit('webrtc-answer', { from: socket.id, roomId, sdp });
  });

  socket.on('webrtc-ice-candidate', ({ roomId, candidate }) => {
    if (!roomId || !candidate) return;
    socket.to(roomId).emit('webrtc-ice-candidate', { from: socket.id, roomId, candidate });
  });

  socket.on('webrtc-end-call', ({ roomId }) => {
    if (!roomId) return;
    socket.to(roomId).emit('webrtc-end-call', { from: socket.id, roomId });
  });

  // Индикатор набора сообщения
  socket.on('typing', ({ roomId, isTyping, name }) => {
    if (!roomId) return;
    socket.to(roomId).emit('typing', {
      roomId,
      isTyping: !!isTyping,
      name: name || null,
    });
  });

  // Подключение к комнате (приват или группа)
  socket.on('joinRoom', (roomId) => {
    if (!roomId) return;
    const user = users.get(socket.id) || { name: 'Anon', currentRoom: null };

    if (user.currentRoom) {
      socket.leave(user.currentRoom);
    }

    user.currentRoom = roomId;
    users.set(socket.id, user);
    socket.join(roomId);

    const history = getRoomHistory(roomId);
    socket.emit('history', { roomId, history });
  });

  // Сообщение в конкретную комнату
  socket.on('message', ({ roomId, text }) => {
    if (!roomId || !text) return;
    const user = users.get(socket.id) || { name: 'Anon', currentRoom: null };
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const msg = { from: user.name, text, time: `${hh}:${mm}`, roomId };

    const history = getRoomHistory(roomId);
    history.push(msg);
    roomMessages.set(roomId, history);
    saveDb();

    io.to(roomId).emit('message', msg);
  });

  // Поиск пользователя по нику среди онлайн
  socket.on('searchUser', (name) => {
    if (!name) return;
    const query = String(name).trim().toLowerCase();
    let found = false;
    let matchedUser = null; // { username, email }

    // 1) Сначала ищем среди текущих подключений (онлайн)
    users.forEach((u) => {
      const uname = (u.name || '').toLowerCase();
      if (!found && uname && uname.includes(query)) {
        found = true;
        matchedUser = {
          username: u.name || name,
          email: u.email || null,
        };
      }
    });

    // 2) Если не нашли онлайн, ищем среди всех зарегистрированных аккаунтов
    if (!found) {
      userAccounts.forEach((u) => {
        if (!u) return;
        const uname = (u.username || '').toLowerCase();
        const email = (u.email || '').toLowerCase();
        if (!found && ((uname && uname.includes(query)) || (email && email.includes(query)))) {
          found = true;
          matchedUser = {
            username: u.username || name,
            email: u.email || null,
          };
        }
      });
    }

    socket.emit('searchUserResult', { query: name, found, user: matchedUser });
  });

  socket.on('disconnect', () => {
    users.delete(socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Server listening on http://localhost:' + PORT);
});
