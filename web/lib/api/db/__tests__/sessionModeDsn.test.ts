// Run with: npx tsx --test lib/api/db/__tests__/sessionModeDsn.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sessionModeDsnError } from "../experientialPostgres";

const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;

const supavisorSession = "postgresql://u:p@aws-1-us-west-2.pooler.supabase.com:5432/postgres";
const supavisorTransaction = "postgresql://u:p@aws-1-us-west-2.pooler.supabase.com:6543/postgres";
const pooler = "postgres://u:p@helicone-sql-pooler:6432/helicone";

describe("web never takes a session-mode DSN on Experiential's Postgres", () => {
  it("refuses Supavisor session mode on experiential and pooler backends", () => {
    for (const backend of ["experiential", "pooler"]) {
      assert.match(
        sessionModeDsnError(supavisorSession, env({ POSTGRES_BACKEND: backend })) ?? "",
        /session mode/,
      );
      assert.equal(sessionModeDsnError(supavisorTransaction, env({ POSTGRES_BACKEND: backend })), null);
      assert.equal(sessionModeDsnError(pooler, env({ POSTGRES_BACKEND: backend })), null);
    }
  });

  it("leaves Helicone's own deployment alone", () => {
    assert.equal(sessionModeDsnError(supavisorSession, env({})), null);
    assert.equal(sessionModeDsnError(supavisorSession, env({ POSTGRES_BACKEND: "helicone" })), null);
  });
});
