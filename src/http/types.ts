import type { Env } from "../config/env.ts";
import type { PrismaClient } from "../db/client.ts";
import type { Logger } from "../lib/logger.ts";
import type { SyncRunner } from "../sync/runner.ts";

/** The authenticated caller, or null on a public endpoint. */
export interface AuthenticatedKey {
  readonly id: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
}

export interface AppVariables {
  requestId: string;
  logger: Logger;
  apiKey: AuthenticatedKey | null;
}

/** Hono generic for every route in this app. */
export interface AppEnv {
  Variables: AppVariables;
}

/**
 * Explicit dependency bundle, passed to createApp() rather than imported as
 * module singletons. That is what lets tests build an app against a throwaway
 * database or a deliberately broken one.
 */
export interface AppDeps {
  readonly env: Env;
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  /** Overridable so tests need not wait on real clocks. */
  readonly now?: () => Date;
  /**
   * Absent when the process serves reads only. The sync routes then report
   * 501 rather than disappearing, so the API surface does not depend on
   * deployment shape.
   */
  readonly syncRunner?: SyncRunner;
}
