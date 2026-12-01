import { server } from "@fierst/c7t";

let activeCleanups = 0;

export const runNdjsonJob = server(async function* (steps: number, delayMs: number) {
  try {
    for (let i = 1; i <= steps; i++) {
      await new Promise((r) => setTimeout(r, delayMs));
      yield { step: i, total: steps, label: `Chunk #${i}` };
    }
    return { finished: true };
  } finally {
    activeCleanups++;
  }
});

export const getCleanupStats = server(async () => ({ activeCleanups }));
