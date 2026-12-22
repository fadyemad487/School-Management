import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler";
import { ValidationError } from "../utils/AppError";
import { getIO } from "../config/websocket";
import { FeeType, PaymentMethod, PaymentStatus } from "@prisma/client";
import { paginationMeta, parsePagination } from "../utils/pagination";
import { clearDashboardCache } from "./dashboard.controller";

export const getPayments = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = req.schoolId;
  const pagination = parsePagination(req.query.page, req.query.limit);
  const q = z.string().trim().max(100).optional().parse(req.query.q);
  const where: any = schoolId ? { schoolId } : {};
  if (q) where.student = { is: { user: { is: { fullName: { contains: q, mode: "insensitive" } } } } };
  const options = {
    where,
    include: { student: { include: { user: true } } },
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    ...(pagination ? { skip: pagination.skip, take: pagination.limit } : {}),
  };
  const [data, total] = await Promise.all([
    prisma.payment.findMany(options),
    pagination ? prisma.payment.count({ where }) : Promise.resolve(null),
  ]);
  res.json({ success: true, data, ...(pagination ? { meta: paginationMeta(pagination, total ?? 0) } : {}) });
});

export const createPayment = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = req.schoolId;
  if (!schoolId) {
    throw new ValidationError("School context is required to create a payment.");
  }

  const payload = z.object({
    studentId: z.string(),
    amount: z.coerce.number().positive(),
    feeType: z.nativeEnum(FeeType).optional(),
    paymentMethod: z.nativeEnum(PaymentMethod).optional(),
    status: z.nativeEnum(PaymentStatus).default("PAID"),
    notes: z.string().optional()
  }).parse(req.body);

  const data = await prisma.payment.create({ 
    data: { 
      ...payload, 
      schoolId,
      paidAt: payload.status === "PAID" ? new Date() : null
    },
    include: { student: { include: { user: true } } }
  });

  const io = getIO();
  clearDashboardCache(schoolId);
  io.to(`school:${schoolId}`).emit("payment:received", data);
  io.to(`school:${schoolId}`).emit("dashboard:update");

  res.status(201).json({ success: true, data });
});
