type Level = "info" | "warn" | "error" | "debug";

const debugEnabled = process.env.DEBUG === "1" || process.env.DEBUG === "true";

function write(level: Level, message: string): void {
  if (level === "debug" && !debugEnabled) return;
  const time = new Date().toISOString().slice(11, 19);
  const tag = level === "info" ? "" : ` ${level.toUpperCase()}`;
  process.stderr.write(`[${time}]${tag} ${message}\n`);
}

export const log = {
  info: (m: string) => write("info", m),
  warn: (m: string) => write("warn", m),
  error: (m: string) => write("error", m),
  debug: (m: string) => write("debug", m),
};
