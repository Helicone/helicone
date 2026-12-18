// For legacy adapters for now lets just convert to the old filter node

import {
  FilterNode,
  FilterBranch,
  FilterLeaf,
} from "./filterDefs";
import {
  FilterExpression,
  ConditionExpression,
  AndExpression,
  OrExpression,
  FieldSpec,
} from "./types";

/**
 * Maps the new FilterAST operator names to the legacy operator names
 */
const operatorMap: Record<string, string> = {
  eq: "equals",
  neq: "not-equals",
  is: "equals",
  gt: "gt",
  gte: "gte",
  lt: "lt",
  lte: "lte",
  like: "like",
  ilike: "ilike",
  contains: "contains",
  // Add more mappings as needed
};

/**
 * Checks if a field name should be treated as a property
 * This includes both explicitly marked properties and keys that follow property naming conventions
 */
function isPropertyField(field: FieldSpec): boolean {
  if (String(field.column) === "helicone-score-feedback") {
    return false;
  }

  // Explicitly marked as property
  if (field.subtype === "property") {
    return true;
  }

  // Check if the column name contains hyphens, which is a common pattern for properties
  // like "Helicone-Session-Name"
  if (typeof field.column === "string" && field.column.includes("-")) {
    return true;
  }

  return false;
}

/**
 * Converts a field specification to the appropriate table name for the legacy filter
 */
function getTableFromField(field: FieldSpec): string {
  // Default to request_response_rmt
  const table = field.table || "request_response_rmt";

  // Map tables to legacy names
  switch (table) {
    case "request_response_rmt":
      return "request_response_rmt";
    // Add more mappings as needed
    default:
      return table;
  }
}

/**
 * Converts a new FilterExpression to the legacy FilterNode format
 *
 * @param filter - The new filter expression to convert (can be object, string, or null)
 * @returns The equivalent legacy filter node
 */
export function toFilterNode(
  filter: FilterExpression | string | null,
): FilterNode {
  // Handle null or undefined filter
  if (!filter) {
    return {} as FilterLeaf;
  }

  // Handle string input (JSON string)
  if (typeof filter === "string") {
    try {
      filter = JSON.parse(filter) as FilterExpression;
    } catch (error) {
      console.error("Failed to parse filter JSON string:", filter);
      throw new Error("Invalid filter JSON string: " + filter);
    }
  }

  // Ensure filter is an object with a type property
  if (
    typeof filter !== "object" ||
    !filter ||
    typeof filter.type !== "string"
  ) {
    console.error("Invalid filter object:", filter);
    throw new Error("Invalid filter object: " + JSON.stringify(filter));
  }

  // Handle "all" expression
  if (filter.type === "all") {
    return {} as FilterLeaf;
  }

  // Handle condition expression
  if (filter.type === "condition") {
    const condition = filter as ConditionExpression;

    // Validate condition structure
    if (
      !condition.field ||
      !condition.operator ||
      condition.value === undefined
    ) {
      console.error("Invalid condition structure:", condition);
      throw new Error(
        "Invalid condition structure: " + JSON.stringify(condition),
      );
    }

    // Special-case: map virtual UI field "ai_gateway" to request_referrer mapping
    if (
      condition.field.table === "request_response_rmt" &&
      String(condition.field.column) === "ai_gateway"
    ) {
      const isGateway = String(condition.value) === "true";
      const referrerValue = isGateway ? "ai-gateway" : "__empty__";
      const result: FilterLeaf = {
        request_response_rmt: {
          request_referrer: {
            equals: referrerValue,
          },
        },
      };
      return result;
    }

    const table = getTableFromField(condition.field);
    const operator = operatorMap[condition.operator] || condition.operator;

    // Handle property with key
    if (
      condition.field.subtype === "property" &&
      condition.field.valueMode === "value" &&
      condition.field.key
    ) {
      // Create a nested structure for properties under request_response_rmt
      const result: FilterLeaf = {
        [table]: {
          properties: {
            [condition.field.key]: {
              [operator]: condition.value,
            },
          },
        },
      };

      return result;
    }

    // Handle property-like column names (e.g., "Helicone-Session-Name")
    if (isPropertyField(condition.field)) {
      // Use the column name as the property key
      const propertyKey = condition.field.column.toString();

      // Create a nested structure for properties under request_response_rmt
      const result: FilterLeaf = {
        [table]: {
          properties: {
            [propertyKey]: {
              [operator]: condition.value,
            },
          },
        },
      };

      return result;
    }

    // Handle score with key
    if (
      condition.field.subtype === "score" &&
      condition.field.valueMode === "value" &&
      condition.field.key
    ) {
      // Create a nested structure for scores under request_response_rmt
      const result: FilterLeaf = {
        [table]: {
          scores: {
            [condition.field.key]: {
              [operator]: condition.value,
            },
          },
        },
      };

      return result;
    }

    // Handle regular column condition
    const result: FilterLeaf = {
      [table]: {
        [condition.field.column]: {
          [operator]: condition.value,
        },
      },
    };

    return result;
  }

  // Handle AND expression
  if (filter.type === "and") {
    const andExpr = filter as AndExpression;

    // Validate AND expression structure
    if (!Array.isArray(andExpr.expressions)) {
      console.error("Invalid AND expression structure:", andExpr);
      throw new Error(
        "Invalid AND expression structure: " + JSON.stringify(andExpr),
      );
    }

    // If there are no expressions, return "all"
    if (andExpr.expressions.length === 0) {
      return {} as FilterLeaf;
    }

    // If there's only one expression, convert it directly
    if (andExpr.expressions.length === 1) {
      return toFilterNode(andExpr.expressions[0]);
    }

    // Convert the first expression
    const left = toFilterNode(andExpr.expressions[0]);

    // Convert the rest of the expressions as a nested AND
    const right = toFilterNode({
      type: "and",
      expressions: andExpr.expressions.slice(1),
    });

    // Create the branch
    const result: FilterBranch = {
      left,
      operator: "and",
      right,
    };

    return result;
  }

  // Handle OR expression
  if (filter.type === "or") {
    const orExpr = filter as OrExpression;

    // Validate OR expression structure
    if (!Array.isArray(orExpr.expressions)) {
      console.error("Invalid OR expression structure:", orExpr);
      throw new Error(
        "Invalid OR expression structure: " + JSON.stringify(orExpr),
      );
    }

    if (orExpr.expressions.length === 0) {
      return {} as FilterLeaf;
    }

    // If there's only one expression, convert it directly
    if (orExpr.expressions.length === 1) {
      return toFilterNode(orExpr.expressions[0]);
    }

    // Convert the first expression
    const left = toFilterNode(orExpr.expressions[0]);

    // Convert the rest of the expressions as a nested OR
    const right = toFilterNode({
      type: "or",
      expressions: orExpr.expressions.slice(1),
    });

    // Create the branch
    const result: FilterBranch = {
      left,
      operator: "or",
      right,
    };

    return result;
  }

  console.error("Unknown filter type:", filter);
  throw new Error("Unknown filter type: " + JSON.stringify(filter));
}
