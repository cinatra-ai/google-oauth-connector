/**
 * Records what a test makes the console print, as the console prints it: an
 * error comes with its message and its causes. `JSON.stringify` drops both.
 */
import { inspect } from "node:util";
import { vi } from "vitest";

export function recordConsole(): () => string {
  const lines: string[] = [];
  for (const method of ["debug", "error", "info", "log", "trace", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: null }))).join(" "));
    });
  }
  return () => lines.join("\n");
}
