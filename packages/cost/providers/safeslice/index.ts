import { ModelRow } from "../../interfaces/Cost";

export const costs: ModelRow[] = [
  {
    model: {
      operator: "equals",
      value: "safeslice/safeslice-v2",
    },
    cost: {
      prompt_token: 0.00000001,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "safeslice-v2",
    },
    cost: {
      prompt_token: 0.00000001,
      completion_token: 0,
    },
  },
];
