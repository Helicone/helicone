import { HeliconeTemplateManager } from "../../prompts/templates";

describe("HeliconeTemplateManager falsy input values", () => {
  it("substitutes 0, false and empty string in a text template", () => {
    const result = HeliconeTemplateManager.substituteVariables(
      "count={{hc:count:number}} flag={{hc:flag:boolean}} name=[{{hc:name:string}}]",
      { count: 0, flag: false, name: "" },
      {}
    );

    expect(result).toEqual({
      success: true,
      result: "count=0 flag=false name=[]",
    });
  });

  it("accepts 0 and false in a JSON template and keeps their types", () => {
    const result = HeliconeTemplateManager.substituteVariablesJSON(
      {
        count: "{{hc:count:number}}",
        flag: "{{hc:flag:boolean}}",
        label: "items: {{hc:count:number}}",
      },
      { count: 0, flag: false }
    );

    expect(result).toEqual({
      success: true,
      result: { count: 0, flag: false, label: "items: 0" },
    });
  });

  it("still leaves missing variables untouched in a text template", () => {
    const result = HeliconeTemplateManager.substituteVariables(
      "count={{hc:count:number}}",
      {},
      {}
    );

    expect(result).toEqual({
      success: true,
      result: "count={{hc:count:number}}",
    });
  });

  it("rejects a blank string for a number variable", () => {
    const result = HeliconeTemplateManager.substituteVariables(
      "count={{hc:count:number}}",
      { count: "" },
      {}
    );

    expect(result.success).toBe(false);
  });

  it("still rejects a missing variable in a JSON template", () => {
    const result = HeliconeTemplateManager.substituteVariablesJSON(
      { count: "{{hc:count:number}}" },
      {}
    );

    expect(result.success).toBe(false);
  });
});
