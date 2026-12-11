/**
 * Owner decision (Silen, 2026-12-10): wallets of organizations with a credit
 * line are PAUSED in the move to Experiential. Such a wallet is never handed
 * off; it keeps running on Helicone's wallet exactly as today (escrows, the
 * credit line, invoices from Helicone's spend). The other below-zero wallets
 * (overspent, no credit line) follow the normal handoff rules.
 *
 * "Has a credit line" is the same fact the AI gateway admits against: the
 * organization allows a negative balance AND carries a credit limit above zero
 * (AttemptExecutor's creditLine). A failed lookup is treated as unknown, and
 * an unknown org is never handed off (fail closed).
 */
export const CREDIT_LINE_PAUSED = "credit_line_paused";

export interface OrgCreditLine {
  allowNegativeBalance: boolean | null;
  creditLimit: number | null;
}

export function hasCreditLine(org: OrgCreditLine): boolean {
  return org.allowNegativeBalance === true && (org.creditLimit ?? 0) > 0;
}

export const CREDIT_LINE_PAUSED_MESSAGE =
  "This organization has a credit line: its wallet stays on Helicone (credit-line wallets are paused in the move)";
