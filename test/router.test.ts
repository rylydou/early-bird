import { describe, expect, test } from "bun:test";
import type { HubClientLike } from "../src/hub.ts";
import { BOOST_PRIORITY, pickPreferred, Router } from "../src/router.ts";
import { Store } from "../src/store.ts";
import type { HubAccount } from "../src/types.ts";

const NOW = 1_800_000_000;
const DAY = 86400;

function claude(
  id: string,
  q: {
    reset7d?: number | null;
    util7d?: number;
    status7d?: string;
    reset5h?: number | null;
    util5h?: number;
    status5h?: string;
    priority?: number;
    disabled?: boolean;
  } = {}
): HubAccount {
  return {
    id,
    name: `${id}.json`,
    provider: "claude",
    email: `${id}@example.com`,
    disabled: q.disabled ?? false,
    status: "active",
    unavailable: false,
    priority: q.priority ?? 0,
    quota: {
      kind: "claude",
      reset5h: q.reset5h === undefined ? NOW + 3600 : q.reset5h,
      utilization5h: q.util5h ?? 0.2,
      status5h: q.status5h ?? "allowed",
      reset7d: q.reset7d === undefined ? NOW + 3 * DAY : q.reset7d,
      utilization7d: q.util7d ?? 0.5,
      status7d: q.status7d ?? "allowed",
      observedAt: null,
      windowRunning: true,
    },
  };
}

describe("pickPreferred", () => {
  test("prefers the account whose weekly limit resets soonest", () => {
    const pick = pickPreferred([claude("a", { reset7d: NOW + 3 * DAY }), claude("b", { reset7d: NOW + 2 * 3600, util7d: 0.9 })], NOW);
    expect(pick.preferredId).toBe("b");
  });

  test("skips an account at its weekly or 5-hour limit", () => {
    const weekly = pickPreferred([claude("a"), claude("b", { reset7d: NOW + 3600, util7d: 1 })], NOW);
    expect(weekly.preferredId).toBe("a");
    const fiveHour = pickPreferred([claude("a"), claude("b", { reset7d: NOW + 3600, status5h: "rejected" })], NOW);
    expect(fiveHour.preferredId).toBe("a");
  });

  test("a 5-hour limit that already reset doesn't block", () => {
    const pick = pickPreferred([claude("a"), claude("b", { reset7d: NOW + 3600, reset5h: NOW - 60, util5h: 1, status5h: "rejected" })], NOW);
    expect(pick.preferredId).toBe("b");
  });

  test("an account whose week already reset ranks last", () => {
    const pick = pickPreferred([claude("a", { reset7d: NOW - 60, util7d: 0.95 }), claude("b", { reset7d: NOW + 5 * DAY })], NOW);
    expect(pick.preferredId).toBe("b");
  });

  test("no boost on a tie, without reset data, or with one account", () => {
    expect(pickPreferred([claude("a", { reset7d: NOW + DAY }), claude("b", { reset7d: NOW + DAY + 30 })], NOW).preferredId).toBeNull();
    expect(pickPreferred([claude("a", { reset7d: null }), claude("b", { reset7d: null })], NOW).preferredId).toBeNull();
    expect(pickPreferred([claude("a"), claude("b", { disabled: true })], NOW).preferredId).toBeNull();
  });
});

describe("Router", () => {
  function setup() {
    const calls: Array<[string, number]> = [];
    const hub = {
      async setPriority(name: string, priority: number) {
        calls.push([name, priority]);
      },
    } as unknown as HubClientLike;
    return { calls, router: new Router(hub, new Store(":memory:")) };
  }

  test("only patches accounts whose priority changes", async () => {
    const { calls, router } = setup();
    const accounts = [claude("a"), claude("b", { reset7d: NOW + 3600 })];
    await router.apply(accounts, { enabled: true, nowSec: NOW });
    expect(calls).toEqual([["b.json", BOOST_PRIORITY]]);
    await router.apply(accounts, { enabled: true, nowSec: NOW });
    expect(calls.length).toBe(1);
    expect(router.getStatus().preferredEmail).toBe("b@example.com");
  });

  test("levelling and turning off reset priorities to 0", async () => {
    const { calls, router } = setup();
    const accounts = [claude("a"), claude("b", { reset7d: NOW + 3600, priority: BOOST_PRIORITY })];
    await router.apply(accounts, { enabled: true, level: true, nowSec: NOW });
    expect(calls).toEqual([["b.json", 0]]);
    // Levelling doesn't change the shown status
    expect(router.getStatus().lastAppliedAt).toBeNull();
    accounts[1].priority = BOOST_PRIORITY;
    await router.apply(accounts, { enabled: false, nowSec: NOW });
    expect(calls).toEqual([["b.json", 0], ["b.json", 0]]);
    expect(router.getStatus().enabled).toBe(false);
  });
});
