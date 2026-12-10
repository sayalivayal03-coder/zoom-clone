const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const srv = http.createServer(app);
const io = new Server(srv);
app.use(express.static('public'));

io.on('connection', s => {
  s.on('join', ({ room, name }) => {
    s.room = String(room).slice(0, 50);
    s.name = String(name).slice(0, 40);
    const peers = [...(io.sockets.adapter.rooms.get(s.room) || [])]
      .map(id => ({ id, name: io.sockets.sockets.get(id).name }));
    s.join(s.room);
    s.emit('peers', peers);
  });
  s.on('signal', ({ to, data }) => io.to(to).emit('signal', { from: s.id, name: s.name, data }));
  s.on('chat', m => s.room && io.to(s.room).emit('chat', { name: s.name, m: String(m).slice(0, 500) }));
  s.on('disconnect', () => s.room && s.to(s.room).emit('left', s.id));
});

srv.listen(process.env.PORT || 3000, () => console.log('Running'));
