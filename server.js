const express = require('express');
const compression = require('compression');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(compression());
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use(express.json());

const YT_API_KEY = process.env.YOUTUBE_API_KEY || '';
const DATA_FILE = path.join(__dirname, 'rooms.json');

// Search Result Cache (15-minute TTL, max 100 queries)
const searchCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_ITEMS = 100;

// Auto-Cleanup config (24 hours idle empty rooms)
const ROOM_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

// Server-side Reaction Cooldown per socket (400ms)
const lastReactionAt = new Map();
const REACTION_COOLDOWN_MS = 400;

let rooms = {};
try {
  if (fs.existsSync(DATA_FILE)) {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    rooms = raw ? JSON.parse(raw) : {};
  }
} catch (err) {
  console.error('Failed to load rooms.json:', err.message);
  rooms = {};
}

let saveTimer = null;
function saveRooms() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(rooms, null, 2));
    } catch (err) {
      console.error('Failed to save rooms.json:', err.message);
    }
  }, 200);
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function ensureRoom(code, roomName = '', hostName = '') {
  if (!rooms[code]) {
    rooms[code] = {
      roomCode: code,
      roomName: (roomName || `Suite ${code}`).trim(),
      hostName: (hostName || '').trim(),
      queue: [],
      current: null,
      lastActiveAt: Date.now()
    };
    saveRooms();
  } else {
    rooms[code].lastActiveAt = Date.now();
  }
  return rooms[code];
}

function cleanupIdleRooms() {
  const now = Date.now();
  let removed = 0;
  for (const [code, room] of Object.entries(rooms)) {
    const isEmpty = !room.current && (!room.queue || room.queue.length === 0);
    const lastActive = room.lastActiveAt || 0;
    if (isEmpty && now - lastActive > ROOM_IDLE_TTL_MS) {
      delete rooms[code];
      removed++;
    }
  }
  if (removed > 0) {
    saveRooms();
    console.log(`Cleaned up ${removed} idle empty room(s).`);
  }
}
setInterval(cleanupIdleRooms, CLEANUP_INTERVAL_MS);

function startNextSong(code) {
  const room = ensureRoom(code);
  const next = room.queue.shift() || null;
  if (next) {
    next.startedAt = Date.now();
  }
  room.current = next;
  room.lastActiveAt = Date.now();
  saveRooms();
  io.to(code).emit('room-state', room);
}

app.get('/api/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  if (!YT_API_KEY) {
    return res.status(500).json({ error: 'YOUTUBE_API_KEY is not configured on the server.' });
  }

  const query = q.toLowerCase().includes('karaoke') ? q : `${q} karaoke`;
  const cacheKey = query.toLowerCase();

  const cached = searchCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
    return res.json({ items: cached.items, cached: true });
  }

  try {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=10&q=${encodeURIComponent(query)}&key=${YT_API_KEY}`;
    const response = await fetch(url);
    const data = await response.json();

    if (data.error) {
      return res.status(500).json({ error: data.error.message || 'YouTube API error.' });
    }

    const items = (data.items || []).map((item) => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      channel: item.snippet.channelTitle,
      thumbnail: item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url || ''
    }));

    if (searchCache.size >= CACHE_MAX_ITEMS) {
      const oldestKey = searchCache.keys().next().value;
      searchCache.delete(oldestKey);
    }
    searchCache.set(cacheKey, { items, ts: Date.now() });

    res.json({ items, cached: false });
  } catch (err) {
    res.status(500).json({ error: 'Failed to search YouTube.' });
  }
});

app.post('/api/create-room', (req, res) => {
  const roomName = (req.body?.roomName || '').trim().slice(0, 48);
  const hostName = (req.body?.hostName || '').trim().slice(0, 32);

  if (!roomName || !hostName) {
    return res.status(400).json({ error: 'Room name and host name are required.' });
  }

  let code = generateRoomCode();
  while (rooms[code]) code = generateRoomCode();
  rooms[code] = {
    roomCode: code,
    roomName,
    hostName,
    queue: [],
    current: null,
    lastActiveAt: Date.now()
  };
  saveRooms();
  res.json({ roomCode: code, roomName, hostName });
});

app.get('/api/room/:code', (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  if (!code || !rooms[code]) {
    return res.status(404).json({ error: 'Room not found.' });
  }
  rooms[code].lastActiveAt = Date.now();
  res.json({
    roomCode: rooms[code].roomCode || code,
    roomName: rooms[code].roomName || `Suite ${code}`
  });
});

io.on('connection', (socket) => {
  socket.on('join-room', ({ roomCode }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code) return;
    socket.join(code);
    socket.emit('room-state', ensureRoom(code));
  });

  socket.on('add-song', ({ roomCode, title, videoId, thumbnail, by }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code || !videoId) return;
    const room = ensureRoom(code);

    const song = {
      id: Date.now() + Math.floor(Math.random() * 1000),
      title: (title || 'Karaoke Track').slice(0, 140),
      videoId,
      thumbnail: thumbnail || '',
      by: (by || 'Guest').trim().slice(0, 32)
    };

    if (!room.current) {
      song.startedAt = Date.now();
      room.current = song;
    } else {
      room.queue.push(song);
    }
    room.lastActiveAt = Date.now();
    saveRooms();
    io.to(code).emit('room-state', room);
  });

  socket.on('next-song', (roomCode) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!rooms[code]) return;
    startNextSong(code);
  });

  socket.on('remove-song', ({ roomCode, songId }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!rooms[code]) return;
    rooms[code].queue = rooms[code].queue.filter((s) => s.id !== songId);
    rooms[code].lastActiveAt = Date.now();
    saveRooms();
    io.to(code).emit('room-state', rooms[code]);
  });

  socket.on('reaction', ({ roomCode, emoji }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code || !emoji) return;
    const now = Date.now();
    const last = lastReactionAt.get(socket.id) || 0;
    if (now - last < REACTION_COOLDOWN_MS) return;
    lastReactionAt.set(socket.id, now);
    io.to(code).emit('reaction', { emoji });
  });

  socket.on('disconnect', () => {
    lastReactionAt.delete(socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Encore Server running on port ${PORT}`));
