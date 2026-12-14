// All size limits in one place.

export const LIMITS = {
  /** Hook payloads can carry large tool responses (PostToolUse). */
  hookBodyBytes: 2 * 1024 * 1024,
  /** Device REST bodies are tiny. */
  deviceBodyBytes: 16 * 1024,
  /** Max WebSocket frame from the channel plugin. */
  channelFrameBytes: 256 * 1024,
  /** Max WebSocket frame from a device. */
  deviceFrameBytes: 16 * 1024,

  instructionChars: 4000,
  alertBodyChars: 2000,
  lastMessageChars: 2000,
  permissionDescriptionChars: 2000,
  permissionPreviewChars: 8000,
  toolNameChars: 256,
  replyChars: 16000, // accepted from plugin; truncated to alertBodyChars for alerts
  idChars: 128,
  cwdChars: 4096,
  refChars: 128,
  notificationMessageChars: 2000,

  maxAlerts: 50,
  maxSessions: 200,
  maxPendingChannels: 50,
  maxDevices: 20,
  maxPushTokens: 5,
  recentRequestIds: 20,
  pendingInstructions: 100,

  endedTtlMs: 10 * 60 * 1000,
  helloTimeoutMs: 10_000,
  pingIntervalMs: 30_000,
} as const;
