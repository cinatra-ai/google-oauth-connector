/**
 * A host for tests: one process of the application, with the capability registry
 * of `ctx`, on the stored rows. As in the application, a process keeps a row it
 * read or wrote for 10 seconds, so it can miss what another process stored.
 */
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

const ROW_CACHE_MS = 10_000;

/** Pass the rows of another host for a second process of the same application. */
export function createHost(rows = new Map<string, unknown>()) {
  const cache = new Map<string, { value: unknown; until: number }>();
  const keep = (id: string, value: unknown) => {
    cache.set(id, { value, until: Date.now() + ROW_CACHE_MS });
    return value;
  };
  const providers = new Map<string, { packageName: string; impl: unknown }>();
  /** The capability ids that were looked up, in order. */
  const lookups: string[] = [];
  const provide = (capability: string, impl: unknown) =>
    providers.set(capability, { packageName: "@cinatra-ai/host", impl });

  provide("@cinatra-ai/host:connector-config", {
    read: (id: string, fallback: unknown) => {
      const kept = cache.get(id);
      const value = kept && kept.until > Date.now() ? kept.value : keep(id, rows.has(id) ? rows.get(id) : fallback);
      return structuredClone(value);
    },
    write: (id: string, value: unknown) => {
      rows.set(id, structuredClone(value));
      keep(id, structuredClone(value));
    },
    delete: (id: string) => {
      rows.delete(id);
      cache.delete(id);
    },
  });

  const ctx = {
    capabilities: {
      resolveProviders: (capability: string) => {
        lookups.push(capability);
        const provider = providers.get(capability);
        return provider ? [provider] : [];
      },
      registerProvider: (capability: string, provider: { packageName: string; impl: unknown }) => {
        providers.set(capability, provider);
      },
    },
  } as unknown as ExtensionHostContext;

  return { ctx, rows, providers, lookups, provide };
}
