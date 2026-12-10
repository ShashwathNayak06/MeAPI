/**
 * Deterministic, offline WakaTime transport.
 *
 * Shapes follow the official documentation and the live behaviour verified on
 * 2026-12-10, including the parts that drive correctness:
 *   - `grand_total.total_seconds` is the day's figure; the five breakdown
 *     lists are decompositions of those SAME seconds, so each list sums to the
 *     grand total rather than contributing to it
 *   - `range.timezone` names the zone the day was aggregated in, which need
 *     not be APP_TIMEZONE
 *   - a plugin API key is refused with HTTP 403 and a specific message
 *   - the free plan's retention wall shows up as HTTP 402, or as an empty
 *     `data` array for an older range
 */

export interface WakaRecordedRequest {
  readonly path: string;
  readonly query: Record<string, string>;
  readonly authorization: string;
}

export interface WakaMockScenario {
  /** Account timezone. Defaults to Asia/Kolkata, i.e. agreeing with the app. */
  readonly timezone?: string;
  /** Seconds per date. Any date inside the plan window but absent here is 0. */
  readonly secondsByDate?: Readonly<Record<string, number>>;
  /** Oldest date the plan will serve. Older requests get `planWallMode`. */
  readonly earliestServed?: string;
  /** How the retention wall manifests. */
  readonly planWallMode?: "402" | "empty";
  /** What `all_time_since_today` claims the account's first day is. */
  readonly accountEarliest?: string | null;
  readonly allTimeSeconds?: number;
  readonly allTimeUpToDate?: boolean;
  /** Reject everything the way a plugin API key is rejected. */
  readonly refusePluginKey?: boolean;
  /** Reject everything with 401, as an expired token would be. */
  readonly expiredToken?: boolean;
  /** Fail this path N times with an HTTP status before succeeding. */
  readonly httpStatus?: { path: string; times: number; status: number };
  /** Serve a profile with no identifying fields at all. */
  readonly emptyProfile?: boolean;
  /** Omit grand_total.total_seconds, to exercise schema-drift detection. */
  readonly driftSummaries?: boolean;
}

export interface WakaMockTransport {
  readonly fetchImpl: typeof fetch;
  readonly requests: WakaRecordedRequest[];
  countCalls(pathFragment: string): number;
  /** Mutates the served data, to simulate a day being revised upward. */
  setSeconds(date: string, seconds: number): void;
}

const DEFAULT_SECONDS: Record<string, number> = {
  "2026-12-10": 3_600,
  "2026-12-09": 7_245,
  "2026-12-08": 0,
  "2026-12-07": 1_800,
  "2026-12-06": 5_400,
};

/**
 * Builds one day's payload.
 *
 * The breakdowns deliberately each sum to the grand total: that is what makes
 * them five views of one number, and what makes summing across them wrong.
 */
function makeDay(date: string, seconds: number, timezone: string) {
  const split = (fractions: ReadonlyArray<[string, number]>) =>
    fractions.map(([name, fraction]) => {
      const entrySeconds = Math.round(seconds * fraction);
      return {
        name,
        total_seconds: entrySeconds,
        percent: Math.round(fraction * 1000) / 10,
        digital: "0:00",
        text: `${Math.floor(entrySeconds / 60)} mins`,
        hours: Math.floor(entrySeconds / 3600),
        minutes: Math.floor((entrySeconds % 3600) / 60),
      };
    });

  return {
    grand_total: {
      total_seconds: seconds,
      digital: "0:00",
      text: `${Math.floor(seconds / 3600)} hrs ${Math.floor((seconds % 3600) / 60)} mins`,
      hours: Math.floor(seconds / 3600),
      minutes: Math.floor((seconds % 3600) / 60),
    },
    range: {
      date,
      // 00:00 to 23:59 in the account's zone. For Asia/Kolkata that is
      // 18:30Z the previous day to 18:29:59Z on the date itself.
      start: `${date}T00:00:00Z`,
      end: `${date}T23:59:59Z`,
      timezone,
      text: date,
    },
    languages: split([
      ["TypeScript", 0.6],
      ["SQL", 0.25],
      ["Markdown", 0.15],
    ]),
    projects: split([
      ["meapi", 0.8],
      ["scratch", 0.2],
    ]),
    editors: split([["VS Code", 1]]),
    operating_systems: split([["Windows", 1]]),
    categories: split([["Coding", 1]]),
    // dependencies and machines are served by the real API but never read.
    dependencies: split([["hono", 1]]),
    machines: split([["dev-laptop", 1]]),
  };
}

