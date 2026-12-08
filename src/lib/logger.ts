/**
 * Structured logging.
 *
 * pino writing NDJSON straight to stdout. Pretty-printing is done by piping
 * through the pino-pretty CLI in the dev script, NOT by configuring a pino
 * transport: transports spawn a worker thread, which is the part of pino least
 * reliable under Bun. Piping keeps the hot path to a plain write.
 *
 * Every field passes through redact() first, so a token cannot reach the log
 * even if someone logs a whole request or provider response by accident.
 */
import pino from "pino";
import { redact } from "./redact.ts";

export type LogFields = Record<string, unknown>;

export interface Logger {
  trace(message: string, fields?: LogFields): void;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  fatal(message: string, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
}

function wrap(instance: pino.Logger): Logger {
  const at =
    (level: "trace" | "debug" | "info" | "warn" | "error" | "fatal") =>
    (message: string, fields?: LogFields): void => {
      if (fields === undefined) {
        instance[level](message);
        return;
      }
      instance[level](redact(fields) as object, message);
    };

  return {
    trace: at("trace"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    fatal: at("fatal"),
    child: (bindings: LogFields) => wrap(instance.child(redact(bindings) as object)),
  };
}

export interface LoggerOptions {
  readonly level?: string;
  readonly name?: string;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return wrap(
    pino({
      level: options.level ?? "info",
      name: options.name ?? "meapi",
      base: undefined, // drop pid/hostname: noise for a single-user service
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
      },
      // Belt and braces: pino's own redaction for the paths most likely to
      // appear verbatim, in addition to our recursive redact().
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "headers.authorization",
          "headers.cookie",
          "token",
          "apiKey",
          "password",
        ],
        censor: "[REDACTED]",
      },
    }),
  );
}

/** Discards everything. Keeps test output readable. */
export function createSilentLogger(): Logger {
  const noop = (): void => {};
  const silent: Logger = {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => silent,
  };
  return silent;
}
