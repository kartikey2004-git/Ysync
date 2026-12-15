import { randomUUID } from "node:crypto";
import winston from "winston";

const isProduction = process.env.NODE_ENV === "production";
const defaultLevel = isProduction ? "info" : "debug";
const instanceId = randomUUID();

const cloudRunMeta: Record<string, string> = {};

if (process.env.K_SERVICE) cloudRunMeta.cloudRunService = process.env.K_SERVICE;

if (process.env.K_REVISION)
  cloudRunMeta.cloudRunRevision = process.env.K_REVISION;

const baseFormat = winston.format.combine(
  winston.format.errors({ stack: true }),
  winston.format.timestamp(),
);

const productionFormat = winston.format.combine(
  baseFormat,
  winston.format.json(),
);

const developmentFormat = winston.format.combine(
  baseFormat,
  winston.format.colorize(),
  winston.format.printf(
    ({
      timestamp,
      level,
      message,
      service,
      environment,
      instanceId,
      cloudRunService,
      cloudRunRevision,
      ...meta
    }) => {
      const rest =
        Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";

      return `${String(timestamp)} ${level}: ${String(message)}${rest}`;
    },
  ),
);

export interface LoggerOverrides {
  level?: string;
  transports?: winston.transport[];
  format?: winston.Logform.Format;
}
export function createLogger(overrides: LoggerOverrides = {}): winston.Logger {
  return winston.createLogger({
    level: overrides.level ?? process.env.LOG_LEVEL ?? defaultLevel,
    format:
      overrides.format ?? (isProduction ? productionFormat : developmentFormat),
    defaultMeta: {
      service: "ysync-server",
      environment: process.env.NODE_ENV ?? "development",
      instanceId,
      ...cloudRunMeta,
    },
    transports: overrides.transports ?? [new winston.transports.Console()],
  });
}
export const logger = createLogger();
export function errorMeta(err: unknown): {
  message: string;
  name?: string;
  stack?: string;
} {
  if (err instanceof Error) {
    return { message: err.message, name: err.name, stack: err.stack };
  }

  return { message: String(err) };
}
export function summarizeOpIds(
  opIds: string[],
  max = 10,
): { opCount: number; opIds: string[] } {
  return {
    opCount: opIds.length,
    opIds: opIds.length > max ? opIds.slice(0, max) : opIds,
  };
}
