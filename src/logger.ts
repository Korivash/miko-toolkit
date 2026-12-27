import type { MikoLogLevel, MikoLogger } from "./types.js";

function serializeMetadata(meta: Record<string, unknown>): string {
  try {
    const seen = new WeakSet<object>();
    let remaining = 100;
    const snapshot = (value: unknown, depth: number): unknown => {
      if (remaining-- <= 0 || depth > 5) return "[Truncated]";
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "string") return value.length > 1_000 ? `${value.slice(0, 997)}...` : value;
      if (value && typeof value === "object") {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
        const read = (key: string): unknown => {
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          return descriptor && "value" in descriptor ? snapshot(descriptor.value, depth + 1) : "[Accessor]";
        };
        if (Array.isArray(value)) {
          const result: unknown[] = [];
          const limit = Math.min(value.length, 20);
          for (let index = 0; index < limit && remaining > 0; index++) result.push(read(String(index)));
          if (result.length < value.length) result.push("[Truncated]");
          return result;
        }
        const result: Record<string, unknown> = Object.create(null);
        if (value instanceof Error) result.message = read("message");
        let keys = 0;
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          if (keys++ >= 20 || remaining <= 0) {
            result["[Truncated]"] = true;
            break;
          }
          result[key.slice(0, 200)] = read(key);
        }
        return result;
      }
      return typeof value === "function" ? "[Function]" : value;
    };
    const serialized = JSON.stringify(snapshot(meta, 0));
    return serialized.length > 4_000 ? `${serialized.slice(0, 3_997)}...` : serialized;
  } catch {
    return "[Unserializable metadata]";
  }
}

export class ConsoleMikoLogger implements MikoLogger {
  constructor(private readonly minLevel: MikoLogLevel = "info") {}

  debug(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write("debug", scope, message, meta);
  }

  info(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write("info", scope, message, meta);
  }

  warn(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write("warn", scope, message, meta);
  }

  error(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write("error", scope, message, meta);
  }

  private write(level: MikoLogLevel, scope: string, message: string, meta?: Record<string, unknown>) {
    if (this.rank(level) < this.rank(this.minLevel)) return;
    const suffix = meta ? ` ${serializeMetadata(meta)}` : "";
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope} ${message}${suffix}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  private rank(level: MikoLogLevel) {
    return { debug: 10, info: 20, warn: 30, error: 40 }[level];
  }
}
