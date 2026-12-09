/**
 * Provider registry - the single file that changes when a provider is added.
 *
 * Adding an integration is: create src/providers/<name>/, implement
 * DataProvider, add one line here, add the enum value in schema.prisma. No
 * existing adapter is touched.
 *
 * Empty in Phase 2 by design: the adapters arrive in Phase 3 (GitHub) and
 * Phase 4 (Codeforces, WakaTime, LeetCode). Keeping the registry empty but
 * real means /integrations already reports honestly - "nothing configured" -
 * rather than being stubbed with fictional providers.
 */
import {
  providerCapabilities,
  type AnyCapabilitySync,
  type Capability,
  type DataProvider,
  type ProviderKey,
} from "./types.ts";

const registry = new Map<ProviderKey, DataProvider>();

export function registerProvider(provider: DataProvider): void {
  if (registry.has(provider.key)) {
    throw new Error(`Provider ${provider.key} is already registered`);
  }
  registry.set(provider.key, provider);
}

export function getProvider(key: ProviderKey): DataProvider | null {
  return registry.get(key) ?? null;
}

export function listProviders(): readonly DataProvider[] {
  return [...registry.values()];
}

export function listProviderKeys(): readonly ProviderKey[] {
  return [...registry.keys()];
}

/**
 * Capabilities a provider claims, or an empty list when no adapter is
 * registered. Returning [] rather than a guess keeps /integrations truthful
 * about what this deployment can actually do.
 */
export function capabilitiesFor(key: ProviderKey): readonly Capability[] {
  const provider = registry.get(key);
  return provider === undefined ? [] : providerCapabilities(provider);
}

/** One capability of one provider, for targeted or resumed syncs. */
export function capabilitySyncFor(
  key: ProviderKey,
  capability: Capability,
): AnyCapabilitySync | null {
  return registry.get(key)?.syncs.find((sync) => sync.capability === capability) ?? null;
}

/** Test-only: the registry is module state. */
export function clearRegistryForTesting(): void {
  registry.clear();
}
