type LogLevel = "info" | "warn" | "error";

function writeLog(
  level: LogLevel,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(meta ?? {}),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  info: (msg: string, meta?: Record<string, unknown>) =>
    writeLog("info", msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) =>
    writeLog("warn", msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) =>
    writeLog("error", msg, meta),
};
