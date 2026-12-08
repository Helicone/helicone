import { TracedController } from "../tracing";
import { err, ok, Result } from "../../../packages/common/result";

const format = (e: { code?: string; message: string }) =>
  `${e.code ? `[${e.code}] ` : ""}${e.message}`;

class FakeController {
  status = 0;
  setStatus(status: number) {
    this.status = status;
  }

  // As the HQL controller does: it formats its own error and sets its status.
  @TracedController("test.formatted", { formatError: format })
  async formatted(): Promise<Result<number, string>> {
    this.setStatus(400);
    return err("[HQL_SYNTAX_ERROR] Syntax error near FROM");
  }

  @TracedController("test.structured", { formatError: format })
  async structured(): Promise<Result<number, any>> {
    return err({ code: "QUERY_TIMEOUT", message: "too slow", statusCode: 408 });
  }

  @TracedController("test.thrown", { formatError: format })
  async thrown(): Promise<Result<number, string>> {
    throw new Error("boom");
  }

  @TracedController("test.ok", { formatError: format, successStatus: 200 })
  async fine(): Promise<Result<number, string>> {
    return ok(1);
  }
}

describe("TracedController", () => {
  it("passes a controller's own formatted error through, never 'undefined'", async () => {
    const controller = new FakeController();
    const result = await controller.formatted();
    expect(result.error).toBe("[HQL_SYNTAX_ERROR] Syntax error near FROM");
    expect(controller.status).toBe(400);
  });

  it("formats a structured error and takes its status", async () => {
    const controller = new FakeController();
    const result = await controller.structured();
    expect(result.error).toBe("[QUERY_TIMEOUT] too slow");
    expect(controller.status).toBe(408);
  });

  it("formats a thrown error", async () => {
    const controller = new FakeController();
    expect((await controller.thrown()).error).toBe("boom");
    expect(controller.status).toBe(500);
  });

  it("passes success through", async () => {
    const controller = new FakeController();
    expect(await controller.fine()).toEqual(ok(1));
    expect(controller.status).toBe(200);
  });
});
