import { WebSocketServer, WebSocket } from 'ws';
import { RoomError, normalizeRoomCode } from '../domain/Room.js';

export class WsHub {
  #wss;
  #roomStore;
  #config;
  #roomSockets = new Map(); // roomCode -> Set<WebSocket>
  #heartbeatTimer = null;

  constructor({ roomStore, config }) {
    this.#roomStore = roomStore;
    this.#config = config;
    this.#wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: config.maxPayloadBytes
    });

    this.#wss.on('connection', (ws, _req, { room, token }) => {
      this.#handleConnection(ws, room, token);
    });

    this.#heartbeatTimer = setInterval(() => {
      this.#runHeartbeat();
    }, config.heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const match = url.pathname.match(/^\/ws\/rooms\/([^/]+)$/);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const code = normalizeRoomCode(match[1]);
    const token = url.searchParams.get('token') || '';
    const room = this.#roomStore.get(code);

    if (!room) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const side = room.sideForToken(token);
    if (!side) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      this.#wss.emit('connection', ws, req, { room, token });
    });
  }

  #handleConnection(ws, room, token) {
    ws.isAlive = true;
    ws.roomCode = room.code;
    ws.playerToken = token;
    ws.rateWindowStart = Date.now();
    ws.rateCount = 0;

    let set = this.#roomSockets.get(room.code);
    if (!set) {
      set = new Set();
      this.#roomSockets.set(room.code, set);
    }

    // Replace any existing socket for the same player token (reconnect)
    for (const existing of set) {
      if (existing.playerToken === token && existing !== ws) {
        set.delete(existing);
        try {
          existing.close(4001, 'Replaced by new connection');
        } catch {
          existing.terminate();
        }
      }
    }

    set.add(ws);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data) => {
      this.#handleMessage(ws, data);
    });

    ws.on('close', () => {
      const sockets = this.#roomSockets.get(ws.roomCode);
      if (sockets) {
        sockets.delete(ws);
        if (sockets.size === 0) {
          this.#roomSockets.delete(ws.roomCode);
        }
      }
    });

    ws.on('error', () => {
      // Errors are followed by 'close'
    });

    // Send initial room state snapshot immediately
    const side = room.sideForToken(token);
    this.#send(ws, {
      type: 'room_state',
      room: room.toPublicJSON(side)
    });
  }

  #handleMessage(ws, rawData) {
    const now = Date.now();
    if (now - ws.rateWindowStart >= this.#config.wsRateLimitWindowMs) {
      ws.rateWindowStart = now;
      ws.rateCount = 0;
    }
    ws.rateCount += 1;
    if (ws.rateCount > this.#config.wsRateLimitMaxMessages) {
      this.#send(ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Gửi quá nhiều yêu cầu, vui lòng chậm lại.'
      });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawData.toString('utf8'));
    } catch {
      this.#send(ws, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'Dữ liệu WebSocket không hợp lệ.'
      });
      return;
    }

    const room = this.#roomStore.get(ws.roomCode);
    if (!room) {
      this.#send(ws, {
        type: 'error',
        code: 'ROOM_NOT_FOUND',
        message: 'Phòng không còn tồn tại.'
      });
      ws.close(4004, 'Room closed');
      return;
    }

    try {
      switch (msg.type) {
        case 'ping': {
          this.#send(ws, { type: 'pong', serverTimeMs: now });
          break;
        }

        case 'move': {
          const result = room.makeMove(ws.playerToken, msg.uci, now);
          this.broadcastRoomState(room, 'move_made', { move: result.move });
          if (result.outcome) {
            this.broadcastRoomState(room, 'game_over', { outcome: result.outcome });
          }
          break;
        }

        case 'resign': {
          const outcome = room.resign(ws.playerToken, now);
          this.broadcastRoomState(room, 'game_over', { outcome });
          break;
        }

        case 'rematch': {
          const result = room.handleRematch(
            ws.playerToken,
            { action: msg.action, swapSides: msg.swapSides },
            now
          );
          this.broadcastRoomState(room, 'rematch_updated', { rematch: result });
          break;
        }

        case 'chat': {
          const chatMessage = room.addChatMessage(ws.playerToken, msg.text, now);
          this.broadcastToRoom(room.code, {
            type: 'chat_message',
            message: chatMessage
          });
          break;
        }

        default: {
          this.#send(ws, {
            type: 'error',
            code: 'UNKNOWN_MESSAGE_TYPE',
            message: 'Loại thông điệp không được hỗ trợ.'
          });
        }
      }
    } catch (err) {
      if (err instanceof RoomError) {
        this.#send(ws, {
          type: 'error',
          code: err.code,
          message: err.message
        });
      } else {
        this.#send(ws, {
          type: 'error',
          code: 'INTERNAL_ERROR',
          message: 'Lỗi xử lý máy chủ.'
        });
      }
    }
  }

  broadcastRoomState(room, eventType = 'room_state', extra = {}) {
    const sockets = this.#roomSockets.get(room.code);
    if (!sockets || sockets.size === 0) return;

    const now = Date.now();
    for (const ws of sockets) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const side = room.sideForToken(ws.playerToken);
      this.#send(ws, {
        type: eventType,
        ...extra,
        room: room.toPublicJSON(side, now)
      });
    }
  }

  broadcastToRoom(roomCode, payload) {
    const sockets = this.#roomSockets.get(roomCode);
    if (!sockets || sockets.size === 0) return;
    const serialized = JSON.stringify(payload);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  closeRoom(roomCode, reason = 'Room expired') {
    const sockets = this.#roomSockets.get(roomCode);
    if (!sockets) return;
    for (const ws of sockets) {
      try {
        ws.close(4000, reason);
      } catch {
        ws.terminate();
      }
    }
    this.#roomSockets.delete(roomCode);
  }

  #send(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  #runHeartbeat() {
    for (const sockets of this.#roomSockets.values()) {
      for (const ws of sockets) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }
    }
  }

  close() {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    for (const sockets of this.#roomSockets.values()) {
      for (const ws of sockets) {
        try {
          ws.close(1001, 'Server shutting down');
        } catch {
          ws.terminate();
        }
      }
    }
    this.#roomSockets.clear();
    this.#wss.close();
  }
}
