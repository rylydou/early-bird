import type { HubClientLike } from "./hub.ts";
import type { Store } from "./store.ts";
import type { HubAccount, RoutingStatus } from "./types.ts";

/**
 * Soonest-reset-first routing for Claude accounts.
 *
 * The hub sends new conversations to the highest-priority account that is ready,
 * and round-robins within a priority tier. We give the account whose weekly limit
 * resets soonest (and still has room) a higher priority, so its leftover quota is
 * spent before the reset instead of being lost. Everything else stays at 0.
 *
 * Existing conversations keep their account until the hub's session-affinity
 * binding expires, so a switch only affects new conversations at first.
 * If the boosted account hits a limit, the hub already falls back to the next
 * tier on its own; we notice on the next refresh and move the boost.
 */

export const BOOST_PRIORITY = 10;
export const BASE_PRIORITY = 0;
/** Weekly resets closer together than this count as a tie (no boost). */
export const TIE_SECONDS = 60;

export interface RoutingPick {
  preferredId: string | null;
  reason: string;
}

export function windowBlocked(
  reset: number | null,
  utilization: number | null,
  status: string | null,
  nowSec: number
): boolean {
  // A window whose reset has passed has started over, so old numbers don't count.
  if (reset === null || reset <= nowSec) return false;
  if (status === "rejected") return true;
  return utilization !== null && utilization >= 1;
}

/** Pick the Claude account that should get new conversations first. Pure, for tests. */
export function pickPreferred(accounts: HubAccount[], nowSec: number): RoutingPick {
  const claude = accounts.filter((a) => a.provider === "claude" && !a.disabled && !a.unavailable);
  if (claude.length < 2) {
    return { preferredId: null, reason: "Fewer than 2 Claude accounts" };
  }

  const ranked: Array<{ acc: HubAccount; reset7d: number }> = [];
  for (const acc of claude) {
    const q = acc.quota;
    if (q.kind !== "claude") continue;
    if (windowBlocked(q.reset5h, q.utilization5h, q.status5h, nowSec)) continue;
    if (windowBlocked(q.reset7d, q.utilization7d, q.status7d, nowSec)) continue;
    // Unknown or already-passed weekly reset: the next one is ~7 days out, so rank last.
    const reset7d = q.reset7d !== null && q.reset7d > nowSec ? q.reset7d : Number.POSITIVE_INFINITY;
    ranked.push({ acc, reset7d });
  }

  if (ranked.length === 0) {
    return { preferredId: null, reason: "Every Claude account is at a limit" };
  }
  if (ranked.length === 1) {
    return { preferredId: ranked[0].acc.id, reason: "Only account with room left" };
  }

  ranked.sort((a, b) => a.reset7d - b.reset7d || a.acc.id.localeCompare(b.acc.id));
  const [first, second] = ranked;
  if (!Number.isFinite(first.reset7d)) {
    return { preferredId: null, reason: "No weekly reset times known yet" };
  }
  if (second.reset7d - first.reset7d < TIE_SECONDS) {
    return { preferredId: null, reason: "Weekly limits reset at the same time" };
  }
  return { preferredId: first.acc.id, reason: "Weekly limit resets soonest" };
}

/** Priority each Claude account should have. */
export function desiredPriorities(accounts: HubAccount[], preferredId: string | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const acc of accounts) {
    if (acc.provider !== "claude") continue;
    out.set(acc.id, acc.id === preferredId ? BOOST_PRIORITY : BASE_PRIORITY);
  }
  return out;
}

export class Router {
  private status: RoutingStatus = {
    enabled: false,
    preferredId: null,
    preferredEmail: null,
    reason: "Not run yet",
    lastAppliedAt: null,
    error: null,
  };
  /** Applies run one at a time, in order, so a level before a ping is never skipped. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly hub: HubClientLike,
    private readonly store: Store
  ) {}

  getStatus(): RoutingStatus {
    return { ...this.status };
  }

  /**
   * Bring hub priorities in line with the routing decision.
   * `level` sets every Claude account to the base priority (routing off, or during pings).
   */
  apply(accounts: HubAccount[], opts: { enabled: boolean; level?: boolean; nowSec?: number }): Promise<void> {
    const run = this.chain.then(() => this.applyNow(accounts, opts));
    this.chain = run.catch(() => {});
    return run;
  }

  private async applyNow(
    accounts: HubAccount[],
    opts: { enabled: boolean; level?: boolean; nowSec?: number }
  ): Promise<void> {
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    const pick: RoutingPick = !opts.enabled
      ? { preferredId: null, reason: "Routing off" }
      : opts.level
      ? { preferredId: null, reason: "Paused while pinging" }
      : pickPreferred(accounts, nowSec);

    const want = desiredPriorities(accounts, pick.preferredId);
    const errors: string[] = [];
    for (const acc of accounts) {
      const target = want.get(acc.id);
      if (target === undefined || acc.priority === target) continue;
      try {
        await this.hub.setPriority(acc.name, target);
        acc.priority = target;
      } catch (err) {
        errors.push(`${acc.email}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const preferred = pick.preferredId ? accounts.find((a) => a.id === pick.preferredId) ?? null : null;
    const changed = this.status.preferredId !== pick.preferredId || this.status.enabled !== opts.enabled;
    // Pings level priorities for a moment; don't log that back and forth.
    if (changed && !opts.level) {
      this.store.addEvent({
        account: preferred?.email ?? "routing",
        action: "system",
        result: preferred
          ? `Routing: new Claude conversations go to ${preferred.email} first (${pick.reason.toLowerCase()})`
          : `Routing: no preferred Claude account (${pick.reason.toLowerCase()})`,
        level: "info",
      });
    }
    if (errors.length > 0) {
      this.store.addEvent({
        account: "routing",
        action: "system",
        result: `Routing: failed to set priority (${errors.join("; ")})`,
        level: "error",
      });
    }

    if (!opts.level) {
      this.status = {
        enabled: opts.enabled,
        preferredId: pick.preferredId,
        preferredEmail: preferred?.email ?? null,
        reason: pick.reason,
        lastAppliedAt: new Date().toISOString(),
        error: errors.length > 0 ? errors.join("; ") : null,
      };
    }
  }
}
