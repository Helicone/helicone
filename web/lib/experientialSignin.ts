import type { GetServerSidePropsContext, Redirect } from "next";

// Helicone's dashboard sign-in after the move to Experiential (design:
// helicone-exports/migration/auth-import-design.md, section 6).
//
// Until Helicone's dashboard is retired, sign-in keeps working here, on
// Helicone's own auth: nothing changes and no session ends. Every US Helicone
// user also has an Experiential account with the same id and email (the auth
// import), so at retirement this one server variable sends Helicone's sign-in
// pages to Experiential's sign-in with the email prefilled, and the person lands
// on the same account and organizations. Unset (the default) does nothing.
// Set it on the US deployment only: EU accounts stay on Helicone's EU stack.
//
//   EXPERIENTIAL_SIGNIN_URL=https://platform.experientiallabs.ai
//
// Rollback: unset the variable.

export type SigninDoor = "signin" | "signup" | "reset" | "sso";

export function experientialSigninTarget(
  base: string | undefined,
  door: SigninDoor,
  email: string | undefined,
): string | null {
  if (!base) return null;
  let origin: URL;
  try {
    origin = new URL(base);
  } catch {
    return null;
  }
  if (
    origin.protocol !== "https:" ||
    origin.pathname !== "/" ||
    origin.search
  ) {
    return null;
  }
  const target = new URL(door === "sso" ? "/auth/sso" : "/signin", origin);
  const prefill = typeof email === "string" ? email.trim() : "";
  if (
    prefill.length > 0 &&
    prefill.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(prefill)
  ) {
    target.searchParams.set("email", prefill);
  }
  return target.toString();
}

export function experientialSigninRedirect(
  context: Pick<GetServerSidePropsContext, "query">,
  door: SigninDoor,
): { redirect: Redirect } | null {
  const email = context.query?.email;
  const destination = experientialSigninTarget(
    process.env.EXPERIENTIAL_SIGNIN_URL,
    door,
    typeof email === "string" ? email : undefined,
  );
  return destination === null
    ? null
    : { redirect: { destination, permanent: false } };
}
