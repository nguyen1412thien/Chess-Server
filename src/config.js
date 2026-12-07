function parseIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(overrides = {}) {
  return {
    port: parseIntEnv('PORT', 3000),
    host: process.env.HOST || '0.0.0.0',
    maxRooms: parseIntEnv('MAX_ROOMS', 500),
    roomIdleTtlMs: parseIntEnv('ROOM_IDLE_TTL_MS', 30 * 60 * 1000),
    roomWaitingTtlMs: parseIntEnv('ROOM_WAITING_TTL_MS', 15 * 60 * 1000),
    sweepIntervalMs: parseIntEnv('SWEEP_INTERVAL_MS', 250),
    heartbeatIntervalMs: parseIntEnv('HEARTBEAT_INTERVAL_MS', 25_000),
    maxPayloadBytes: parseIntEnv('MAX_PAYLOAD_BYTES', 16_384),
    rateLimitWindowMs: parseIntEnv('RATE_LIMIT_WINDOW_MS', 60_000),
    rateLimitMaxRequests: parseIntEnv('RATE_LIMIT_MAX_REQUESTS', 180),
    wsRateLimitWindowMs: parseIntEnv('WS_RATE_LIMIT_WINDOW_MS', 10_000),
    wsRateLimitMaxMessages: parseIntEnv('WS_RATE_LIMIT_MAX_MESSAGES', 60),
    initialClockSeconds: parseIntEnv('INITIAL_CLOCK_SECONDS', 600),
    maxChatMessages: parseIntEnv('MAX_CHAT_MESSAGES', 100),
    countdownDurationMs: parseIntEnv('COUNTDOWN_DURATION_MS', 5000),
    ...overrides
  };
}
