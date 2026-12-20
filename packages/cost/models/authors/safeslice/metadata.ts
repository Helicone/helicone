/**
 * SafeSlice metadata
 */

import type { AuthorMetadata } from "../../types";
import { safesliceModels } from "./index";

export const safesliceMetadata = {
  modelCount: Object.keys(safesliceModels).length,
  supported: true,
} satisfies AuthorMetadata;
