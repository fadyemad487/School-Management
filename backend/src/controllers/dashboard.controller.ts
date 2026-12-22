import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { overviewKey, readOverview, writeOverview, refreshOverviewOnce, loadOverviewOnce, invalidateOverview } from "../utils/overviewCache";

type InvoiceBucket = { start: Date; end: Date };

async function aggregateInvoiceBuckets(schoolId: string | undefined, buckets: InvoiceBucket[]) {
  if (buckets.length === 0) return [];
  const values = buckets.map((bucket, index) => Prisma.sql`(${index}, ${bucket.start}, ${bucket.end})`);
  const schoolFilter = schoolId ? Prisma.sql`AND invoice."schoolId" = ${schoolId}` : Prisma.empty;
  const rows = await prisma.$queryRaw<Array<{ bucket_index: number; total: Prisma.Decimal | number; collected: Prisma.Decimal | number }>>(
    Prisma.sql`
      SELECT bucket.bucket_index,
        COALESCE(SUM(invoice."totalAmount"), 0) AS total,
        COALESCE(SUM(invoice."paid"), 0) AS collected
      FROM (VALUES ${Prisma.join(values)}) AS bucket(bucket_index, starts_at, ends_at)
      LEFT JOIN "Invoice" AS invoice
        ON invoice."createdAt" >= bucket.starts_at
        AND invoice."createdAt" < bucket.ends_at
        ${schoolFilter}
      GROUP BY bucket.bucket_index
      ORDER BY bucket.bucket_index
    `
  );
  return rows.map((row) => ({ total: Number(row.total), collected: Number(row.collected) }));
}

function sumPaymentRows(rows: Array<{ _sum: { amount: Prisma.Decimal | null }; _count: { id: number } }>) {
  return rows.reduce((sum, row) => sum + Number(row._sum.amount || 0), 0);
}

async function buildOverviewCharts(req: Request, period: string) {
  const where = req.schoolId ? { schoolId: req.schoolId } : {};
  const now = new Date();
  const buckets: { name: string; start: Date; end: Date; total: number; collected: number }[] = [];
  const count = period === "today" ? 6 : period === "week" ? 7 : period === "month" ? 4 : 6;
  for (let i = count - 1; i >= 0; i--) {
    let start: Date, end: Date, name: string;
    if (period === "today") {
      start = new Date(now); start.setHours(start.getHours() - i * 4, 0, 0, 0);
      end = new Date(start.getTime() + 4 * 3600000); name = start.toLocaleTimeString("en-US", { hour: "numeric" });
    } else if (period === "week") {
      start = new Date(now); start.setDate(start.getDate() - i); start.setHours(0, 0, 0, 0);
      end = new Date(start); end.setDate(end.getDate() + 1); name = start.toLocaleDateString("en-US", { weekday: "short" });
    } else if (period === "month") {
      end = new Date(now); end.setDate(end.getDate() - i * 7); end.setHours(0, 0, 0, 0);
      start = new Date(end); start.setDate(start.getDate() - 7); name = i ? `${i}w ago` : "This Week";
    } else {
      start = new Date(now.getFullYear(), now.getMonth() - i, 1);
      end = new Date(now.getFullYear(), now.getMonth() - i + 1, 1); name = start.toLocaleDateString("en-US", { month: "short" });
    }
    buckets.push({ name, start, end, total: 0, collected: 0 });
  }
  const [attendance, classes, payments, totals] = await Promise.all([
    prisma.attendance.groupBy({ by: ["classId", "status"], where: { ...where, date: { gte: new Date(now.getTime() - 30 * 86400000) } }, _count: { _all: true } }),
    prisma.schoolClass.findMany({ where, select: { id: true, name: true, section: true } }),
    prisma.payment.findMany({ where, take: 200, orderBy: { createdAt: "desc" }, select: { paidAt: true, createdAt: true, amount: true } }),
    aggregateInvoiceBuckets(req.schoolId, buckets),
  ]);
  totals.forEach((t, i) => { buckets[i].total = t.total; buckets[i].collected = t.collected; });
  const revenue = new Map<string, number>();
  for (const p of payments) {
    const d = p.paidAt || p.createdAt;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    revenue.set(key, (revenue.get(key) || 0) + Number(p.amount));
  }
  return {
    feesCollectionTrend: buckets,
    monthlyRevenue: Array.from(revenue, ([month, amount]) => ({ month, amount })).sort((a, b) => a.month.localeCompare(b.month)),
    classSuccessVsFail: classes.map(c => {
      const rows = attendance.filter(a => a.classId === c.id);
      const samples = rows.reduce((n, a) => n + a._count._all, 0);
      const present = rows.find(a => a.status === "PRESENT")?._count._all || 0;
      const passRate = samples ? Math.round(present / samples * 1000) / 10 : 0;
      return { classId: c.id, label: `${c.name} ${c.section}`.trim(), passRate, failRate: Math.max(0, Math.round((100 - passRate) * 10) / 10), samples };
    })
  };
}

