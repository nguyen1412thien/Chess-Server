import { Room, RoomError, generateRoomCode, normalizeRoomCode } from '../domain/Room.js';

const ALLOWED_GAME_TIMES = new Set([0, 180, 300, 600, 900, 1800]);
const ALLOWED_MOVE_TIMEOUTS = new Set([0, 15, 30, 60, 90, 120]);

export class Router {
  #roomStore;
  #wsHub;
  #config;
  #rateMap = new Map();
  #startedAtMs = Date.now();

  constructor({ roomStore, wsHub, config }) {
    this.#roomStore = roomStore;
    this.#wsHub = wsHub;
    this.#config = config;
  }

  async handle(req, res) {
    this.#setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const clientIp = this.#getClientIp(req);
    if (!this.#checkRateLimit(clientIp)) {
      this.#sendJson(res, 429, {
        error: 'RATE_LIMITED',
        message: 'Quá nhiều yêu cầu từ IP này. Vui lòng thử lại sau.'
      });
      return;
    }

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      this.#sendJson(res, 400, { error: 'BAD_REQUEST', message: 'URL không hợp lệ.' });
      return;
    }

    const { pathname } = url;
    const method = req.method || 'GET';

    try {
      // GET /health
      if (method === 'GET' && pathname === '/health') {
        const mem = process.memoryUsage();
        this.#sendJson(res, 200, {
          ok: true,
          status: 'ok',
          rooms: this.#roomStore.size(),
          uptimeSeconds: Math.floor((Date.now() - this.#startedAtMs) / 1000),
          memoryMB: Math.round((mem.rss / (1024 * 1024)) * 10) / 10
        });
        return;
      }

      // POST /api/rooms
      if (method === 'POST' && pathname === '/api/rooms') {
        if (this.#roomStore.size() >= this.#config.maxRooms) {
          throw new RoomError('SERVER_FULL', 'Máy chủ đang đầy phòng, vui lòng thử lại sau.', 503);
        }

        const body = await this.#readJsonBody(req);
        const gameTimeSeconds = this.#parseAllowedOption(
          body.gameTimeSeconds,
          ALLOWED_GAME_TIMES,
          this.#config.initialClockSeconds ?? 600,
          'Tổng thời gian mỗi bên không hợp lệ.'
        );
        const moveTimeoutSeconds = this.#parseAllowedOption(
          body.moveTimeoutSeconds,
          ALLOWED_MOVE_TIMEOUTS,
          60,
          'Thời gian mỗi nước không hợp lệ.'
        );

        let code = generateRoomCode();
        let attempts = 0;
        while (this.#roomStore.has(code) && attempts < 10) {
          code = generateRoomCode();
          attempts += 1;
        }
        if (this.#roomStore.has(code)) {
          throw new RoomError('CODE_GENERATION_FAILED', 'Không thể tạo mã phòng mới.', 500);
        }

        const hostSide = body.hostSide;
        const resolvedHostSide = hostSide === 'random'
          ? (Math.random() < 0.5 ? 'white' : 'black')
          : (hostSide === 'black' ? 'black' : 'white');

        const room = new Room({
          code,
          hostName: body.playerName,
          hostSide: resolvedHostSide,
          gameTimeSeconds,
          moveTimeoutSeconds,
          maxChatMessages: this.#config.maxChatMessages,
          countdownDurationMs: this.#config.countdownDurationMs
        });
        this.#roomStore.set(code, room);

        const hostToken = resolvedHostSide === 'white' ? room.whiteToken : room.blackToken;
        this.#sendJson(res, 201, {
          ...room.toPublicJSON(resolvedHostSide),
          playerToken: hostToken,
          localSide: resolvedHostSide
        });
        return;
      }

      // Room-scoped routes: /api/rooms/:code[/action]
      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(join|moves|resign|rematch|chat))?$/);
      if (roomMatch) {
        const code = normalizeRoomCode(roomMatch[1]);
        const action = roomMatch[2] || null;
        const room = this.#roomStore.get(code);

        if (!room) {
          throw new RoomError('ROOM_NOT_FOUND', 'Không tìm thấy phòng với mã này.', 404);
        }

        // Sync lazy countdown & timeout before reading or mutating
        if (room.syncCountdown()) {
          this.#wsHub.broadcastRoomState(room, 'countdown_finished');
        }
        if (room.checkTimeout()) {
          this.#wsHub.broadcastRoomState(room, 'game_over', { outcome: room.outcome });
        }

        // GET /api/rooms/:code
        if (method === 'GET' && !action) {
          const token = this.#extractToken(req, url, null);
          const side = room.sideForToken(token);
          this.#sendJson(res, 200, room.toPublicJSON(side));
          return;
        }

        // POST /api/rooms/:code/join
        if (method === 'POST' && action === 'join') {
          const body = await this.#readJsonBody(req);
          const { side, token } = room.join(body.playerName);
          this.#wsHub.broadcastRoomState(room, 'player_joined', {
            joinedSide: side,
            playerName: room.nameForSide(side)
          });
          this.#sendJson(res, 200, {
            ...room.toPublicJSON(side),
            playerToken: token,
            localSide: side
          });
          return;
        }

        // POST /api/rooms/:code/moves
        if (method === 'POST' && action === 'moves') {
          const body = await this.#readJsonBody(req);
          const token = this.#extractToken(req, url, body);
          const result = room.makeMove(token, body.uci);
          this.#wsHub.broadcastRoomState(room, 'move_made', { move: result.move });
          if (result.outcome) {
            this.#wsHub.broadcastRoomState(room, 'game_over', { outcome: result.outcome });
          }
          const side = room.sideForToken(token);
          this.#sendJson(res, 200, {
            move: result.move,
            room: room.toPublicJSON(side)
          });
          return;
        }

        // POST /api/rooms/:code/resign
        if (method === 'POST' && action === 'resign') {
          const body = await this.#readJsonBody(req);
          const token = this.#extractToken(req, url, body);
          const outcome = room.resign(token);
          this.#wsHub.broadcastRoomState(room, 'game_over', { outcome });
          const side = room.sideForToken(token);
          this.#sendJson(res, 200, room.toPublicJSON(side));
          return;
        }

        // POST /api/rooms/:code/rematch
        if (method === 'POST' && action === 'rematch') {
          const body = await this.#readJsonBody(req);
          const token = this.#extractToken(req, url, body);
          const result = room.handleRematch(token, {
            action: body.action || 'offer',
            swapSides: body.swapSides
          });
          this.#wsHub.broadcastRoomState(room, 'rematch_updated', { rematch: result });
          const side = room.sideForToken(token);
          this.#sendJson(res, 200, {
            rematch: result,
            room: room.toPublicJSON(side)
          });
          return;
        }

        // POST /api/rooms/:code/chat
        if (method === 'POST' && action === 'chat') {
          const body = await this.#readJsonBody(req);
          const token = this.#extractToken(req, url, body);
          const chatMessage = room.addChatMessage(token, body.text);
          this.#wsHub.broadcastToRoom(room.code, {
            type: 'chat_message',
            message: chatMessage
          });
          this.#sendJson(res, 201, chatMessage);
          return;
        }
      }

      this.#sendJson(res, 404, { error: 'NOT_FOUND', message: 'Endpoint không tồn tại.' });
    } catch (err) {
      if (err instanceof RoomError) {
        this.#sendJson(res, err.statusCode, { error: err.code, message: err.message });
      } else {
        this.#sendJson(res, 500, { error: 'INTERNAL_ERROR', message: 'Lỗi máy chủ nội bộ.' });
      }
    }
  }

  cleanupRateLimits(now = Date.now()) {
    for (const [ip, entry] of this.#rateMap.entries()) {
      if (now - entry.windowStart >= this.#config.rateLimitWindowMs) {
        this.#rateMap.delete(ip);
      }
    }
  }

  #parseAllowedOption(raw, allowedSet, defaultValue, errorMessage) {
    if (raw === undefined || raw === null) {
      return defaultValue;
    }
    const num = Number(raw);
    if (!Number.isInteger(num) || !allowedSet.has(num)) {
      throw new RoomError('INVALID_TIME_CONTROL', errorMessage, 400);
    }
    return num;
  }

  #checkRateLimit(ip) {
    const now = Date.now();
    let entry = this.#rateMap.get(ip);
    if (!entry || now - entry.windowStart >= this.#config.rateLimitWindowMs) {
      entry = { windowStart: now, count: 0 };
      this.#rateMap.set(ip, entry);
    }
    entry.count += 1;
    return entry.count <= this.#config.rateLimitMaxRequests;
  }

  #getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  #extractToken(req, url, body) {
    if (body && typeof body.token === 'string' && body.token.length > 0) {
      return body.token;
    }
    const headerToken = req.headers['x-player-token'];
    if (typeof headerToken === 'string' && headerToken.length > 0) {
      return headerToken;
    }
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return auth.slice(7).trim();
    }
    return url.searchParams.get('token') || '';
  }

  #readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      const chunks = [];

      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > this.#config.maxPayloadBytes) {
          reject(new RoomError('PAYLOAD_TOO_LARGE', 'Dữ liệu gửi lên vượt quá giới hạn cho phép.', 413));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch {
          reject(new RoomError('INVALID_JSON', 'JSON body không hợp lệ.', 400));
        }
      });

      req.on('error', () => {
        reject(new RoomError('READ_ERROR', 'Không thể đọc dữ liệu yêu cầu.', 400));
      });
    });
  }

  #setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Player-Token');
  }

  #sendJson(res, statusCode, data) {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
  }
}
