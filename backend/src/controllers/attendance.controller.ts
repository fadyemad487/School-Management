import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/prisma";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler";
import { ValidationError } from "../utils/AppError";
import { getIO } from "../config/websocket";
import { NotificationService } from "../services/notification.service";
import { paginationMeta, parsePagination } from "../utils/pagination";
import { randomUUID } from "crypto";
import { clearDashboardCache } from "./dashboard.controller";

export const getAttendance = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = req.schoolId;
  const pagination = parsePagination(req.query.page, req.query.limit);
  const classId = z.string().trim().optional().parse(req.query.classId);
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().parse(req.query.date);
  const studentIdsValue = z.string().max(8_000).optional().parse(req.query.studentIds);
  const studentIds = studentIdsValue?.split(",").filter(Boolean).slice(0, 100) || [];
  const where: any = schoolId ? { schoolId } : {};
  if (classId) where.classId = classId;
  if (studentIds.length) where.studentId = { in: studentIds };
  if (date) {
    const start = new Date(`${date}T00:00:00.000Z`);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);
    where.date = { gte: start, lt: end };
  }
  const options = {
    where,
    include: { student: { include: { user: true } }, class: true },
    orderBy: [{ date: "desc" as const }, { id: "desc" as const }],
    ...(studentIds.length ? { distinct: ["studentId"] as ("studentId")[] } : {}),
    ...(pagination ? { skip: pagination.skip, take: pagination.limit } : {}),
  };
  const [data, total] = await Promise.all([
    prisma.attendance.findMany(options),
    pagination ? prisma.attendance.count({ where }) : Promise.resolve(null),
  ]);
  res.json({ success: true, data, ...(pagination ? { meta: paginationMeta(pagination, total ?? 0) } : {}) });
});

export const getAttendanceStats = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = req.schoolId;
  const classId = z.string().trim().min(1).parse(req.query.classId);
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(req.query.date);
  const start = new Date(`${date}T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  const schoolFilter = schoolId ? Prisma.sql`AND attendance."schoolId" = ${schoolId}` : Prisma.empty;

  const [studentCount, statusRows] = await Promise.all([
    prisma.student.count({ where: { ...(schoolId ? { schoolId } : {}), classId } }),
    prisma.$queryRaw<Array<{ status: string; count: bigint }>>(Prisma.sql`
      SELECT latest.status, COUNT(*) AS count
      FROM (
        SELECT DISTINCT ON (attendance."studentId") attendance."studentId", attendance."status"
        FROM "Attendance" AS attendance
        WHERE attendance."classId" = ${classId}
          AND attendance."studentId" IS NOT NULL
          AND attendance."type"::text = 'STUDENT'
          AND attendance."date" >= ${start}
          AND attendance."date" < ${end}
          ${schoolFilter}
        ORDER BY attendance."studentId", attendance."date" DESC, attendance."periodNumber" DESC NULLS LAST, attendance."id" DESC
      ) AS latest
      GROUP BY latest.status
    `),
  ]);
  const countFor = (status: string) => Number(statusRows.find((row) => row.status === status)?.count || 0);
  const recorded = statusRows.reduce((sum, row) => sum + Number(row.count), 0);

  res.json({
    success: true,
    data: {
      totalStudents: studentCount,
      present: countFor("PRESENT"),
      absent: countFor("ABSENT"),
      late: countFor("LATE"),
      excused: countFor("EXCUSED"),
      unrecorded: Math.max(0, studentCount - recorded),
    },
  });
});

export const markBulkAttendance = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = req.schoolId;
  if (!schoolId) {
    throw new ValidationError("School context is required.");
  }

  const payload = z.object({
    date: z.string(),
    periodNumber: z.number().optional(),
    classId: z.string(),
    records: z.array(z.object({
      studentId: z.string(),
      status: z.enum(["PRESENT", "ABSENT", "LATE", "EXCUSED"]),
      notes: z.string().optional()
    }))
  }).parse(req.body);

  const attendanceDate = new Date(payload.date);

  // Delete and insert the whole class attendance in a small number of DB operations.
  const results = await prisma.$transaction(async (tx) => {
    const attendanceRows = payload.records.map((record) => ({
      id: randomUUID(),
      schoolId,
      classId: payload.classId,
      studentId: record.studentId,
      status: record.status,
      date: attendanceDate,
      periodNumber: payload.periodNumber || null,
      notes: record.notes,
      type: "STUDENT" as const,
    }));

    await tx.attendance.deleteMany({
      where: {
        schoolId,
        studentId: { in: attendanceRows.map((record) => record.studentId) },
        date: attendanceDate,
        periodNumber: payload.periodNumber || null,
      },
    });

    if (attendanceRows.length > 0) {
      await tx.attendance.createMany({ data: attendanceRows });
    }

    const savedRecords = attendanceRows.length > 0
      ? await tx.attendance.findMany({
          where: { id: { in: attendanceRows.map((record) => record.id) } },
          include: { student: { include: { user: true, guardian: { include: { user: true } } } } },
        })
      : [];
    const savedById = new Map(savedRecords.map((record) => [record.id, record]));
    const createdRecords = attendanceRows.map((record) => savedById.get(record.id)).filter(Boolean);
    const sentAt = new Date();
    const notifications = createdRecords.flatMap((attendance) => {
      if (!attendance || attendance.status !== "ABSENT") return [];
      const recipientId = attendance.student?.guardian?.userId || attendance.student?.user?.id || null;
      const studentName = attendance.student?.nameAr || attendance.student?.user?.fullName || "الطالب";
      const periodText = payload.periodNumber ? ` (الحصة ${payload.periodNumber})` : "";
      return [{
        id: randomUUID(),
        schoolId,
        recipientId,
        title: "تنبيه غياب",
        message: `تم تسجيل غياب الطالب ${studentName} بتاريخ ${attendanceDate.toLocaleDateString("ar-EG")}${periodText}.`,
        type: "ABSENCE" as const,
        channel: "SYSTEM" as const,
        sentAt,
      }];
    });

    if (notifications.length > 0) {
      await tx.notification.createMany({ data: notifications });
    }
    return { createdRecords, notifications };
  });

  NotificationService.publishAbsenceAlerts(results.notifications);
  clearDashboardCache(schoolId);

  const io = getIO();
  io.to(`school:${schoolId}`).emit("attendance:bulk_marked", { count: results.createdRecords.length });
  io.to(`school:${schoolId}`).emit("dashboard:update");

  res.status(201).json({ success: true, data: results.createdRecords });
});

export const createAttendance = asyncHandler(async (req: Request, res: Response) => {
  // Keeping for backward compatibility or single manual edits
  const schoolId = req.schoolId;
  if (!schoolId) {
    throw new ValidationError("School context is required.");
  }

  const payload = z.object({
    studentId: z.string(),
    classId: z.string(),
    status: z.enum(["PRESENT", "ABSENT", "LATE", "EXCUSED"]),
    date: z.string(),
    periodNumber: z.number().optional()
  }).parse(req.body);

  const data = await prisma.attendance.create({ 
    data: { ...payload, date: new Date(payload.date), schoolId },
    include: { student: { include: { user: true } }, class: true }
  });

  const io = getIO();
  clearDashboardCache(schoolId);
  io.to(`school:${schoolId}`).emit("attendance:marked", data);
  io.to(`school:${schoolId}`).emit("dashboard:update");

  res.status(201).json({ success: true, data });
});
