/**
 * Public response serialisation (requirement 7).
 *
 * Filtering out private *records* is necessary but not sufficient: a public
 * repository row still carries fields that should not be published, and any
 * future column is exposed by default under a spread-based serialiser. So
 * public output is CONSTRUCTED FROM AN EXPLICIT FIELD ALLOWLIST and nothing
 * else.
 *
 * Two rules enforced here:
 *   1. `pick()` copies only the named keys. Never `{...row}`, never
 *      `delete row.secret`, both of which leak on the next schema change.
 *   2. Row-level filters (`isPrivate`) are applied in addition, not instead.
 *
 * The unit tests feed these functions objects seeded with extra sensitive keys
 * and assert the keys are absent from the output.
 */

/** Copies only `keys` from `source`. Absent keys are omitted, not undefined. */
export function pick<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) {
    if (Object.hasOwn(source, key)) {
      out[key] = source[key];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export const PUBLIC_PROFILE_FIELDS = [
  "displayName",
  "headline",
  "bio",
  "avatarUrl",
  "locationLabel",
  "websiteUrl",
  "timezone",
] as const;

/**
 * `email` is deliberately absent: it is personal contact information that a
 * portfolio page has no need for.
 */
export interface ProfileLike {
  readonly displayName: string;
  readonly headline: string | null;
  readonly bio: string | null;
  readonly avatarUrl: string | null;
  readonly locationLabel: string | null;
  readonly websiteUrl: string | null;
  readonly timezone: string;
  readonly email?: string | null;
}

export function toPublicProfile(profile: ProfileLike): Pick<
  ProfileLike,
  (typeof PUBLIC_PROFILE_FIELDS)[number]
> {
  return pick(profile, PUBLIC_PROFILE_FIELDS);
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

export const PUBLIC_REPOSITORY_FIELDS = [
  "nameWithOwner",
  "name",
  "description",
  "primaryLanguage",
  "htmlUrl",
  "homepageUrl",
  "topics",
  "stargazerCount",
  "forkCount",
  "isFork",
  "isArchived",
  "pushedAt",
  "repoCreatedAt",
] as const;

export interface RepositoryLike {
  readonly nameWithOwner: string;
  readonly name: string;
  readonly description: string | null;
  readonly primaryLanguage: string | null;
  readonly htmlUrl: string;
  readonly homepageUrl: string | null;
  readonly topics: readonly string[];
  readonly stargazerCount: number;
  readonly forkCount: number;
  readonly isFork: boolean;
  readonly isArchived: boolean;
  readonly isPrivate: boolean;
  readonly pushedAt: Date | null;
  readonly repoCreatedAt: Date | null;
}

export type PublicRepository = Pick<
  RepositoryLike,
  (typeof PUBLIC_REPOSITORY_FIELDS)[number]
>;

/**
 * Drops private repositories entirely, then allowlists fields on the rest.
 * Both steps matter: step one stops private *rows*, step two stops unexpected
 * *columns*.
 */
export function toPublicRepositories(
  repositories: readonly RepositoryLike[],
): PublicRepository[] {
  return repositories
    .filter((repo) => !repo.isPrivate)
    .map((repo) => pick(repo, PUBLIC_REPOSITORY_FIELDS));
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export const PUBLIC_ACTIVITY_FIELDS = [
  "provider",
  "domain",
  "type",
  "occurredAt",
  "localDate",
  "quantity",
  "unit",
] as const;

export interface ActivityEventLike {
  readonly provider: string;
  readonly domain: string;
  readonly type: string;
  readonly occurredAt: Date;
  readonly localDate: Date;
  readonly quantity: unknown;
  readonly unit: string;
  readonly isPrivate: boolean;
  readonly title?: string | null;
  readonly description?: string | null;
  readonly url?: string | null;
}

export type PublicActivityEvent = Pick<
  ActivityEventLike,
  (typeof PUBLIC_ACTIVITY_FIELDS)[number]
>;

/**
 * Note what is NOT in the allowlist: `title`, `description` and `url`. For a
 * commit those are the message and a link to it, which for a private
 * repository is exactly the leak requirement 7 calls out. Private events are
 * still counted - they are just not described.
 */
export function toPublicActivityEvents(
  events: readonly ActivityEventLike[],
  options: { readonly includePrivateAsAnonymous?: boolean } = {},
): PublicActivityEvent[] {
  const visible = options.includePrivateAsAnonymous === true
    ? events
    : events.filter((event) => !event.isPrivate);
  return visible.map((event) => pick(event, PUBLIC_ACTIVITY_FIELDS));
}
