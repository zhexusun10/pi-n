import assert from "node:assert/strict";
import test from "node:test";
import { report } from "../report.mjs";

test("only approved work appears on the invoice", () => {
  assert.deepEqual(report([
    { team: "ops", status: "pending", minutes: 13 },
    { team: "qa", status: "rejected", minutes: 5 },
  ]), []);
});

test("combines slots and returns teams in name order", () => {
  assert.deepEqual(report([
    { team: "tools", status: "approved", minutes: 8 },
    { team: "api", status: "approved", minutes: 12 },
    { team: "tools", status: "approved" },
  ]), [
    { team: "api", minutes: 12 },
    { team: "tools", minutes: 38 },
  ]);
});
