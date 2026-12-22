import { Request, Response } from "express";
import axios from "axios";
import { prisma } from "../config/prisma";
import { Role } from "@prisma/client";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler";
import { ValidationError } from "../utils/AppError";
import { getIO } from "../config/websocket";
import { clearDashboardCache } from "./dashboard.controller";
import crypto from "crypto";
import { OPENROUTER_MAX_TOKENS, OPENROUTER_MODEL } from "../utils/openrouter";
import { paginationMeta, parsePagination } from "../utils/pagination";

// Helper for password
function generateRandomPassword(length = 6): string {
  const chars = "1234567890ABCDEFGHJKLMNPQRSTUVWXYZ";
  let pw = "";
  for (let i = 0; i < length; i++) {
    pw += chars.charAt(crypto.randomInt(chars.length));
  }
  return pw;
}

function hashPassword(pw: string): string {
  return crypto.createHash("sha256").update(pw).digest("hex");
}

export const getStudents = asyncHandler(async (req: Request, res: Response) => {
  const pagination = parsePagination(req.query.page, req.query.limit) ?? { page: 1, limit: 10, skip: 0 };
  const schoolId = req.schoolId;
  const q = z.string().trim().max(100).optional().parse(req.query.q);
  const classId = z.string().trim().optional().parse(req.query.classId);
  const where: any = schoolId ? { schoolId } : {};
  if (classId) where.classId = classId;
  if (q) {
    where.OR = [
      { user: { is: { fullName: { contains: q, mode: "insensitive" } } } },
      { user: { is: { email: { contains: q, mode: "insensitive" } } } },
      { rollNumber: { contains: q, mode: "insensitive" } },
      { studentCode: { contains: q, mode: "insensitive" } },
      { nationalId: { contains: q } },
    ];
  }

  const [data, total] = await Promise.all([
    prisma.student.findMany({
      where,
      skip: pagination.skip,
      take: pagination.limit,
      include: { user: true, class: true, fromApplication: true },
      orderBy: [{ user: { fullName: "asc" } }, { id: "asc" }]
    }),
    prisma.student.count({ where })
  ]);
  
  res.json({ success: true, data, meta: paginationMeta(pagination, total) });
});

export const getStudentStats = asyncHandler(async (req: Request, res: Response) => {
  const where = req.schoolId ? { schoolId: req.schoolId } : {};
  const [statuses, assignedClasses] = await Promise.all([
    prisma.student.groupBy({ by: ["status"], where, _count: { _all: true } }),
    prisma.student.groupBy({ by: ["classId"], where: { ...where, classId: { not: null } }, _count: { _all: true } }),
  ]);
  const total = statuses.reduce((sum, row) => sum + row._count._all, 0);
  const active = statuses.find((row) => row.status === "ACTIVE")?._count._all ?? 0;
  res.json({ success: true, data: { total, active, classes: assignedClasses.length } });
});

export const getStudentById = asyncHandler(async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const schoolId = req.schoolId;

  const student = await prisma.student.findFirst({
    where: { id, schoolId: schoolId as string },
    include: {
      user: true,
      class: true,
      grade: true,
      father: { include: { user: true } },
      mother: { include: { user: true } }
    }
  });

  if (!student) {
    throw new ValidationError("Student not found or access denied.");
  }

  res.json({ success: true, data: student });
});

export const createStudent = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = req.schoolId;
  if (!schoolId) {
    throw new ValidationError("School context is required to create a student.");
  }

  const payload = z.object({
    email: z.string().email(),
    fullName: z.string().min(2),
    nameEn: z.string().optional(),
    nationalId: z.string().optional(),
    dob: z.string().optional(),
    gender: z.enum(["MALE", "FEMALE"]).optional(),
    classId: z.string().optional(),
    gradeId: z.string().optional(),
    rollNumber: z.string().optional()
  }).parse(req.body);

  const user = await prisma.user.create({
    data: { 
      email: payload.email, 
      fullName: payload.fullName, 
      role: Role.STUDENT,
      schoolId
    }
  });

  const studentCount = await prisma.student.count({ where: { schoolId: schoolId as string } });
  const studentCode = `22${String(studentCount + 1).padStart(4, "0")}`;

  const student = await prisma.student.create({
    data: { 
      userId: user.id, 
      schoolId,
      studentCode,
      classId: payload.classId === "" ? null : payload.classId, 
      gradeId: payload.gradeId === "" ? null : payload.gradeId,
      rollNumber: payload.rollNumber,
      nameAr: payload.fullName,
      nameEn: payload.nameEn,
      nationalId: payload.nationalId,
      dob: payload.dob ? new Date(payload.dob) : undefined,
      gender: payload.gender,
      enrollmentDate: new Date(),
      status: "ACTIVE"
    },
    include: { user: true, class: true }
  });

  // Create AppCredential for the Student
  const plainPw = generateRandomPassword(6);
  await prisma.appCredential.create({
    data: {
      loginId: studentCode,
      passwordHash: hashPassword(plainPw),
      plainTextPw: plainPw,
      role: "STUDENT",
      schoolId: schoolId as string,
      studentId: student.id,
    }
  });

  clearDashboardCache(schoolId);
  // Emit real-time event to the school's room
  const io = getIO();
  io.to(`school:${schoolId}`).emit("student:created", student);
  io.to(`school:${schoolId}`).emit("dashboard:update");
  
  res.status(201).json({ success: true, data: student });
});

