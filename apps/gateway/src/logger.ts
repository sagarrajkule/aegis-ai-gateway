import pino from "pino";

export type Logger = pino.Logger;

export function createLogger(level: string, name = "aegis-gateway"): Logger {
  return pino({
    name,
    level,
    base: { service: name },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: ["req.headers.authorization", "req.headers['x-api-key']", "*.apiKey", "*.secret"],
      censor: "[REDACTED]",
    },
  });
}
