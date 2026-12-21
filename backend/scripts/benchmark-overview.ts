// Run against an isolated database with DATABASE_URL set explicitly.
import { getOverview } from "../src/controllers/dashboard.controller";
import { prisma } from "../src/config/prisma";

async function main() {
  if (!process.env.DATABASE_URL || !/127\.0\.0\.1|localhost/.test(process.env.DATABASE_URL)) {
    throw new Error("Use an isolated local database for this benchmark.");
  }
  const concurrency = Math.max(1, Math.min(100, Number(process.argv[2]) || 10));
  const rounds = Math.max(1, Math.min(100, Number(process.argv[3]) || 3));
  const section = process.argv[4] || "summary";
  const times: number[] = [];
  const errors: string[] = [];
  let peakConnections = 0;
  let sampling = true;
  const sampleConnections = async () => {
    while (sampling) {
      const rows = await prisma.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()`;
      peakConnections = Math.max(peakConnections, Number(rows[0].count));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const sampler = sampleConnections();
  async function request(i: number) {
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const req = { schoolId: `school-${i % 20 + 1}`, userId: `bench-${i % 20}`, query: { period: "last6months", section } } as any;
      const res = { setHeader() {}, json() { resolve(); } } as any;
      getOverview(req, res, (err: Error) => { errors.push(err?.message || "request failed"); resolve(); });
    });
    times.push(performance.now() - start);
  }
  const start = performance.now();
  for (let r = 0; r < rounds; r++) await Promise.all(Array.from({ length: concurrency }, (_, i) => request(i)));
  times.sort((a, b) => a - b);
  const percentile = (p: number) => Math.round(times[Math.max(0, Math.ceil(times.length * p) - 1)]);
  sampling = false;
  await sampler;
  console.log(JSON.stringify({ section, concurrency, requests: times.length, elapsedMs: Math.round(performance.now() - start), p50Ms: percentile(.5), p95Ms: percentile(.95), peakDatabaseConnections: peakConnections, errors: errors.length, firstError: errors[0] }, null, 2));
  await prisma.$disconnect();
}
main().catch(async (err) => { console.error(err.message); await prisma.$disconnect(); process.exitCode = 1; });
