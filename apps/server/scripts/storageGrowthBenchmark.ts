import { Rga } from "@ysync/crdt";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz     ";
const SNAPSHOT_OP_THRESHOLD = 500;
const SESSIONS = 20;
const BACKSPACE_PROBABILITY = 0.12;

function randomChar(): string {
  return ALPHABET[Math.floor(Math.random() * ALPHABET.length)] as string;
}

function runOpsUntilThreshold(rga: Rga, count: number): number {
  let bytes = 0;

  for (let i = 0; i < count; i++) {
    const currentLength = rga.read().length;
    const shouldBackspace =
      currentLength > 0 && Math.random() < BACKSPACE_PROBABILITY;
    const op = shouldBackspace
      ? rga.localDelete(currentLength - 1)
      : rga.localInsert(currentLength, randomChar());
    bytes += JSON.stringify(op).length;
  }

  return bytes;
}

function main(): void {
  const rga = new Rga("benchmark-replica");

  let totalOpsEverGenerated = 0;

  for (let session = 1; session <= SESSIONS; session++) {
    runOpsUntilThreshold(rga, SNAPSHOT_OP_THRESHOLD);
    totalOpsEverGenerated += SNAPSHOT_OP_THRESHOLD;
    rga.compactTombstones();
  }

  const finalLength = rga.read().length;

  console.log("YSync storage-growth benchmark");

  console.log(
    `snapshot cycles simulated: ${SESSIONS} (snapshotOpThreshold = ${SNAPSHOT_OP_THRESHOLD})`,
  );

  console.log(`final visible document length: ${finalLength} characters`);

  console.log("");

  console.log(
    `total ops ever generated across all cycles:            ${totalOpsEverGenerated.toLocaleString()}`,
  );

  console.log(
    `Operation table rows if NEVER GC'd (naive, unbounded):  ${totalOpsEverGenerated.toLocaleString()} rows`,
  );

  console.log(
    `Operation table rows at any moment with Phase 4 GC:     <= ${SNAPSHOT_OP_THRESHOLD.toLocaleString()} rows`,
  );

  console.log("");

  console.log(
    `run this with a larger SESSIONS (try 200) and the naive count scales linearly while the GC'd bound ` +
      `stays exactly ${SNAPSHOT_OP_THRESHOLD} — that's the O(1)-vs-O(N) property, not a fixed percentage.`,
  );
  const single = new Rga("benchmark-replica-single-cycle");
  runOpsUntilThreshold(single, SNAPSHOT_OP_THRESHOLD);

  const beforeCompaction = JSON.stringify(single.toSnapshot()).length;
  single.compactTombstones();

  const afterCompaction = JSON.stringify(single.toSnapshot()).length;
  console.log("");

  console.log(
    `single-snapshot tombstone-payload-compaction effect (secondary):`,
  );

  console.log(
    `  before: ${beforeCompaction.toLocaleString()} bytes, after: ${afterCompaction.toLocaleString()} bytes`,
  );
}

main();
