const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};

function extractYouTubeId(url) {
  const regExp = /(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/;
  const match = url.match(regExp);
  return match ? match[1] : (url.length === 11 ? url : null);
}

io.on('connection', (socket) => {
  socket.on('join-room', (roomCode) => {
    const code = roomCode.toUpperCase().trim();
    socket.join(code);
    if (!rooms[code]) {
      rooms[code] = { queue: [], current: null };
    }
    socket.emit('room-state', rooms[code]);
  });

  socket.on('add-song', ({ roomCode, title, url, by }) => {
    const code = roomCode.toUpperCase().trim();
    const videoId = extractYouTubeId(url);
    if (!videoId) return socket.emit('error-msg', 'Invalid YouTube link!');

    if (!rooms[code]) rooms[code] = { queue: [], current: null };

    const song = {
      id: Date.now(),
      title: title || 'Karaoke Song',
      videoId,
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
    const code = roomCode.toUpperCase().trim();
    if (!rooms[code]) return;
    rooms[code].current = rooms[code].queue.shift() || null;
    io.to(code).emit('room-state', rooms[code]);
  });

  socket.on('remove-song', ({ roomCode, songId }) => {
    const code = roomCode.toUpperCase().trim();
    if (!rooms[code]) return;
    rooms[code].queue = rooms[code].queue.filter(s => s.id !== songId);
    io.to(code).emit('room-state', rooms[code]);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));