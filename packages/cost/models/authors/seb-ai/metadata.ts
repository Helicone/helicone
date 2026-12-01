import type { AuthorMetadata } from "../../types";
import { sebaiModels } from "./index";

export const sebaiMetadata = {
  modelCount: Object.keys(sebaiModels).length,
  supported: true,
} satisfies AuthorMetadata;





