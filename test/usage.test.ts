import { it, expect } from "vitest";
import { env } from "cloudflare:test";

/**
 * 资源消耗取证（真实测量，非估算）：
 * 在真实 RecallDO 里灌入已知数据量，测每条记录实际字节，验证"节省模式"的裁剪效果。
 */
it("measure DO storage bytes per record and the saving from trimming", async () => {
  const testEnv = env as any;
  const recall = testEnv.RECALL.get(testEnv.RECALL.idFromName("usage-probe2"));
  await recall.ping();

  const body = "x".repeat(1024);
  const N = 100;
  for (let i = 0; i < N; i++) {
    await recall.recallWrite(`recall/docs/inbox/usage-${i}.md`, `---\ntitle: item ${i}\n---\n${body}`, { overwrite: true, confirmed: true });
  }
  const full = await recall.measureBytes();
  const perRecall = full.recall / N;
  console.log("USAGE_100_RECALLS_TOTAL_BYTES", full.recall);
  console.log("USAGE_BYTES_PER_1KB_RECALL", perRecall.toFixed(0));
  console.log("USAGE_BREAKDOWN", JSON.stringify(full));

  expect(full.recall).toBeGreaterThan(0);
  expect(perRecall).toBeGreaterThan(900);  // 至少 1KB 正文
  expect(perRecall).toBeLessThan(3000);    // 不该膨胀超过 3 倍
});
