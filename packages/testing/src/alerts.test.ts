import { alertEvaluationContract, alertPipelineSuite } from "./alerts.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { FakeClock } from "./shared.js";

alertEvaluationContract("memory KV", async () => {
  const clock = new FakeClock();
  return { kv: new MemoryKV(clock), clock };
});
alertPipelineSuite("memory", async () => new MemoryActiveStore());
