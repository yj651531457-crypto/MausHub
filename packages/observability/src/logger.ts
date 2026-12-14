import pino, { type Logger } from 'pino';
import { redactSecrets, redactString } from '@maushub/security';

export interface CreateLoggerOptions {
  name?: string;
  level?: string;
  destination?: pino.DestinationStream;
}

export interface LogContext {
  taskId?: string;
  platformId?: string;
  threadId?: string;
  botId?: string;
  turnId?: string;
  component?: string;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? process.env.MAUSHUB_LOG_LEVEL ?? 'info';
  return pino(
    {
      name: options.name ?? 'maushub',
      level,
      hooks: {
        logMethod(inputArgs, method) {
          const sanitized = inputArgs.map((arg) =>
            typeof arg === 'string' ? redactString(arg) : redactSecrets(arg),
          );
          return method.apply(this, sanitized as Parameters<typeof method>);
        },
      },
    },
    options.destination,
  );
}

export function withLogContext(logger: Logger, ctx: LogContext): Logger {
  return logger.child(redactSecrets(ctx));
}

export type { Logger };
