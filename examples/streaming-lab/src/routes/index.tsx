import { head } from "@fierst/c7t";
import { getCleanupStats, runNdjsonJob } from "../server/stream.server.ts";

export async function* SlowSummaryPanel() {
  yield <p class="skeleton">Loading summary...</p>;
  await new Promise((r) => setTimeout(r, 10));
  return () => <p class="summary-ready">Summary Ready (Streamed Out-of-Order)</p>;
}

export default function* StreamingLabHome() {
  let chunks: string[] = [];
  let running = false;
  let stopFlag = false;
  let cleanups = 0;

  head({ title: "Construct Streaming Lab" });

  return () => (
    <main>
      <h1>Streaming Lab</h1>
      <SlowSummaryPanel />
      <div>
        <button
          id="start-stream"
          type="button"
          disabled={running}
          onClick={async () => {
            if (running) return;
            running = true;
            stopFlag = false;
            chunks = [];
            try {
              for await (const frame of runNdjsonJob(6, 15)) {
                chunks = [...chunks, frame.label];
                if (stopFlag) break;
              }
            } finally {
              running = false;
              const stats = await getCleanupStats();
              cleanups = stats.activeCleanups;
            }
          }}
        >
          Start Stream
        </button>
        <button id="stop-stream" type="button" onClick={() => (stopFlag = true)}>
          Stop
        </button>
      </div>
      <output id="stream-output">{chunks.join(", ")}</output>
      <p id="cleanup-count">Cleanups: {cleanups}</p>
    </main>
  );
}
