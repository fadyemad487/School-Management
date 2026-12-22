// Run against an isolated database with DATABASE_URL set explicitly.
import "dotenv/config";
import type { PrismaClient } from "@prisma/client";

let prismaClient: PrismaClient | undefined;

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  let databaseHost = "";
  try {
    databaseHost = databaseUrl ? new URL(databaseUrl).hostname.toLowerCase() : "";
  } catch {}
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(databaseHost)) {
    throw new Error("Use an isolated local database for this benchmark.");
  }
  // Keep this read-only benchmark away from any shared Redis or production runtime settings.
  process.env.ENABLE_REDIS = "false";
  process.env.NODE_ENV = "development";
  delete process.env.REDIS_URL;
  const [{ getOverview }, database] = await Promise.all([
    import("../src/controllers/dashboard.controller"),
    import("../src/config/prisma"),
  ]);
  prismaClient = database.prisma;
  const concurrency = Math.max(1, Math.min(100, Number(process.argv[2]) || 10));
  const rounds = Math.max(1, Math.min(100, Number(process.argv[3]) || 3));
  const section = process.argv[4] || "summary";
  const cacheMode = process.argv[5] === "cold" ? "cold" : "warm";
  const schools = await prismaClient.school.findMany({ take: 20, select: { id: true }, orderBy: { id: "asc" } });
  if (schools.length === 0) throw new Error("Seed representative school data in the isolated local database first.");
  const schoolIds = schools.map((school) => school.id);
  const times: number[] = [];
  const errors: string[] = [];
  let peakConnections = 0;
  let sampling = true;
  const memoryAtStart = process.memoryUsage();
  let peakRss = memoryAtStart.rss;
  let peakHeap = memoryAtStart.heapUsed;
  const sampleMemory = () => {
    const current = process.memoryUsage();
    peakRss = Math.max(peakRss, current.rss);
    peakHeap = Math.max(peakHeap, current.heapUsed);
  };
  const sampleConnections = async () => {
    while (sampling) {
      try {
        const rows = await prismaClient!.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()`;
        peakConnections = Math.max(peakConnections, Number(rows[0].count));
      } catch (error) {
        errors.push(error instanceof Error ? `connection sampler: ${error.message}` : "connection sampler failed");
      }
      sampleMemory();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  sampleMemory();
  const sampler = sampleConnections();
  async function request(round: number, i: number) {
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const req = { schoolId: schoolIds[i % schoolIds.length], userId: `bench-${i % 20}`, query: { period: "last6months", section } } as any;
      if (cacheMode === "cold") req.userId = `bench-${round}-${i}`;
      const res = { setHeader() {}, json() { resolve(); } } as any;
      getOverview(req, res, (err: Error) => { errors.push(err?.message || "request failed"); resolve(); });
    });
    times.push(performance.now() - start);
  }
  const start = performance.now();
  for (let r = 0; r < rounds; r++) {
    await Promise.all(Array.from({ length: concurrency }, (_, i) => request(r, i)));
    sampleMemory();
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number) => Math.round(times[Math.max(0, Math.ceil(times.length * p) - 1)]);
  sampling = false;
  await sampler;
  const memoryAtEnd = process.memoryUsage();
  console.log(JSON.stringify({
    section,
    cacheMode,
    simulatedSchools: schoolIds.length,
    concurrency,
    rounds,
    requests: times.length,
    elapsedMs: Math.round(performance.now() - start),
    p50Ms: percentile(.5),
    p95Ms: percentile(.95),
    databaseConnectionsPeak: peakConnections,
    memoryMb: {
      rssStart: Number((memoryAtStart.rss / 1024 / 1024).toFixed(1)),
      rssPeak: Number((peakRss / 1024 / 1024).toFixed(1)),
      rssEnd: Number((memoryAtEnd.rss / 1024 / 1024).toFixed(1)),
      heapPeak: Number((peakHeap / 1024 / 1024).toFixed(1)),
      heapEnd: Number((memoryAtEnd.heapUsed / 1024 / 1024).toFixed(1)),
    },
    errors: errors.length,
    firstError: errors[0],
  }, null, 2));
  await prismaClient.$disconnect();
}
main().catch(async (err) => { console.error(err.message); await prismaClient?.$disconnect(); process.exitCode = 1; });
