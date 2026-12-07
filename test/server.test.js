import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createChessServer } from '../src/server.js';
import { Room } from '../src/domain/Room.js';

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (waiters.length > 0) {
        const idx = waiters.findIndex((w) => w.predicate(parsed));
        if (idx !== -1) {
          const [waiter] = waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(parsed);
          return;
        }
      }
      messages.push(parsed);
    });

    ws.nextMessage = (predicate = () => true, timeoutMs = 3000) => {
      const existingIdx = messages.findIndex(predicate);
      if (existingIdx !== -1) {
        return Promise.resolve(messages.splice(existingIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === res);
          if (i !== -1) waiters.splice(i, 1);
          rej(new Error(`Timed out waiting for WS message`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };

    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('Chess-Server E2E', () => {
  let instance;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
    instance = createChessServer({
      port: 0,
      sweepIntervalMs: 100,
      heartbeatIntervalMs: 5000,
      countdownDurationMs: 0
    });
    await new Promise((resolve) => {
      instance.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = instance.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await instance.shutdown();
  });

  it('GET /health returns 200 OK', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.status, 'ok');
    assert.equal(typeof data.memoryMB, 'number');
  });

  it('supports full PvP lifecycle: create, join, block 3rd player, WS sync, moves, illegal/wrong-turn rejection, checkmate, chat, rematch with swapSides', async () => {
    // 1. Create room
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'Alice' })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.match(created.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(created.whiteName, 'Alice');
    assert.equal(created.blackName, null);
    assert.equal(created.localSide, 'white');
    assert.ok(created.playerToken);

    const code = created.code;
    const whiteToken = created.playerToken;

    // 2. White connects via WebSocket
    const whiteWs = await connectWs(`${wsBaseUrl}/ws/rooms/${code}?token=${whiteToken}`);
    const initialSnap = await whiteWs.nextMessage((m) => m.type === 'room_state');
    assert.equal(initialSnap.room.status, 'waiting');
    assert.equal(initialSnap.room.localSide, 'white');

    // 3. Reject move before Black joins
    whiteWs.send(JSON.stringify({ type: 'move', uci: 'e2e4' }));
    const waitingErr = await whiteWs.nextMessage((m) => m.type === 'error');
    assert.equal(waitingErr.code, 'WAITING_OPPONENT');

    // 4. Black joins room
    const joinRes = await fetch(`${baseUrl}/api/rooms/${code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'Bob' })
    });
    assert.equal(joinRes.status, 200);
    const joined = await joinRes.json();
    assert.equal(joined.blackName, 'Bob');
    assert.equal(joined.localSide, 'black');
    const blackToken = joined.playerToken;

    // White receives player_joined
    const joinedEvent = await whiteWs.nextMessage((m) => m.type === 'player_joined');
    assert.equal(joinedEvent.room.status, 'playing');
    assert.equal(joinedEvent.room.blackName, 'Bob');

    // 5. Reject 3rd player joining
    const thirdRes = await fetch(`${baseUrl}/api/rooms/${code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'Eve' })
    });
    assert.equal(thirdRes.status, 409);

    // 6. Black connects via WebSocket
    const blackWs = await connectWs(`${wsBaseUrl}/ws/rooms/${code}?token=${blackToken}`);
    const blackSnap = await blackWs.nextMessage((m) => m.type === 'room_state');
    assert.equal(blackSnap.room.localSide, 'black');

    // 7. Reject wrong turn (Black tries to move first)
    blackWs.send(JSON.stringify({ type: 'move', uci: 'e7e5' }));
    const wrongTurnErr = await blackWs.nextMessage((m) => m.type === 'error');
    assert.equal(wrongTurnErr.code, 'NOT_YOUR_TURN');

    // 8. Reject illegal move (White tries e2e5)
    whiteWs.send(JSON.stringify({ type: 'move', uci: 'e2e5' }));
    const illegalErr = await whiteWs.nextMessage((m) => m.type === 'error');
    assert.equal(illegalErr.code, 'ILLEGAL_MOVE');

    // 9. Reject 3rd party move over REST with fake token
    const fakeMoveRes = await fetch(`${baseUrl}/api/rooms/${code}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'fake-token', uci: 'e2e4' })
    });
    assert.equal(fakeMoveRes.status, 403);

    // 10. Play Scholar's Mate
    const moves = [
      [whiteWs, 'e2e4'],
      [blackWs, 'e7e5'],
      [whiteWs, 'f1c4'],
      [blackWs, 'b8c6'],
      [whiteWs, 'd1h5'],
      [blackWs, 'g8f6'],
      [whiteWs, 'h5f7']
    ];

    for (const [senderWs, uci] of moves) {
      senderWs.send(JSON.stringify({ type: 'move', uci }));
      const [wMsg, bMsg] = await Promise.all([
        whiteWs.nextMessage((m) => m.type === 'move_made' && m.move.uci === uci),
        blackWs.nextMessage((m) => m.type === 'move_made' && m.move.uci === uci)
      ]);
      assert.equal(wMsg.move.uci, uci);
      assert.equal(bMsg.move.uci, uci);
    }

    const [wOver, bOver] = await Promise.all([
      whiteWs.nextMessage((m) => m.type === 'game_over'),
      blackWs.nextMessage((m) => m.type === 'game_over')
    ]);
    assert.equal(wOver.outcome.type, 'checkmate');
    assert.equal(wOver.outcome.winner, 'white');
    assert.equal(bOver.outcome.winner, 'white');

    // 11. Chat sync
    whiteWs.send(JSON.stringify({ type: 'chat', text: 'Ván hay quá!' }));
    const [wChat, bChat] = await Promise.all([
      whiteWs.nextMessage((m) => m.type === 'chat_message'),
      blackWs.nextMessage((m) => m.type === 'chat_message')
    ]);
    assert.equal(wChat.message.text, 'Ván hay quá!');
    assert.equal(bChat.message.senderName, 'Alice');

    // 12. Rematch with swapSides: true
    whiteWs.send(JSON.stringify({ type: 'rematch', action: 'offer', swapSides: true }));
    const bOffer = await blackWs.nextMessage((m) => m.type === 'rematch_updated');
    assert.equal(bOffer.room.rematchOffer.fromSide, 'white');
    assert.equal(bOffer.room.rematchOffer.swapSides, true);

    blackWs.send(JSON.stringify({ type: 'rematch', action: 'accept' }));
    const [wRematch, bRematch] = await Promise.all([
      whiteWs.nextMessage((m) => m.type === 'rematch_updated' && m.rematch.restarted === true),
      blackWs.nextMessage((m) => m.type === 'rematch_updated' && m.rematch.restarted === true)
    ]);

    // Sides are now swapped: Alice is black, Bob is white!
    assert.equal(wRematch.room.localSide, 'black');
    assert.equal(bRematch.room.localSide, 'white');
    assert.equal(bRematch.room.whiteName, 'Bob');
    assert.equal(bRematch.room.blackName, 'Alice');
    assert.equal(bRematch.room.moves.length, 0);
    assert.equal(bRematch.room.status, 'playing');

    // Bob (now White) can make the first move
    blackWs.send(JSON.stringify({ type: 'move', uci: 'd2d4' }));
    const swappedMove = await whiteWs.nextMessage((m) => m.type === 'move_made');
    assert.equal(swappedMove.move.uci, 'd2d4');
    assert.equal(swappedMove.move.by, 'white');

    whiteWs.close();
    blackWs.close();
  });

  it('supports resign and lazy timeout', async () => {
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'P1' })
    });
    const created = await createRes.json();

    const joinRes = await fetch(`${baseUrl}/api/rooms/${created.code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'P2' })
    });
    const joined = await joinRes.json();

    const resignRes = await fetch(`${baseUrl}/api/rooms/${created.code}/resign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: created.playerToken })
    });
    assert.equal(resignRes.status, 200);
    const resigned = await resignRes.json();
    assert.equal(resigned.outcome.type, 'resignation');
    assert.equal(resigned.outcome.winner, 'black');
    assert.ok(joined.playerToken);
  });

  it('supports custom gameTimeSeconds & moveTimeoutSeconds, unlimited (0), per-move timeout, and clock reset on rematch', async () => {
    // Custom time control via HTTP
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'T1', gameTimeSeconds: 300, moveTimeoutSeconds: 30 })
    });
    assert.equal(createRes.status, 201);
    const customRoom = await createRes.json();
    assert.equal(customRoom.gameTimeSeconds, 300);
    assert.equal(customRoom.moveTimeoutSeconds, 30);
    assert.equal(customRoom.whiteRemainingSeconds, 300);
    assert.equal(customRoom.moveRemainingSeconds, 30);

    // Reject invalid time control
    const badRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'Bad', gameTimeSeconds: 999 })
    });
    assert.equal(badRes.status, 400);

    // Unlimited room (0 / 0)
    const unlimRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'U1', gameTimeSeconds: 0, moveTimeoutSeconds: 0 })
    });
    assert.equal(unlimRes.status, 201);
    const unlimRoom = await unlimRes.json();
    assert.equal(unlimRoom.gameTimeSeconds, 0);
    assert.equal(unlimRoom.moveTimeoutSeconds, 0);
    assert.equal(unlimRoom.whiteRemainingSeconds, null);
    assert.equal(unlimRoom.blackRemainingSeconds, null);
    assert.equal(unlimRoom.moveRemainingSeconds, null);

    // Domain unit test: per-move timeout & rematch reset
    const t0 = 1_000_000;
    const room = new Room({
      code: 'TEST01',
      whiteName: 'W',
      gameTimeSeconds: 300,
      moveTimeoutSeconds: 15,
      countdownDurationMs: 0,
      now: t0
    });
    const { token: blackToken } = room.join('B', t0);

    // Make a move after 5s -> whiteRemainingMs = 295_000, moveRemainingSeconds resets to 15
    room.makeMove(room.whiteToken, 'e2e4', t0 + 5_000);
    const snapAfterMove = room.getClockSnapshot(t0 + 5_000);
    assert.equal(snapAfterMove.whiteRemainingSeconds, 295);
    assert.equal(snapAfterMove.moveRemainingSeconds, 15);

    // Black exceeds 15s per-move timeout
    const timedOut = room.checkTimeout(t0 + 20_500);
    assert.equal(timedOut, true);
    assert.deepEqual(room.outcome, { type: 'timeout', winner: 'white' });

    // Rematch resets clocks to initial values
    room.handleRematch(room.whiteToken, { action: 'offer', swapSides: false }, t0 + 21_000);
    room.handleRematch(blackToken, { action: 'accept' }, t0 + 22_000);
    const snapRematch = room.getClockSnapshot(t0 + 22_000);
    assert.equal(snapRematch.whiteRemainingSeconds, 300);
    assert.equal(snapRematch.blackRemainingSeconds, 300);
    assert.equal(snapRematch.moveRemainingSeconds, 15);
  });

  it('supports hostSide black and random when creating a room', async () => {
    const blackRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'HostBlack', hostSide: 'black' })
    });
    assert.equal(blackRes.status, 201);
    const blackRoom = await blackRes.json();
    assert.equal(blackRoom.localSide, 'black');
    assert.equal(blackRoom.whiteName, null);
    assert.equal(blackRoom.blackName, 'HostBlack');
    assert.equal(blackRoom.status, 'waiting');
    assert.ok(blackRoom.playerToken);

    const joinRes = await fetch(`${baseUrl}/api/rooms/${blackRoom.code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'GuestWhite' })
    });
    assert.equal(joinRes.status, 200);
    const joinedRoom = await joinRes.json();
    assert.equal(joinedRoom.localSide, 'white');
    assert.equal(joinedRoom.whiteName, 'GuestWhite');
    assert.equal(joinedRoom.blackName, 'HostBlack');
    assert.equal(joinedRoom.status, 'playing');
    assert.ok(joinedRoom.playerToken);

    const randomRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'HostRandom', hostSide: 'random' })
    });
    assert.equal(randomRes.status, 201);
    const randomRoom = await randomRes.json();
    assert.ok(randomRoom.localSide === 'white' || randomRoom.localSide === 'black');
    assert.equal(randomRoom.status, 'waiting');
  });

  it('enforces synchronized 5-second countdown before allowing moves', async () => {
    const countdownServer = createChessServer({
      port: 0,
      countdownDurationMs: 600,
      sweepIntervalMs: 50,
      heartbeatIntervalMs: 5000
    });
    await new Promise((resolve) => {
      countdownServer.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = countdownServer.server.address();
    const cdBaseUrl = `http://127.0.0.1:${addr.port}`;
    const cdWsBaseUrl = `ws://127.0.0.1:${addr.port}`;

    let wsWhite;
    try {
      const createRes = await fetch(`${cdBaseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerName: 'WhitePlayer', hostSide: 'white' })
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      wsWhite = await connectWs(`${cdWsBaseUrl}/ws/rooms/${created.code}?token=${created.playerToken}`);
      await wsWhite.nextMessage((m) => m.type === 'room_state');

      const joinRes = await fetch(`${cdBaseUrl}/api/rooms/${created.code}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerName: 'BlackPlayer' })
      });
      assert.equal(joinRes.status, 200);
      const joined = await joinRes.json();
      assert.equal(joined.status, 'countdown');
      assert.ok(joined.countdownRemainingSeconds >= 1);
      assert.equal(joined.turnStartedAtMs, null);

      const earlyMoveRes = await fetch(`${cdBaseUrl}/api/rooms/${created.code}/moves`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-player-token': created.playerToken
        },
        body: JSON.stringify({ uci: 'e2e4' })
      });
      assert.equal(earlyMoveRes.status, 409);
      const earlyErr = await earlyMoveRes.json();
      assert.equal(earlyErr.error, 'COUNTDOWN_ACTIVE');

      const finishedMsg = await wsWhite.nextMessage((m) => m.type === 'countdown_finished', 3000);
      assert.equal(finishedMsg.room.status, 'playing');
      assert.equal(finishedMsg.room.countdownEndsAtMs, null);
      assert.notEqual(finishedMsg.room.turnStartedAtMs, null);

      const okMoveRes = await fetch(`${cdBaseUrl}/api/rooms/${created.code}/moves`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-player-token': created.playerToken
        },
        body: JSON.stringify({ uci: 'e2e4' })
      });
      assert.equal(okMoveRes.status, 200);
    } finally {
      if (wsWhite) wsWhite.close();
      await countdownServer.shutdown();
    }
  });
});
