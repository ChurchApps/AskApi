import { test } from "node:test";
import assert from "node:assert/strict";
import { AwsHelper, EnvironmentBase } from "@churchapps/apihelper";
import { Environment } from "./Environment.js";

test("Ask initializes its API clients and authentication without a database secret", async (t) => {
  delete process.env.CONNECTION_STRING;
  const reads: string[] = [];
  t.mock.method(AwsHelper, "readParameter", async (name: string) => {
    reads.push(name);
    return "test-only";
  });
  await Environment.init("demo");
  assert.ok(EnvironmentBase.jwtSecret);
  assert.ok(Environment.apiHosts().membershipapi);
  assert.ok(!reads.some((name) => name.endsWith("/connectionString")));
});
