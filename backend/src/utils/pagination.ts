import { z } from "zod";

export type Pagination = {
  page: number;
  limit: number;
  skip: number;
};

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export function parsePagination(pageValue: unknown, limitValue: unknown): Pagination | null {
  if (pageValue === undefined && limitValue === undefined) return null;
  const { page, limit } = paginationSchema.parse({ page: pageValue, limit: limitValue });
  return { page, limit, skip: (page - 1) * limit };
}

export function paginationMeta(pagination: Pagination, total: number) {
  return {
    page: pagination.page,
    limit: pagination.limit,
    total,
    totalPages: Math.ceil(total / pagination.limit),
  };
}
