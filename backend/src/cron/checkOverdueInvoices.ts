import { prisma } from "../config/prisma";

const BATCH_SIZE = 250;
const INTERVAL_MS = 60 * 60 * 1000;

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

/** Lock student and parent credentials only when every dated unpaid invoice is overdue. */
export async function checkOverdueInvoices() {
  const now = new Date();
  console.log(`[CRON] Checking overdue invoices at ${now.toISOString()}...`);

  try {
    // Let PostgreSQL find eligible students without loading every invoice and family relation.
    const students = await prisma.student.findMany({
      where: {
        invoices: {
          some: { status: { not: "PAID" }, dueDate: { not: null } },
          none: { status: { not: "PAID" }, dueDate: { gt: now } },
        },
      },
      select: { id: true, fatherId: true, motherId: true, guardianId: true },
    });

    if (students.length === 0) {
      console.log("[CRON] No overdue student accounts found.");
      return;
    }

    const studentIds = students.map((student) => student.id);
    const parentIds = [...new Set(students.flatMap((student) => [
      student.fatherId,
      student.motherId,
      student.guardianId,
    ]).filter((id): id is string => Boolean(id)))];

    let lockedStudents = 0;
    let lockedParents = 0;

    for (const batch of chunks(studentIds, BATCH_SIZE)) {
      const result = await prisma.appCredential.updateMany({
        where: { studentId: { in: batch }, isActive: true },
        data: { isActive: false },
      });
      lockedStudents += result.count;
    }

    for (const batch of chunks(parentIds, BATCH_SIZE)) {
      const result = await prisma.appCredential.updateMany({
        where: { parentId: { in: batch }, isActive: true },
        data: { isActive: false },
      });
      lockedParents += result.count;
    }

    console.log(`[CRON] Done. Locked ${lockedStudents} student accounts and ${lockedParents} parent accounts.`);
  } catch (error) {
    console.error("[CRON] Error checking overdue invoices:", error);
  }
}

/** Run once on startup and schedule the next pass after each run completes. */
export function startOverdueChecker() {
  const scheduleNextRun = () => {
    setTimeout(async () => {
      await checkOverdueInvoices();
      scheduleNextRun();
    }, INTERVAL_MS);
  };

  void checkOverdueInvoices().finally(scheduleNextRun);
  console.log("[CRON] Overdue invoice checker started. Interval: every hour.");
}
