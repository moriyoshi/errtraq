import { describe } from "vitest";
import {
  activeStoreContract,
  archiveStoreContract,
  blobStoreContract,
  kvContract,
  queueContract,
  subjectIndexContract,
} from "./contracts.js";
import { MemoryActiveStore } from "./memory-active.js";
import {
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "./memory-other.js";
import { InMemorySubjectIndex } from "./memory-subject-index.js";
import { FakeClock } from "./shared.js";

activeStoreContract(() => new MemoryActiveStore());
const ttlClock = new FakeClock();
activeStoreContract(() => new MemoryActiveStore(ttlClock, "ttl"), {
  clock: ttlClock,
  advance: (ms) => ttlClock.advance(ms),
});
blobStoreContract(() => new MemoryBlobStore());
describe("BlobStore contract with a scoped prefix", () => {
  blobStoreContract(() => new MemoryBlobStore(), { keyPrefix: "payloads/" });
});
const clock = new FakeClock();
kvContract(() => new MemoryKV(clock), {
  clock,
  advance: (ms) => clock.advance(ms),
});
queueContract(() => new MemoryQueue(clock), {
  clock,
  advance: (ms) => clock.advance(ms),
  deliverPush: async (queue, handler) => {
    if (!(queue instanceof MemoryQueue))
      throw new Error("Expected memory queue");
    await queue.deliverPush(handler);
  },
});
archiveStoreContract(() => new MemoryArchiveStore(), {
  rowDelete: "deletion-vector",
  scan: async (store, needle) => (store as MemoryArchiveStore).scan(needle),
});
subjectIndexContract("memory", () => new InMemorySubjectIndex());
activeStoreContract(
  () => new MemoryActiveStore(undefined, "explicit", { textSearch: true }),
);
// A store without project purge declares it and rejects instead of scanning.
activeStoreContract(
  () => new MemoryActiveStore(undefined, "explicit", { projectPurge: false }),
);
