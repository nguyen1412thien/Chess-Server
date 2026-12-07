import crypto from 'node:crypto';
import { Chess } from 'chess.js';

// Exclude visually ambiguous characters: 0, O, 1, I
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const MAX_NAME_LENGTH = 32;
const MAX_CHAT_TEXT_LENGTH = 500;

export function generateRoomCode() {
  const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function sanitizePlayerName(raw, fallback = 'Kỳ thủ') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, MAX_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : fallback;
}

function createToken() {
  return crypto.randomBytes(16).toString('hex');
}

export class RoomError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'RoomError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class Room {
  constructor({
    code,
    hostName,
    whiteName,
    hostSide = 'white',
    gameTimeSeconds,
    moveTimeoutSeconds = 60,
    initialClockSeconds = 600,
    maxChatMessages = 100,
    countdownDurationMs = 5000,
    now = Date.now()
  }) {
    this.id = crypto.randomUUID();
    this.code = code;
    this.hostSide = hostSide === 'black' ? 'black' : 'white';
    const resolvedHostName = hostName ?? whiteName;
    if (this.hostSide === 'white') {
      this.whiteName = sanitizePlayerName(resolvedHostName, 'Kỳ thủ Trắng');
      this.whiteToken = createToken();
      this.blackName = null;
      this.blackToken = null;
    } else {
      this.whiteName = null;
      this.whiteToken = null;
      this.blackName = sanitizePlayerName(resolvedHostName, 'Kỳ thủ Đen');
      this.blackToken = createToken();
    }

    const resolvedGameTime = gameTimeSeconds ?? initialClockSeconds ?? 600;
    this.gameTimeSeconds = resolvedGameTime;
    this.moveTimeoutSeconds = moveTimeoutSeconds;
    this.initialClockMs = resolvedGameTime * 1000;
    this.moveTimeoutMs = moveTimeoutSeconds * 1000;
    this.whiteRemainingMs = this.initialClockMs;
    this.blackRemainingMs = this.initialClockMs;
    this.turnStartedAtMs = null;
    this.countdownDurationMs = Math.max(0, Number(countdownDurationMs) || 0);
    this.countdownEndsAtMs = null;

    this.maxChatMessages = maxChatMessages;
    this.chess = new Chess();
    this.moves = [];
    this.outcome = null; // null while ongoing/waiting, or { type, winner }
    this.rematchOffer = null; // null or { id, fromSide, swapSides }
    this.chat = [];

    this.createdAtMs = now;
    this.lastActivityAtMs = now;
  }

  get turn() {
    return this.chess.turn() === 'w' ? 'white' : 'black';
  }

  get status() {
    if (this.outcome) return 'finished';
    if (!this.whiteName || !this.blackName) return 'waiting';
    if (this.countdownEndsAtMs !== null) return 'countdown';
    return 'playing';
  }

  startMatchOrCountdown(now = Date.now()) {
    if (this.countdownDurationMs > 0) {
      this.countdownEndsAtMs = now + this.countdownDurationMs;
      this.turnStartedAtMs = null;
    } else {
      this.countdownEndsAtMs = null;
      this.turnStartedAtMs = now;
    }
  }

  syncCountdown(now = Date.now()) {
    if (this.countdownEndsAtMs !== null && now >= this.countdownEndsAtMs) {
      const startedAt = this.countdownEndsAtMs;
      this.countdownEndsAtMs = null;
      if (!this.outcome && this.whiteName && this.blackName) {
        this.turnStartedAtMs = startedAt;
      }
      return true;
    }
    return false;
  }

  sideForToken(token) {
    if (!token) return null;
    if (token === this.whiteToken) return 'white';
    if (token === this.blackToken) return 'black';
    return null;
  }

  nameForSide(side) {
    return side === 'white' ? (this.whiteName ?? 'Đối thủ') : (this.blackName ?? 'Đối thủ');
  }

  join(playerName, now = Date.now()) {
    if (this.whiteName !== null && this.blackName !== null) {
      throw new RoomError('ROOM_FULL', 'Phòng đã đủ 2 người chơi.', 409);
    }
    let joinedSide;
    let joinedToken;
    if (this.whiteName === null) {
      this.whiteName = sanitizePlayerName(playerName, 'Kỳ thủ Trắng');
      this.whiteToken = createToken();
      joinedSide = 'white';
      joinedToken = this.whiteToken;
    } else {
      this.blackName = sanitizePlayerName(playerName, 'Kỳ thủ Đen');
      this.blackToken = createToken();
      joinedSide = 'black';
      joinedToken = this.blackToken;
    }
    this.startMatchOrCountdown(now);
    this.lastActivityAtMs = now;
    return {
      side: joinedSide,
      token: joinedToken
    };
  }

  /**
   * Lazy timestamp-based clock calculation.
   * Avoids per-room intervals; only deducts elapsed time on turn transitions or sweep checks.
   */
  getClockSnapshot(now = Date.now()) {
    let whiteMs = this.whiteRemainingMs;
    let blackMs = this.blackRemainingMs;
    const isPlaying = this.status === 'playing' && this.turnStartedAtMs !== null;
    const elapsed = isPlaying ? Math.max(0, now - this.turnStartedAtMs) : 0;

    if (this.gameTimeSeconds > 0 && isPlaying) {
      if (this.turn === 'white') {
        whiteMs = Math.max(0, whiteMs - elapsed);
      } else {
        blackMs = Math.max(0, blackMs - elapsed);
      }
    }

    let moveRemainingSeconds = null;
    if (this.moveTimeoutSeconds > 0) {
      moveRemainingSeconds = isPlaying
        ? Math.ceil(Math.max(0, this.moveTimeoutMs - elapsed) / 1000)
        : this.moveTimeoutSeconds;
    }

    return {
      whiteMs,
      blackMs,
      whiteRemainingSeconds: this.gameTimeSeconds === 0 ? null : Math.ceil(whiteMs / 1000),
      blackRemainingSeconds: this.gameTimeSeconds === 0 ? null : Math.ceil(blackMs / 1000),
      moveRemainingSeconds
    };
  }

  /**
   * Checks whether the active player's per-move or total clock has reached 0.
   * Returns true if the game just ended due to timeout.
   */
  checkTimeout(now = Date.now()) {
    this.syncCountdown(now);
    if (this.status !== 'playing' || this.turnStartedAtMs === null) {
      return false;
    }

    const elapsed = Math.max(0, now - this.turnStartedAtMs);
    const activeTurn = this.turn;
    const winner = activeTurn === 'white' ? 'black' : 'white';

    if (this.moveTimeoutSeconds > 0 && elapsed >= this.moveTimeoutMs) {
      if (this.gameTimeSeconds > 0) {
        if (activeTurn === 'white') {
          this.whiteRemainingMs = Math.max(0, this.whiteRemainingMs - elapsed);
        } else {
          this.blackRemainingMs = Math.max(0, this.blackRemainingMs - elapsed);
        }
      }
      this.turnStartedAtMs = null;
      this.outcome = { type: 'timeout', winner };
      this.lastActivityAtMs = now;
      return true;
    }

    if (this.gameTimeSeconds > 0) {
      if (activeTurn === 'white' && this.whiteRemainingMs - elapsed <= 0) {
        this.whiteRemainingMs = 0;
        this.turnStartedAtMs = null;
        this.outcome = { type: 'timeout', winner: 'black' };
        this.lastActivityAtMs = now;
        return true;
      }
      if (activeTurn === 'black' && this.blackRemainingMs - elapsed <= 0) {
        this.blackRemainingMs = 0;
        this.turnStartedAtMs = null;
        this.outcome = { type: 'timeout', winner: 'white' };
        this.lastActivityAtMs = now;
        return true;
      }
    }

    return false;
  }

  makeMove(token, uciRaw, now = Date.now()) {
    const side = this.sideForToken(token);
    if (!side) {
      throw new RoomError('UNAUTHORIZED', 'Token người chơi không hợp lệ.', 403);
    }
    this.syncCountdown(now);
    if (!this.whiteName || !this.blackName) {
      throw new RoomError('WAITING_OPPONENT', 'Đang chờ đối thủ vào phòng.', 409);
    }
    if (this.countdownEndsAtMs !== null && now < this.countdownEndsAtMs) {
      throw new RoomError('COUNTDOWN_ACTIVE', 'Trận đấu sắp bắt đầu, vui lòng chờ hết đếm ngược.', 409);
    }
    if (this.outcome) {
      throw new RoomError('GAME_OVER', 'Ván đấu đã kết thúc.', 409);
    }

    // Check timeout before applying the move
    if (this.checkTimeout(now)) {
      throw new RoomError('TIMEOUT', 'Đã hết thời gian thi đấu.', 409);
    }

    if (side !== this.turn) {
      throw new RoomError('NOT_YOUR_TURN', 'Chưa đến lượt của bạn.', 409);
    }

    const uci = String(uciRaw ?? '').trim().toLowerCase();
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
      throw new RoomError('INVALID_MOVE_FORMAT', 'Định dạng nước đi UCI không hợp lệ.', 400);
    }

    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length === 5 ? uci[4] : undefined;

    let applied;
    try {
      applied = this.chess.move({ from, to, promotion });
    } catch {
      applied = null;
    }

    if (!applied) {
      throw new RoomError('ILLEGAL_MOVE', 'Nước đi không hợp lệ theo luật cờ vua.', 400);
    }

    // Commit elapsed clock for the player who just moved
    if (this.gameTimeSeconds > 0 && this.turnStartedAtMs !== null) {
      const elapsed = Math.max(0, now - this.turnStartedAtMs);
      if (side === 'white') {
        this.whiteRemainingMs = Math.max(0, this.whiteRemainingMs - elapsed);
      } else {
        this.blackRemainingMs = Math.max(0, this.blackRemainingMs - elapsed);
      }
    }

    const moveRecord = {
      uci,
      san: applied.san,
      by: side,
      fen: this.chess.fen(),
      timestampMs: now
    };
    this.moves.push(moveRecord);
    this.lastActivityAtMs = now;

    // Evaluate FIDE game-over conditions
    if (this.chess.isCheckmate()) {
      this.outcome = { type: 'checkmate', winner: side };
      this.turnStartedAtMs = null;
    } else if (this.chess.isStalemate()) {
      this.outcome = { type: 'stalemate', winner: null };
      this.turnStartedAtMs = null;
    } else if (this.chess.isThreefoldRepetition()) {
      this.outcome = { type: 'threefoldRepetition', winner: null };
      this.turnStartedAtMs = null;
    } else if (this.chess.isInsufficientMaterial()) {
      this.outcome = { type: 'insufficientMaterial', winner: null };
      this.turnStartedAtMs = null;
    } else if (this.chess.isDraw()) {
      this.outcome = { type: 'fiftyMoveRule', winner: null };
      this.turnStartedAtMs = null;
    } else {
      this.turnStartedAtMs = now;
    }

    return {
      move: moveRecord,
      outcome: this.outcome
    };
  }

  resign(token, now = Date.now()) {
    const side = this.sideForToken(token);
    if (!side) {
      throw new RoomError('UNAUTHORIZED', 'Token người chơi không hợp lệ.', 403);
    }
    if (!this.blackName) {
      throw new RoomError('WAITING_OPPONENT', 'Chưa đủ người chơi để xin thua.', 409);
    }
    if (this.outcome) {
      throw new RoomError('GAME_OVER', 'Ván đấu đã kết thúc.', 409);
    }

    // Freeze remaining clock at resignation
    if (this.turnStartedAtMs !== null) {
      if (this.gameTimeSeconds > 0) {
        const elapsed = Math.max(0, now - this.turnStartedAtMs);
        if (this.turn === 'white') {
          this.whiteRemainingMs = Math.max(0, this.whiteRemainingMs - elapsed);
        } else {
          this.blackRemainingMs = Math.max(0, this.blackRemainingMs - elapsed);
        }
      }
      this.turnStartedAtMs = null;
    }

    const winner = side === 'white' ? 'black' : 'white';
    this.outcome = { type: 'resignation', winner };
    this.lastActivityAtMs = now;
    return this.outcome;
  }

  handleRematch(token, { action, swapSides = false } = {}, now = Date.now()) {
    const side = this.sideForToken(token);
    if (!side) {
      throw new RoomError('UNAUTHORIZED', 'Token người chơi không hợp lệ.', 403);
    }
    if (!this.outcome) {
      throw new RoomError('GAME_NOT_OVER', 'Chỉ có thể đấu lại sau khi ván đấu kết thúc.', 409);
    }
    if (!this.blackName) {
      throw new RoomError('WAITING_OPPONENT', 'Thiếu đối thủ để đấu lại.', 409);
    }

    this.lastActivityAtMs = now;

    if (action === 'offer') {
      this.rematchOffer = {
        id: crypto.randomUUID(),
        fromSide: side,
        swapSides: Boolean(swapSides)
      };
      return { status: 'offered', rematchOffer: this.rematchOffer, restarted: false };
    }

    if (action === 'decline') {
      this.rematchOffer = null;
      return { status: 'declined', rematchOffer: null, restarted: false };
    }

    if (action === 'accept') {
      if (!this.rematchOffer) {
        throw new RoomError('NO_REMATCH_OFFER', 'Không có lời mời đấu lại.', 409);
      }
      if (this.rematchOffer.fromSide === side) {
        throw new RoomError('CANNOT_ACCEPT_OWN_OFFER', 'Không thể tự chấp nhận lời mời của chính mình.', 409);
      }

      const shouldSwap = this.rematchOffer.swapSides;
      if (shouldSwap) {
        [this.whiteName, this.blackName] = [this.blackName, this.whiteName];
        [this.whiteToken, this.blackToken] = [this.blackToken, this.whiteToken];
      }

      this.chess.reset();
      this.moves = [];
      this.outcome = null;
      this.rematchOffer = null;
      this.whiteRemainingMs = this.initialClockMs;
      this.blackRemainingMs = this.initialClockMs;
      this.startMatchOrCountdown(now);

      return { status: 'accepted', rematchOffer: null, restarted: true, swapped: shouldSwap };
    }

    throw new RoomError('INVALID_REMATCH_ACTION', 'Hành động đấu lại không hợp lệ.', 400);
  }

  addChatMessage(token, textRaw, now = Date.now()) {
    const side = this.sideForToken(token);
    if (!side) {
      throw new RoomError('UNAUTHORIZED', 'Token người chơi không hợp lệ.', 403);
    }

    const text = String(textRaw ?? '').trim().slice(0, MAX_CHAT_TEXT_LENGTH);
    if (!text) {
      throw new RoomError('EMPTY_CHAT', 'Nội dung tin nhắn không được để trống.', 400);
    }

    const msg = {
      id: crypto.randomUUID(),
      senderSide: side,
      senderName: this.nameForSide(side),
      text,
      timestampMs: now
    };

    this.chat.push(msg);
    if (this.chat.length > this.maxChatMessages) {
      this.chat.shift();
    }
    this.lastActivityAtMs = now;
    return msg;
  }

  isExpired(now, idleTtlMs, waitingTtlMs) {
    const age = now - this.lastActivityAtMs;
    if (!this.blackName) {
      return age >= waitingTtlMs;
    }
    return age >= idleTtlMs;
  }

  toPublicJSON(forSide = null, now = Date.now()) {
    this.syncCountdown(now);
    const clock = this.getClockSnapshot(now);
    const countdownRemainingSeconds = this.countdownEndsAtMs !== null
      ? Math.max(0, Math.ceil((this.countdownEndsAtMs - now) / 1000))
      : null;
    const payload = {
      id: this.id,
      code: this.code,
      status: this.status,
      whiteName: this.whiteName,
      blackName: this.blackName,
      supportsRematch: true,
      rematchOffer: this.rematchOffer,
      fen: this.chess.fen(),
      turn: this.turn,
      inCheck: this.chess.inCheck(),
      moves: this.moves,
      outcome: this.outcome,
      gameTimeSeconds: this.gameTimeSeconds,
      moveTimeoutSeconds: this.moveTimeoutSeconds,
      whiteRemainingSeconds: clock.whiteRemainingSeconds,
      blackRemainingSeconds: clock.blackRemainingSeconds,
      moveRemainingSeconds: clock.moveRemainingSeconds,
      turnStartedAtMs: this.turnStartedAtMs,
      countdownEndsAtMs: this.countdownEndsAtMs,
      countdownRemainingSeconds,
      serverTimeMs: now,
      chat: this.chat
    };

    if (forSide) {
      payload.localSide = forSide;
    }

    return payload;
  }
}
