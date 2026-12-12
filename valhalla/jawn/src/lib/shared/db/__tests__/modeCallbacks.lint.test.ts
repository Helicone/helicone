/**
 * Lint: what a runInMode callback may await. A transaction behind the switch
 * pooler must hold its connection only for its own statements: anything else
 * (S3, HTTP, ClickHouse, Stripe, Slack, GoTrue, hashing) makes every pause wait
 * for it, and a second pool checkout deadlocks under a pause. A new await in a
 * callback fails here until it is either moved out (or into afterCommit) or
 * reviewed into ALLOWED as a helper that only runs statements on the
 * transaction (dbExecute / dbTx).
 */
import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "../../../..");
const ALLOWED = new Set([
  "dbExecute", "dbExecuteInMode", "dbTx", "runInMode", "afterCommit",
  // Reviewed helpers: statements only, through dbExecute / dbTx.
  "this.isOwnedDataset", "this.getTodayRowCount", "this.setPromptVersionEnvironment",
  "this.createPromptInputKeys", "authCheckThrow",
]);

function files(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name === "__tests__" || name === "tsoa-build" || name === "node_modules") continue;
    if (fs.statSync(full).isDirectory()) files(full, out);
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

function violations(): string[] {
  const found: string[] = [];
  for (const file of files(SRC)) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes("runInMode(")) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(sf) === "runInMode" && node.arguments[0]) {
        const inner = (n: ts.Node) => {
          if (ts.isAwaitExpression(n)) {
            const callee = n.expression.getText(sf).split("(")[0].split("<")[0].replace(/\s+/g, "");
            if (!ALLOWED.has(callee) && !callee.startsWith("t.")) {
              const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
              found.push(`${path.relative(SRC, file)}:${line} awaits ${callee}`);
            }
          }
          ts.forEachChild(n, inner);
        };
        inner(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return found;
}

describe("runInMode callbacks", () => {
  test("await only statements on their own transaction", () => {
    expect(violations()).toEqual([]);
  });
});
