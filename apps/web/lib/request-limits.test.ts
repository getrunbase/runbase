import { test } from "node:test";
import assert from "node:assert/strict";
import { ipKey, warnFailOpen } from "./request-limits";

test("fail-open warning: at most one per minute", () => {
  const calls: unknown[] = [];
  const log = { warn: (...a: unknown[]) => void calls.push(a) } as never;
  const t0 = 1_000_000_000;
  assert.equal(warnFailOpen(new Error("down"), t0, log), true);
  assert.equal(warnFailOpen(new Error("down"), t0 + 30_000, log), false);
  assert.equal(warnFailOpen(new Error("down"), t0 + 60_000, log), true);
  assert.equal(calls.length, 2);
});

test("ipKey: IPv6 grouped by /64, IPv4 unchanged", () => {
  assert.equal(ipKey("1.2.3.4"), "1.2.3.4");
  assert.equal(ipKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:0db8:0001:0002:ffff:0:0:9"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("::ffff:1.2.3.4"), "::ffff:1.2.3.4");
});
