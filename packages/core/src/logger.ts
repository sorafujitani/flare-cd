export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

const levels: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Structured JSON logger that writes one line per entry. */
export function createLogger(
  options: { level?: LogLevel; fields?: LogFields; pretty?: boolean } = {},
): Logger {
  const min = levels[options.level ?? "info"];
  const base = options.fields ?? {};
  const write = (level: LogLevel, message: string, fields?: LogFields) => {
    if (levels[level] < min) return;
    const entry = { time: new Date().toISOString(), level, msg: message, ...base, ...fields };
    const line = options.pretty
      ? `${entry.time} ${level.toUpperCase().padEnd(5)} ${message}${formatPretty({ ...base, ...fields })}`
      : JSON.stringify(entry, (_key, value: unknown) =>
          value instanceof Error ? value.message : value,
        );
    if (level === "error" || level === "warn") console.error(line);
    else console.log(line);
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
    child: (fields) => createLogger({ ...options, fields: { ...base, ...fields } }),
  };
}

function formatPretty(fields: LogFields): string {
  const parts = Object.entries(fields).map(
    ([key, value]) =>
      `${key}=${value instanceof Error ? value.message : typeof value === "string" ? value : JSON.stringify(value)}`,
  );
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};
