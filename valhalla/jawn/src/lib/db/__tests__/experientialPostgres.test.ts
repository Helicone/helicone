import {
  authUsersTable,
  currentPostgresMode,
  experientialPostgresConfigErrors,
  isExperientialPostgres,
  listenDatabaseUrl,
  postgresBackend,
  promptBodyColumn,
  promptBodyParams,
  promptBodyValue,
  runWithPostgresMode,
  setPoolerModeReaderForTests,
  stripePaymentsSql,
  upsertSystemSettingSql,
} from "../experientialPostgres";
import {
  PoolerModeReader,
  PostgresModeUnknownError,
} from "../../../../../../packages/common/postgres/poolerMode";

describe("POSTGRES_BACKEND", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    setPoolerModeReaderForTests(null);
  });

  it("defaults to Helicone's Postgres with every SQL form unchanged", () => {
    delete process.env.POSTGRES_BACKEND;
    expect(postgresBackend()).toBe("helicone");
    expect(currentPostgresMode()).toBe("helicone");
    expect(authUsersTable("helicone")).toBe("auth.users");
    expect(upsertSystemSettingSql("helicone")).toContain("ON CONFLICT (name)");
    expect(promptBodyColumn("helicone")).toBe("");
    expect(promptBodyValue("helicone", 5)).toBe("");
    expect(promptBodyParams("helicone", { model: "m" })).toEqual([]);
    expect(stripePaymentsSql("helicone", "$1").join).toContain("stripe.payment_intents");
    expect(listenDatabaseUrl()).toBeUndefined();
    expect(experientialPostgresConfigErrors()).toEqual([]);
  });

  it("refuses an unknown value", () => {
    process.env.POSTGRES_BACKEND = "supabase";
    expect(() => postgresBackend()).toThrow("Unknown POSTGRES_BACKEND");
  });

  it("builds the compatibility schema's SQL in experiential mode", () => {
    process.env.POSTGRES_BACKEND = "experiential";
    process.env.DATABASE_LISTEN_URL = "postgres://listen";
    delete process.env.NEXT_PUBLIC_BETTER_AUTH;
    expect(currentPostgresMode()).toBe("experiential");
    expect(authUsersTable("experiential")).toBe("helicone.users");
    expect(upsertSystemSettingSql("experiential")).toBe(
      "SELECT helicone.set_system_setting($1, $2::jsonb)"
    );
    expect(promptBodyColumn("experiential")).toContain("prompt_body");
    expect(promptBodyValue("experiential", 8)).toBe(", $8::jsonb");
    expect(promptBodyParams("experiential", { model: "m" })).toEqual(['{"model":"m"}']);
    const payments = stripePaymentsSql("experiential", "$1");
    expect(payments.join).toBe("");
    expect(payments.columns).not.toContain("stripe.");
    expect(listenDatabaseUrl()).toBe("postgres://listen");
    expect(experientialPostgresConfigErrors()).toEqual([]);
  });

  it("refuses Better Auth and a missing LISTEN connection at boot", () => {
    process.env.POSTGRES_BACKEND = "experiential";
    process.env.NEXT_PUBLIC_BETTER_AUTH = "true";
    delete process.env.DATABASE_LISTEN_URL;
    expect(experientialPostgresConfigErrors()).toHaveLength(2);
    expect(() => listenDatabaseUrl()).toThrow("DATABASE_LISTEN_URL");
  });

  it("pooler mode needs the listen URL and the read token", () => {
    process.env.POSTGRES_BACKEND = "pooler";
    delete process.env.DATABASE_LISTEN_URL;
    delete process.env.POSTGRES_POOLER_READ_TOKEN;
    delete process.env.NEXT_PUBLIC_BETTER_AUTH;
    expect(experientialPostgresConfigErrors()).toHaveLength(2);
  });

  it("pooler mode reads the live mode, never guesses, and a scope pins it", async () => {
    process.env.POSTGRES_BACKEND = "pooler";
    let answer: unknown = null;
    const reader = new PoolerModeReader({
      readState: async () => answer as never,
      log: () => undefined,
    });
    setPoolerModeReaderForTests(reader);
    expect(() => currentPostgresMode()).toThrow(PostgresModeUnknownError);

    answer = { mode: "experiential", paused: false, epoch: 1 };
    await reader.poll();
    expect(isExperientialPostgres()).toBe(true);

    answer = { mode: "helicone", paused: true, epoch: 2 };
    await reader.poll();
    expect(currentPostgresMode()).toBe("helicone");
    expect(runWithPostgresMode("experiential", () => currentPostgresMode())).toBe(
      "experiential"
    );
  });
});
