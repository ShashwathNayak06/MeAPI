/**
 * The enablement state of an integration, as a single derived value.
 *
 * `integrations.enabled` is a boolean, and a boolean cannot answer the question
 * an operator actually asks: *why* is this provider not syncing? Four
 * different situations collapse into `enabled = false`, and they call for four
 * different responses:
 *
 *   NEVER_CONFIGURED      - no credentials have ever been seen. Nothing is
 *                           wrong; add them to .env and re-seed.
 *   CONFIGURATION_REMOVED - it WAS configured and is not any more. The data it
 *                           already synced is still real and still served
 *                           (D23); syncing is simply paused until the
 *                           credentials come back.
 *   DISABLED_BY_OWNER     - a deliberate decision. Nothing should silently
 *                           undo it, re-seeds included.
 *   ENABLED               - configured and running.
 *
 * Phase 4.2 inferred the first two from `lastSuccessfulSyncAt === null`, which
 * is wrong in both directions: a correctly configured provider whose first sync
 * has not run yet also has a null there, and a provider the owner disabled
 * stops matching as soon as it has one successful sync behind it. So intent is
 * now recorded explicitly - `configuredAt` and `disabledByOwnerAt` - and this
 * function only reports what those say.
 */
export type IntegrationEnablementState =
  | "ENABLED"
  | "DISABLED_BY_OWNER"
  | "CONFIGURATION_REMOVED"
  | "NEVER_CONFIGURED";

export interface EnablementInput {
  readonly enabled: boolean;
  readonly configuredAt: Date | null;
  readonly disabledByOwnerAt: Date | null;
  /** Whether the credentials are present in the environment right now. */
  readonly configured: boolean;
}

export interface EnablementResult {
  readonly state: IntegrationEnablementState;
  /** Whether the scheduler should run this provider. */
  readonly schedulable: boolean;
  /** Safe to surface in an API response; never names a credential's value. */
  readonly reason: string | null;
}

export function resolveEnablement(input: EnablementInput): EnablementResult {
  // An explicit decision outranks everything, including present credentials:
  // the owner turning a provider off is not a configuration error to correct.
  if (input.disabledByOwnerAt !== null) {
    return {
      state: "DISABLED_BY_OWNER",
      schedulable: false,
      reason:
        `Disabled by the owner on ${input.disabledByOwnerAt.toISOString()}. ` +
        `Re-enable it with \`bun run integration:enable -- --provider <name>\`.`,
    };
  }

  if (!input.configured) {
    // Never configured versus configured-then-removed. The distinction decides
    // whether previously synced data is still meaningful.
    return input.configuredAt === null
      ? {
          state: "NEVER_CONFIGURED",
          schedulable: false,
          reason:
            "No credentials have ever been present for this provider. Add them " +
            "to .env and re-seed; nothing is wrong and no data is missing.",
        }
      : {
          state: "CONFIGURATION_REMOVED",
          schedulable: false,
          reason:
            `Credentials were present until some point after ` +
            `${input.configuredAt.toISOString()} and are not set now. Data ` +
            `already synced is still served and still accurate as of its own ` +
            `coverage dates; only new syncing is paused.`,
        };
  }

  if (!input.enabled) {
    // Configured, no owner decision recorded, yet off. A re-seed adopts this.
    return {
      state: "NEVER_CONFIGURED",
      schedulable: false,
      reason:
        "Credentials are present but this integration has not been adopted " +
        "yet. Run `bun run db:seed` to enable it.",
    };
  }

  return { state: "ENABLED", schedulable: true, reason: null };
}
