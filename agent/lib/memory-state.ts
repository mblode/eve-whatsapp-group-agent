import { defineState } from "eve/context";

/**
 * Whether this session's prompt was built from memory that was really read. The
 * prompt sets it (`agent/instructions.ts`) and `save-memory` checks it: a save
 * replaces a whole category, so it is only safe once the model has seen what is
 * there. Starts false, so anything that goes wrong on the way refuses the save.
 */
export const memoryWasRead = defineState(
  "whatsapp.memory-was-read",
  () => false
);
