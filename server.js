const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// Store rooms: roomId -> Set of WebSocket clients
const rooms = new Map();

wss.on('connection', (ws) => {
    ws.roomId = null;

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            const { type, roomId } = data;

            if (type === 'join') {
                if (ws.roomId) return; // Client is already in a room
                
                if (!rooms.has(roomId)) {
                    rooms.set(roomId, new Set());
                }
                const room = rooms.get(roomId);
                
                if (room.size >= 2) {
                    ws.send(JSON.stringify({ type: 'error', message: 'Room is full! Only 2 users allowed.' }));
                    return;
                }
                
                room.add(ws);
                ws.roomId = roomId;
                
                if (room.size === 1) {
                    ws.send(JSON.stringify({ type: 'room_joined', role: 'initiator' }));
                } else if (room.size === 2) {
                    ws.send(JSON.stringify({ type: 'room_joined', role: 'responder' }));
                    // Notify the initiator that the responder has joined so they can create an offer
                    const clients = Array.from(room);
                    const otherPeer = clients.find(client => client !== ws);
                    if (otherPeer) {
                        otherPeer.send(JSON.stringify({ type: 'peer_joined' }));
                    }
                }
            } else if (['offer', 'answer', 'candidate'].includes(type)) {
                // Forward signaling messaging to the peer in the same room
                if (!ws.roomId) return;
                const room = rooms.get(ws.roomId);
                if (room) {
                    for (const client of room) {
                        if (client !== ws && client.readyState === WebSocket.OPEN) {
                            client.send(JSON.stringify(data));
                        }
                    }
                }
            }
        } catch (error) {
            console.error('WebSocket parsing error:', error);
        }
    });

    ws.on('close', () => {
        if (ws.roomId) {
            const room = rooms.get(ws.roomId);
            if (room) {
                room.delete(ws);
                // Notify the remaining peer that the connection was lost
                for (const client of room) {
                    if (client.readyState === WebSocket.OPEN) {
                        client.send(JSON.stringify({ type: 'peer_left' }));
                    }
                }
                if (room.size === 0) {
                    rooms.delete(ws.roomId);
                }
            }
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running securely on http://localhost:${PORT}`);
});
