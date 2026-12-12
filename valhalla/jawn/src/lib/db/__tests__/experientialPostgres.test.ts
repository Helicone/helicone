import {
  authUsersTable,
  experientialPostgresConfigErrors,
  listenDatabaseUrl,
  postgresBackend,
  promptBodyColumn,
  promptBodyParams,
  promptBodyValue,
  stripePaymentsSql,
  upsertSystemSettingSql,
} from "../experientialPostgres";

describe("POSTGRES_BACKEND", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("defaults to Helicone's Postgres with every SQL form unchanged", () => {
    delete process.env.POSTGRES_BACKEND;
    expect(postgresBackend()).toBe("helicone");
    expect(authUsersTable()).toBe("auth.users");
    expect(upsertSystemSettingSql()).toContain("ON CONFLICT (name)");
    expect(promptBodyColumn()).toBe("");
    expect(promptBodyValue(5)).toBe("");
    expect(promptBodyParams({ model: "m" })).toEqual([]);
    expect(stripePaymentsSql("$1").join).toContain("stripe.payment_intents");
    expect(listenDatabaseUrl()).toBeUndefined();
    expect(experientialPostgresConfigErrors()).toEqual([]);
  });

  it("refuses an unknown value", () => {
    process.env.POSTGRES_BACKEND = "supabase";
    expect(() => postgresBackend()).toThrow("Unknown POSTGRES_BACKEND");
  });

  it("targets the compatibility schema on Experiential's Postgres", () => {
    process.env.POSTGRES_BACKEND = "experiential";
    process.env.DATABASE_LISTEN_URL = "postgres://listen";
    delete process.env.NEXT_PUBLIC_BETTER_AUTH;
    expect(authUsersTable()).toBe("helicone.users");
    expect(upsertSystemSettingSql()).toBe(
      "SELECT helicone.set_system_setting($1, $2::jsonb)"
    );
    expect(promptBodyColumn()).toContain("prompt_body");
    expect(promptBodyValue(8)).toBe(", $8::jsonb");
    expect(promptBodyParams({ model: "m" })).toEqual(['{"model":"m"}']);
    const payments = stripePaymentsSql("$1");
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
});
