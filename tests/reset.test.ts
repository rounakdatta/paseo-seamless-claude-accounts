import { test } from "node:test";
import assert from "node:assert/strict";
import { resetLabel } from "../client/reset.ts";

const now = new Date(2026, 11, 20, 23, 5).getTime();
const text = {
  language: "en" as const,
  t: (key: string, values?: Record<string, unknown>) => (key === "resetsIn" ? "resets " + values?.time : key),
  relative: () => "in 1 h",
};

test("a window crossing midnight shows both the countdown and local date and time", () => {
  const iso = new Date(2026, 11, 21, 0, 5).toISOString();
  assert.match(resetLabel(iso, now, text)!, /^resets in 1 h · Mon.*Dec.*21.*00:05/);
});

test("a stale reading needs a refresh and a missing deadline stays blank", () => {
  for (const delta of [0, -1000])
    assert.equal(resetLabel(new Date(now + delta).toISOString(), now, text), "resetPassed");
  for (const value of [null, undefined, "invalid"]) assert.equal(resetLabel(value, now, text), null);
});