export function createWakaTimeMock(scenario: WakaMockScenario = {}): WakaMockTransport {
  const requests: WakaRecordedRequest[] = [];
  const seconds: Record<string, number> = { ...(scenario.secondsByDate ?? DEFAULT_SECONDS) };
  const timezone = scenario.timezone ?? "Asia/Kolkata";
  const earliestServed = scenario.earliestServed ?? "2026-12-01";
  const wallMode = scenario.planWallMode ?? "402";
  let statusCount = 0;

  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams.entries()) query[key] = value;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({
      path: url.pathname,
      query,
      authorization: headers["authorization"] ?? "",
    });

    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (scenario.refusePluginKey === true) {
      // The exact live refusal, verified 2026-12-10.
      return json(
        {
          error:
            "API Keys are only for plugins, use your personal oauth token " +
            "(https://wakatime.com/oauth) instead.",
        },
        403,
      );
    }
    if (scenario.expiredToken === true) {
      return json({ error: "Unauthorized" }, 401);
    }
    if (
      scenario.httpStatus !== undefined &&
      url.pathname.includes(scenario.httpStatus.path) &&
      statusCount < scenario.httpStatus.times
    ) {
      statusCount += 1;
      return json({ error: "upstream" }, scenario.httpStatus.status);
    }

    if (url.pathname.endsWith("/users/current")) {
      if (scenario.emptyProfile === true) return json({ data: {} });
      return json({
        data: {
          id: "mock-id",
          username: "mock-waka",
          display_name: "Mock Waka",
          full_name: "Mock Waka User",
          website: "https://example.invalid",
          timezone,
          created_at: "2026-06-01T00:00:00Z",
          last_heartbeat_at: "2026-12-10T06:30:00Z",
          last_plugin_name: "vscode",
          plan: "free",
          has_premium_features: false,
          city: { name: "Mangaluru" },
          // Present in the real payload and deliberately not read.
          email: "should-not-be-stored@example.invalid",
        },
      });
    }

    if (url.pathname.endsWith("/all_time_since_today")) {
      return json({
        data: {
          total_seconds: scenario.allTimeSeconds ?? 360_000,
          text: "100 hrs",
          daily_average: 3_600,
          is_up_to_date: scenario.allTimeUpToDate ?? true,
          percent_calculated: 100,
          range: {
            start_date:
              scenario.accountEarliest === undefined
                ? "2026-06-01"
                : scenario.accountEarliest,
            end_date: "2026-12-10",
            timezone,
          },
        },
      });
    }

    if (url.pathname.endsWith("/summaries")) {
      const start = query["start"] ?? "";
      const end = query["end"] ?? "";
      if (scenario.driftSummaries === true) {
        // grand_total present but total_seconds gone: must be rejected, not
        // defaulted to 0, because 0 is a meaningful value here.
        return json({ data: [{ grand_total: {}, range: { date: start, timezone } }] });
      }
      // Entirely older than the wall.
      if (end < earliestServed) {
        return wallMode === "402"
          ? json({ error: "Free accounts are limited to recent data" }, 402)
          : json({ data: [] });
      }
      const days: unknown[] = [];
      for (let cursor = start > earliestServed ? start : earliestServed; cursor <= end; ) {
        days.push(makeDay(cursor, seconds[cursor] ?? 0, timezone));
        const next = new Date(`${cursor}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        cursor = next.toISOString().slice(0, 10);
      }
      return json({ data: days, start, end });
    }

    return json({ error: `unmocked path ${url.pathname}` }, 404);
  };

  return {
    fetchImpl: impl as unknown as typeof fetch,
    requests,
    countCalls: (fragment: string) =>
      requests.filter((request) => request.path.includes(fragment)).length,
    setSeconds: (date, value) => {
      seconds[date] = value;
    },
  };
}
