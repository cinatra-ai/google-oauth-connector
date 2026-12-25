/** A host for tests: the capability registry of `ctx` and the stored rows, in memory. */
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

export function createHost() {
  const rows = new Map<string, unknown>();
  const providers = new Map<string, { packageName: string; impl: unknown }>();
  /** The capability ids that were looked up, in order. */
  const lookups: string[] = [];
  const provide = (capability: string, impl: unknown) =>
    providers.set(capability, { packageName: "@cinatra-ai/host", impl });

  provide("@cinatra-ai/host:connector-config", {
    read: (id: string, fallback: unknown) => (rows.has(id) ? rows.get(id) : fallback),
    write: (id: string, value: unknown) => void rows.set(id, value),
    delete: (id: string) => void rows.delete(id),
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