/** Dashboard stats & charts aggregated from multiple tables */
async function buildOverview(req: Request, includeCharts = true) {
  const schoolId = req.schoolId;
  const userId = req.userId;
  
  {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    
    const lastMonth = new Date();
    lastMonth.setMonth(lastMonth.getMonth() - 1);

    const where: any = schoolId ? { schoolId } : {};

    // Group rows by their status once instead of issuing a count query for each status.
    const [
      studentStatuses,
      newStudentsThisMonth,
      newStudentsLastMonth,
      teacherStatuses,
      newTeachersThisMonth,
      newTeachersLastMonth,
      driverStatuses,
      newDriversThisMonth,
      newDriversLastMonth,
      subjects,
      activeSubjects,
      classes,
      paymentBreakdown,
      schools,
      attendanceCounts,
      pendingLeavesList,
      upcomingEventsList,
      expensesAggregate,
      invoiceStatuses,
      unpaidRecent,
    ] = await Promise.all([
      prisma.student.groupBy({ by: ["status"], where, _count: { _all: true } }),
      prisma.student.count({ where: { ...where, user: { is: { createdAt: { gte: todayStart } } } } }),
      prisma.student.count({ where: { ...where, user: { is: { createdAt: { gte: lastMonth, lt: todayStart } } } } }),
      prisma.teacher.groupBy({ by: ["status"], where, _count: { _all: true } }),
      prisma.teacher.count({ where: { ...where, user: { is: { createdAt: { gte: todayStart } } } } }),
      prisma.teacher.count({ where: { ...where, user: { is: { createdAt: { gte: lastMonth, lt: todayStart } } } } }),
      prisma.driver.groupBy({ by: ["status"], where, _count: { _all: true } }),
      prisma.driver.count({ where: { ...where, user: { is: { createdAt: { gte: todayStart } } } } }),
      prisma.driver.count({ where: { ...where, user: { is: { createdAt: { gte: lastMonth, lt: todayStart } } } } }),
      prisma.subject.count({ where }),
      prisma.subject.count({ where: { ...where, teacherSubjects: { some: {} } } }),
      prisma.schoolClass.count({ where }),
      prisma.payment.groupBy({ by: ["status", "feeType"], where, _sum: { amount: true }, _count: { id: true } }),
      schoolId ? Promise.resolve(0) : prisma.school.count(),
      prisma.attendance.groupBy({ by: ["type", "status"], where: { ...where, date: { gte: todayStart, lte: todayEnd } }, _count: { _all: true } }),
      prisma.leaveRequest.findMany({ where: { ...where, status: "PENDING" }, include: { student: { include: { user: true } }, teacher: { include: { user: true } } }, take: 10, orderBy: { applyDate: "desc" } }),
      prisma.calendarEvent.findMany({ where, take: 3, orderBy: [{ year: "asc" }, { month: "asc" }, { day: "asc" }] }),
      prisma.expense.aggregate({ where, _sum: { amount: true } }),
      prisma.invoice.groupBy({ by: ["status"], where, _count: { _all: true } }),
      prisma.invoice.findMany({ where: { ...where, status: { in: ["UNPAID", "PARTIAL"] } }, take: 4, distinct: ["studentId"], select: { student: { select: { id: true, photo: true, user: { select: { fullName: true } } } } } }),
    ]);

    const countByStatus = (rows: Array<{ status: string; _count: { _all: number } }>, status: string) =>
      rows.find((row) => row.status === status)?._count._all || 0;
    const totalByStatus = (rows: Array<{ _count: { _all: number } }>) =>
      rows.reduce((sum, row) => sum + row._count._all, 0);
    const sumForPayments = (predicate: (row: (typeof paymentBreakdown)[number]) => boolean) =>
      sumPaymentRows(paymentBreakdown.filter(predicate));

    const students = totalByStatus(studentStatuses);
    const activeStudents = countByStatus(studentStatuses, "ACTIVE");
    const teachers = totalByStatus(teacherStatuses);
    const activeTeachers = countByStatus(teacherStatuses, "ACTIVE");
    const drivers = totalByStatus(driverStatuses);
    const activeDrivers = countByStatus(driverStatuses, "ACTIVE");
    const paymentsAgg = { _sum: { amount: paymentBreakdown.reduce((sum, row) => sum + Number(row._sum.amount || 0), 0) } };
    const totalEarningsVal = sumForPayments((row) => row.status === "PAID");
    const totalFinesVal = sumForPayments((row) => row.status === "PAID" && row.feeType === "FINE");
    const pendingPayments = {
      _count: { id: paymentBreakdown.filter((row) => row.status === "PENDING").reduce((sum, row) => sum + row._count.id, 0) },
      _sum: { amount: sumForPayments((row) => row.status === "PENDING") },
    };
    const invoiceCount = (status: string) => countByStatus(invoiceStatuses, status);
    const unpaidCount = invoiceCount("UNPAID") + invoiceCount("PARTIAL");
    const perfHigh = invoiceCount("PAID");
    const perfMedium = invoiceCount("PARTIAL");
    const perfLow = invoiceCount("UNPAID");
    const totalExpensesVal = Number(expensesAggregate._sum.amount || 0);

    const attendanceCount = (type: string, status: string) => attendanceCounts.find(r => r.type === type && r.status === status)?._count._all || 0;
    const attStudPresent = attendanceCount("STUDENT", "PRESENT"), attStudAbsent = attendanceCount("STUDENT", "ABSENT"), attStudLate = attendanceCount("STUDENT", "LATE"), attStudEmerg = attendanceCount("STUDENT", "EMERGENCY");
    const attTeachPresent = attendanceCount("TEACHER", "PRESENT"), attTeachAbsent = attendanceCount("TEACHER", "ABSENT"), attTeachLate = attendanceCount("TEACHER", "LATE"), attTeachEmerg = attendanceCount("TEACHER", "EMERGENCY");
    const attDrivePresent = attendanceCount("DRIVER", "PRESENT"), attDriveAbsent = attendanceCount("DRIVER", "ABSENT"), attDriveLate = attendanceCount("DRIVER", "LATE"), attDriveEmerg = attendanceCount("DRIVER", "EMERGENCY");
    const calculateChange = (current: number, previous: number) => {
      if (previous === 0) return current > 0 ? 100 : 0;
      return Math.round(((current - previous) / previous) * 100);
    };

    const studentChange = calculateChange(newStudentsThisMonth, newStudentsLastMonth);
    const teacherChange = calculateChange(newTeachersThisMonth, newTeachersLastMonth);
    const driverChange = calculateChange(newDriversThisMonth, newDriversLastMonth);
    const subjectChange = 0;

    // 2. Charts & Lists
    const [attendance30d, classesList, paymentsRecent, announcements, notifications] = await Promise.all([
      includeCharts ? prisma.attendance.groupBy({ by: ["classId", "status"], where: { ...where, date: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }, _count: { _all: true } }) : Promise.resolve([]),
      prisma.schoolClass.findMany({ where, select: { id: true, name: true, section: true, maxCapacity: true, roomNumber: true, floor: true, _count: { select: { students: true } } } }).catch(() => []),
      includeCharts ? prisma.payment.findMany({ where, take: 200, orderBy: { createdAt: "desc" }, select: { paidAt: true, createdAt: true, amount: true } }) : Promise.resolve([]),
      prisma.announcement.findMany({ where, take: 5, orderBy: { createdAt: "desc" } }).catch(() => []),
      prisma.notification.findMany({ 
        where: { ...where, OR: [{ recipientId: userId }, { recipientId: null }] },
        take: 5,
        orderBy: { sentAt: "desc" } 
      }).catch(() => []),
    ]);

    // 3. Process data
    const totalAttendance = attendanceCounts.reduce((sum, row) => sum + row._count._all, 0);
    const presentCount = attendanceCounts.filter((row) => row.status === "PRESENT").reduce((sum, row) => sum + row._count._all, 0);
    const attendanceRateToday = totalAttendance === 0 ? 0 : Math.round((presentCount / totalAttendance) * 100);

    const revenueByMonth = new Map<string, number>();
    for (const p of (paymentsRecent as any[])) {
      const paymentDate = p.paidAt || p.createdAt;
      if (!paymentDate) continue;
      const d = new Date(paymentDate);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      revenueByMonth.set(key, (revenueByMonth.get(key) ?? 0) + Number(p.amount));
    }
    const monthlyRevenue = Array.from(revenueByMonth.entries())
      .map(([month, amount]) => ({ month, amount }))
      .sort((a, b) => a.month.localeCompare(b.month));

    const byClass = new Map<string, { present: number; total: number }>();
    for (const row of attendance30d) {
      if (!row.classId) continue;
      const cid = row.classId;
      if (!byClass.has(cid)) byClass.set(cid, { present: 0, total: 0 });
      const c = byClass.get(cid)!;
      c.total += row._count._all;
      if (row.status === "PRESENT") c.present += row._count._all;
    }

    // 4. Fees Collection Trend (Dynamic Period)
    const period = (req.query.period as string) || 'last6months';
    const feesCollectionTrend: any[] = [];
    
    if (period === 'today') {
      // Last 24 hours in 4-hour blocks
      for (let i = 5; i >= 0; i--) {
        const d = new Date();
        d.setHours(d.getHours() - (i * 4), 0, 0, 0);
        const key = d.toISOString();
        const name = d.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true });
        feesCollectionTrend.push({ key, name, total: 0, collected: 0, start: new Date(d), end: new Date(d.getTime() + 4 * 60 * 60 * 1000) });
      }
    } else if (period === 'week') {
      // Last 7 days
      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        d.setHours(0,0,0,0);
        const key = d.toISOString().split('T')[0];
        const name = d.toLocaleDateString('en-US', { weekday: 'short' });
        feesCollectionTrend.push({ key, name, total: 0, collected: 0, start: new Date(d), end: new Date(d.getTime() + 24 * 60 * 60 * 1000) });
      }
    } else if (period === 'month') {
      // Last 4 weeks
      for (let i = 3; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - (i * 7));
        d.setHours(0,0,0,0);
        const key = `week-${i}`;
        const name = i === 0 ? 'This Week' : `${i}w ago`;
        feesCollectionTrend.push({ key, name, total: 0, collected: 0, start: new Date(d.getTime() - 7 * 24 * 60 * 60 * 1000), end: new Date(d.getTime()) });
      }
    } else {
      // Last 6 Months (Default)
      for (let i = 5; i >= 0; i--) {
        const d = new Date();
        d.setMonth(d.getMonth() - i);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        const name = d.toLocaleDateString('en-US', { month: 'short' });
        const start = new Date(d.getFullYear(), d.getMonth(), 1);
        const end = new Date(d.getFullYear(), d.getMonth() + 1, 1);
        feesCollectionTrend.push({ key, name, total: 0, collected: 0, start, end });
      }
    }

    // Aggregate each displayed interval in the database without transferring invoices.
    const invoiceTotals = includeCharts
      ? await aggregateInvoiceBuckets(schoolId, feesCollectionTrend)
      : [];
    invoiceTotals.forEach((total, index) => {
      feesCollectionTrend[index].total = total.total;
      feesCollectionTrend[index].collected = total.collected;
    });
    
    const classSuccessVsFail = (classesList as any[]).map((c) => {
      const agg = byClass.get(c.id) ?? { present: 0, total: 0 };
      const passRate = agg.total === 0 ? 0 : Math.round((agg.present / agg.total) * 1000) / 10;
      const failRate = Math.max(0, Math.round((100 - passRate) * 10) / 10);
      return { classId: c.id, label: `${c.name} ${c.section}`.trim(), passRate, failRate, samples: agg.total };
    });

    const [homeworkSentToday, activeBuses] = await Promise.all([
      prisma.homework.count({ where: { ...where, sentDate: { gte: todayStart, lte: todayEnd } } }).catch(() => 0),
      prisma.bus.count({ where: { ...where, status: "ACTIVE" } }).catch(() => 0),
    ]);

    const resData = {
      totalStudents: students,
      activeStudents,
      inactiveStudents: students - activeStudents,
      studentChange,
      totalTeachers: teachers,
      activeTeachers,
      inactiveTeachers: teachers - activeTeachers,
      teacherChange,
      totalDrivers: drivers,
      activeDrivers,
      inactiveDrivers: drivers - activeDrivers,
      driverChange,
      totalSubjects: subjects,
      activeSubjects,
      inactiveSubjects: subjects - activeSubjects,
      subjectChange,
      totalClasses: classes,
      totalRevenue: Number(paymentsAgg?._sum?.amount ?? 0),
      totalSchools: schools,
      attendanceRateToday,
      attendanceStats: {
        students: {
          present: attStudPresent,
          absent: attStudAbsent,
          late: attStudLate,
          emergency: attStudEmerg,
        },
        teachers: {
          present: attTeachPresent,
          absent: attTeachAbsent,
          late: attTeachLate,
          emergency: attTeachEmerg,
        },
        drivers: {
          present: attDrivePresent,
          absent: attDriveAbsent,
          late: attDriveLate,
          emergency: attDriveEmerg,
        },
      },
      absentStudentsToday: totalAttendance - presentCount,
      pendingFeesCount: pendingPayments._count.id,
      pendingFeesAmount: Number(pendingPayments._sum.amount ?? 0),
      homeworkSentToday,
      activeBuses,
      monthlyRevenue,
      feesCollectionTrend,
      classSuccessVsFail,
      latestNotifications: (notifications as any[]).map(n => ({
        id: n.id, 
        type: (n.type || "GENERAL").toLowerCase(), 
        title: n.title, 
        message: n.message, 
        createdAt: n.sentAt ? new Date(n.sentAt).toISOString() : new Date().toISOString()
      })),
      latestAnnouncements: (announcements as any[]).map(a => ({
        id: a.id, 
        title: a.title, 
        audience: a.audience, 
        excerpt: (a.body || "").substring(0, 100), 
        createdAt: a.createdAt ? new Date(a.createdAt).toISOString() : new Date().toISOString()
      })),
      academicClasses: (classesList as any[]).slice(0, 5).map(c => ({
        id: c.id,
        name: c.name,
        section: c.section,
        capacity: c.maxCapacity,
        studentsCount: c._count?.students || 0,
        room: c.roomNumber,
        floor: c.floor
      })),
      pendingLeaves: pendingLeavesList,
      upcomingEvents: upcomingEventsList,
      totalEarnings: totalEarningsVal,
      totalExpenses: totalExpensesVal,
      totalFines: totalFinesVal,
      unpaidStudents: {
        count: unpaidCount,
        recent: unpaidRecent
      },
      platformPerformance: {
        high: perfHigh,
        medium: perfMedium,
        low: perfLow,
      }
    };

    return resData;
  }
}

