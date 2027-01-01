const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const rooms = {};
const YT_API_KEY = process.env.YOUTUBE_API_KEY || '';

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// Built-in YouTube Karaoke Search Endpoint
app.get('/api/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });

  if (!YT_API_KEY) {
    return res.status(500).json({ error: 'Wala pang YOUTUBE_API_KEY sa Render Environment.' });
  }

  try {
    const query = q.toLowerCase().includes('karaoke') ? q : `${q} karaoke`;
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=10&q=${encodeURIComponent(query)}&key=${YT_API_KEY}`;
    const response = await fetch(url);
    const data = await response.json();

    if (data.error) {
      return res.status(500).json({ error: data.error.message || 'YouTube API error' });
    }

    const items = (data.items || []).map(item => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      channel: item.snippet.channelTitle,
      thumbnail: item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url || ''
    }));
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: 'Failed to search YouTube.' });
  }
});

// Create Room helper
app.post('/api/create-room', (req, res) => {
  let code = generateRoomCode();
  while (rooms[code]) code = generateRoomCode();
  rooms[code] = { queue: [], current: null };
  res.json({ roomCode: code });
});

io.on('connection', (socket) => {
  socket.on('join-room', (roomCode) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code) return;
    socket.join(code);
    if (!rooms[code]) {
      rooms[code] = { queue: [], current: null };
    }
    socket.emit('room-state', rooms[code]);
  });

  socket.on('add-song', ({ roomCode, title, videoId, thumbnail, by }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code || !videoId) return;
    if (!rooms[code]) rooms[code] = { queue: [], current: null };

    const song = {
      id: Date.now() + Math.floor(Math.random() * 1000),
      title: title || 'Karaoke Song',
      videoId,
      thumbnail: thumbnail || '',
      by: by || 'Guest'
    };

    if (!rooms[code].current) {
      rooms[code].current = song;
    } else {
      rooms[code].queue.push(song);
    }
    io.to(code).emit('room-state', rooms[code]);
  });

  socket.on('next-song', (roomCode) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!rooms[code]) return;
    rooms[code].current = rooms[code].queue.shift() || null;
    io.to(code).emit('room-state', rooms[code]);
  });

  socket.on('remove-song', ({ roomCode, songId }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!rooms[code]) return;
    rooms[code].queue = rooms[code].queue.filter(s => s.id !== songId);
    io.to(code).emit('room-state', rooms[code]);
  });
  socket.on('reaction', ({ roomCode, emoji }) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code || !emoji) return;
    io.to(code).emit('reaction', { emoji });
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Karaoke Server running on port ${PORT}`));
