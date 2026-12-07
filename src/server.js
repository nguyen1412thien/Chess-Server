import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { InMemoryRoomStore } from './store/RoomStore.js';
import { WsHub } from './ws/WsHub.js';
import { Router } from './http/Router.js';

export function createChessServer(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const roomStore = new InMemoryRoomStore();
  const wsHub = new WsHub({ roomStore, config });
  const router = new Router({ roomStore, wsHub, config });

  const server = http.createServer((req, res) => {
    router.handle(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    wsHub.handleUpgrade(req, socket, head);
  });

  // Single O(1) global sweep timer for both lazy clock timeouts and expired room eviction
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const room of roomStore.values()) {
      if (room.syncCountdown(now)) {
        wsHub.broadcastRoomState(room, 'countdown_finished');
      }
      if (room.checkTimeout(now)) {
        wsHub.broadcastRoomState(room, 'game_over', { outcome: room.outcome });
      }
      if (room.isExpired(now, config.roomIdleTtlMs, config.roomWaitingTtlMs)) {
        wsHub.closeRoom(room.code, 'Room expired');
        roomStore.delete(room.code);
      }
    }
    router.cleanupRateLimits(now);
  }, config.sweepIntervalMs);
  sweepTimer.unref();

  async function shutdown() {
    clearInterval(sweepTimer);
    wsHub.close();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return { server, config, roomStore, wsHub, router, shutdown };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const instance = createChessServer();
  const { server, config, shutdown } = instance;

  server.listen(config.port, config.host, () => {
    console.log(`[Chess-Server] Listening on http://${config.host}:${config.port}`);
  });

  let shuttingDown = false;
  const handleSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Chess-Server] Received ${signal}, shutting down gracefully...`);
    await shutdown();
    process.exit(0);
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
}