export const updateStudent = asyncHandler(async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const schoolId = req.schoolId;
  
  const payload = z.object({
    fullName: z.string().optional(),
    nameEn: z.string().optional(),
    nationalId: z.string().optional(),
    dob: z.string().optional(),
    gender: z.enum(["MALE", "FEMALE"]).optional(),
    classId: z.string().optional(),
    gradeId: z.string().optional(),
    rollNumber: z.string().optional(),
    status: z.enum(["ACTIVE", "WITHDRAWN", "SUSPENDED", "GRADUATED", "TRANSFERRED"]).optional()
  }).parse(req.body);

  // Verify ownership first
  const existing = await prisma.student.findFirst({
    where: { id, schoolId: schoolId as string }
  });

  if (!existing) {
    throw new ValidationError("Student not found or access denied.");
  }

  const updateData: any = {
    nameAr: payload.fullName,
    nameEn: payload.nameEn,
    nationalId: payload.nationalId,
    dob: payload.dob ? new Date(payload.dob) : undefined,
    gender: payload.gender,
    rollNumber: payload.rollNumber,
    status: payload.status,
  };

  // Handle Class relation explicitly
  if (payload.classId !== undefined) {
    if (payload.classId && payload.classId !== "") {
      updateData.class = { connect: { id: payload.classId } };
    } else {
      updateData.class = { disconnect: true };
    }
  }

  // Handle Grade relation explicitly
  if (payload.gradeId !== undefined) {
    if (payload.gradeId && payload.gradeId !== "") {
      updateData.grade = { connect: { id: payload.gradeId } };
    } else {
      updateData.grade = { disconnect: true };
    }
  }

  if (payload.fullName) {
    updateData.user = { update: { fullName: payload.fullName } };
  }

  try {
    const student = await prisma.student.update({
      where: { id },
      data: updateData,
      include: { user: true, class: true }
    });

    // Emit real-time WebSocket events so mobile app and other dashboard sessions receive the update instantly!
    if (student.schoolId) {
      clearDashboardCache(student.schoolId);
      const io = getIO();
      io.to(`school:${student.schoolId}`).emit("student:updated", student);
      io.to(`school:${student.schoolId}`).emit("dashboard:update");
    }

    res.json({ success: true, data: student });
  } catch (error: any) {
    console.error("Update Student Error:", error);
    // Return a more descriptive error if possible for debugging
    res.status(400).json({ 
      success: false, 
      message: error.code === 'P2002' 
        ? "Unique constraint failed" 
        : (error.message || "An error occurred during update") 
    });
  }
});

export const deleteStudent = asyncHandler(async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const schoolId = req.schoolId;

  // 1. Fetch student with ALL related data to snapshot
  const student = await prisma.student.findFirst({
    where: { id, schoolId: schoolId as string },
    include: {
      user: true,
      credentials: true,
      father: { include: { user: true, credentials: true } },
      mother: { include: { user: true, credentials: true } },
    }
  });

  if (!student) {
    throw new ValidationError("Student not found or access denied.");
  }

  await prisma.$transaction(async (tx) => {
    // 2. Save snapshot to Archive
    await tx.archive.create({
      data: {
        schoolId: schoolId as string,
        entityType: "STUDENT",
        entityId: student.id,
        entityData: JSON.parse(JSON.stringify(student)),
        archivedBy: req.userId || "system"
      }
    });

    // 3. Delete Student User (Cascades to Student and Student Credentials)
    if (student.userId) {
      await tx.user.delete({ where: { id: student.userId } });
    }

    // 4. Handle Parents (Delete Parent if no other children exist in the school)
    const handleParentArchive = async (parentId?: string | null) => {
      if (!parentId) return;
      const otherChildren = await tx.student.count({
        where: { 
          OR: [{ fatherId: parentId }, { motherId: parentId }],
          NOT: { id: student.id }
        }
      });

      if (otherChildren === 0) {
        const parent = await tx.parent.findUnique({ where: { id: parentId } });
        if (parent && parent.userId) {
          await tx.user.delete({ where: { id: parent.userId } }); // Cascades to Parent and Parent Credentials
        }
      }
    };

    await handleParentArchive(student.fatherId);
    await handleParentArchive(student.motherId);
  });

  clearDashboardCache(schoolId);
  const io = getIO();
  io.to(`school:${schoolId}`).emit("student:deleted", { id: student.id });
  io.to(`school:${schoolId}`).emit("dashboard:update");
  res.json({ success: true, message: "Student and related data have been archived and removed from active records." });
});