export const getOverview = asyncHandler(async (req: Request, res: Response) => {
  const period = ["today", "week", "month", "last6months"].includes(String(req.query.period)) ? String(req.query.period) : "last6months";
  const section = req.query.section === "summary" ? "summary" : req.query.section === "charts" ? "charts" : "full";
  const started = Date.now();
  // Unscoped requests can contain platform totals and must not share a school cache.
  const key = req.schoolId ? await overviewKey(req.schoolId, req.userId, `${period}:${section}`) : null;
  const cached = key ? await readOverview(key) : null;
  const build = () => section === "charts" ? buildOverviewCharts(req, period) : buildOverview(req, section === "full");
  if (cached && key) {
    if (cached.stale) refreshOverviewOnce(key, async () => writeOverview(key, await build()));
    res.setHeader("Server-Timing", `overview;dur=${Date.now() - started}`);
    res.json({ success: true, data: cached.data, _cached: true });
  } else {
    const data = key ? await loadOverviewOnce(key, async () => {
      const result = await build();
      await writeOverview(key, result);
      return result;
    }) : await build();
    res.setHeader("Server-Timing", `overview;dur=${Date.now() - started}`);
    res.json({ success: true, data });
  }
});

/** Utility to clear dashboard cache for a school (call when data changes) */
export const clearDashboardCache = invalidateOverview;
