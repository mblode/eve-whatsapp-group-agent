import { main, shutdown } from "./index.js";

/**
 * The process entry (`npm start`). index.ts only exports `main` and `shutdown`,
 * so a test can import it without connecting or exiting.
 */
const stop = async (signal: string): Promise<void> => {
  await shutdown(signal);
  process.exit(0);
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

try {
  await main();
} catch (error) {
  console.error("fatal", error);
  process.exit(1);
}