/* ── GET /api/students/mobile/game-state ── */
export const getMobileStudentGameState = asyncHandler(async (req: Request, res: Response) => {
  const studentId = (req as any).studentId;

  if (!studentId) {
    throw new ValidationError("Unauthorized: Student context missing.");
  }

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: {
      points: true,
      game1Lvl: true,
      game2Lvl: true,
      game3Lvl: true,
      game4Lvl: true,
      game5Lvl: true,
      photo: true
    }
  });

  if (!student) {
    throw new ValidationError("Student record not found.");
  }

  res.json({
    success: true,
    data: {
      points: student.points,
      game1Lvl: student.game1Lvl,
      game2Lvl: student.game2Lvl,
      game3Lvl: student.game3Lvl,
      game4Lvl: student.game4Lvl,
      game5Lvl: student.game5Lvl,
      photo: student.photo
    }
  });
});

/* ── POST /api/students/mobile/game-state ── */
export const updateMobileStudentGameState = asyncHandler(async (req: Request, res: Response) => {
  const studentId = (req as any).studentId;

  if (!studentId) {
    throw new ValidationError("Unauthorized: Student context missing.");
  }

  const payload = z.object({
    points: z.number().int().min(0).optional(),
    game1Lvl: z.number().int().min(1).optional(),
    game2Lvl: z.number().int().min(1).optional(),
    game3Lvl: z.number().int().min(1).optional(),
    game4Lvl: z.number().int().min(1).optional(),
    game5Lvl: z.number().int().min(1).optional(),
    photo: z.string().optional().nullable()
  }).parse(req.body);

  const student = await prisma.student.update({
    where: { id: studentId },
    data: {
      points: payload.points,
      game1Lvl: payload.game1Lvl,
      game2Lvl: payload.game2Lvl,
      game3Lvl: payload.game3Lvl,
      game4Lvl: payload.game4Lvl,
      game5Lvl: payload.game5Lvl,
      photo: payload.photo
    },
    select: {
      id: true,
      schoolId: true,
      points: true,
      game1Lvl: true,
      game2Lvl: true,
      game3Lvl: true,
      game4Lvl: true,
      game5Lvl: true,
      photo: true
    }
  });

  // Emit real-time WebSocket events to school members to sync points instantly!
  if (student.schoolId) {
    clearDashboardCache(student.schoolId);
    const io = getIO();
    io.to(`school:${student.schoolId}`).emit("student:updated", student);
    io.to(`school:${student.schoolId}`).emit("dashboard:update");
  }

  res.json({
    success: true,
    data: student
  });
});

/* ── POST /api/students/mobile/ai-chat ── */
export const studentMobileAiChat = asyncHandler(async (req: Request, res: Response) => {
  const studentId = (req as any).studentId as string | undefined;
  const schoolId = req.schoolId;

  if (!studentId || !schoolId) {
    throw new ValidationError("Unauthorized: Student or School context missing.");
  }

  const { message, history } = req.body as {
    message?: string;
    history?: { role: string; parts: { text: string }[] }[];
  };

  if (!message?.trim()) {
    throw new ValidationError("Message is required.");
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ success: false, message: "AI Configuration missing (OpenRouter API Key)." });
  }

  const student = await prisma.student.findFirst({
    where: { id: studentId, schoolId: schoolId as string },
    select: { nameAr: true, points: true },
  });

  if (!student) {
    throw new ValidationError("Student record not found.");
  }

  const systemPrompt = `
أنت "رفيق WeCircle الفضائي" — مساعد ذكي ودود للطلاب في المدارس المصرية (ابتدائي).
تتحدث بالعربية الفصحى البسيطة مع لمسة مصرية خفيفة.
اسم الطالب: ${student.nameAr ?? "بطل"}.
نقاطه الحالية: ${student.points ?? 0}.

قواعد مهمة:
- لا تناقش مواضيع غير مناسبة للأطفال.
- شجّع الطالب على الصدق، اللطف، احترام المعلمين والأهل.
- إذا ذكر مشكلة خطيرة أو خطراً، اطلب منه يخبر ولي أمره أو المعلم فوراً.
- اجعل الردود قصيرة (3-6 جمل) مع إيموجي مناسبة 🚀.
- لا تطلب بيانات شخصية حساسة.
`.trim();

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    ...(history || []).map((h) => ({
      role: h.role === "user" ? "user" : "assistant",
      content: h.parts?.[0]?.text ?? "",
    })),
    { role: "user", content: message.trim() },
  ];

  const response = await axios.post(
    "https://openrouter.ai/api/v1/chat/completions",
    { model: OPENROUTER_MODEL, messages, max_tokens: OPENROUTER_MAX_TOKENS },
    { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } }
  );

  const reply = response.data?.choices?.[0]?.message?.content?.trim()
    || "أنا معاك يا بطل! جرّب تسألني تاني 🌟";

  res.json({ success: true, reply });
});

