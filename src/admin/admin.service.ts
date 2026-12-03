import { Injectable, Logger } from '@nestjs/common';
import { fail, ok, type BaseResponse } from '../common/base-response.js';
import { errorMessage } from '../common/errors.js';
import { toNumber, toNumberOrNull } from '../common/money.js';
import { AuditOutcome, type LoanApprovalStatus } from '../domain/domain.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface AdminUserDto {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string | null;
  emailConfirmed: boolean;
  walletCreated: boolean;
  roles: string[];
}

export interface AdminWalletDto {
  id: number;
  walletIdentifier: string;
  balance: number;
  userId: string;
  userEmail: string | null;
  bankName: string | null;
  bankAccountNumber: string | null;
  createdAt: Date;
}

export interface AdminLoanDto {
  id: number;
  amount: number;
  paybackDate: Date;
  status: LoanApprovalStatus;
  approvedBy: string | null;
  userId: string;
  userEmail: string | null;
  userFullName: string | null;
  createdAt: Date;
}

export interface AuditTrailEntryDto {
  id: number;
  action: string;
  outcome: AuditOutcome;
  userId: string | null;
  userEmail: string | null;
  userRoles: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  httpMethod: string | null;
  path: string | null;
  correlationId: string | null;
  entityType: string | null;
  entityId: string | null;
  amount: number | null;
  reference: string | null;
  statusMessage: string | null;
  /** Redacted request body. Never contains a PIN, password or token. */
  requestSnapshot: string | null;
  durationMs: number;
  /** Named for what it means, rather than exposing the row's createdAt. */
  occurredAt: Date;
}

export interface AuditTrailPageDto {
  entries: AuditTrailEntryDto[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

export interface AuditTrailQuery {
  from?: Date;
  to?: Date;
  userId?: string;
  action?: string;
  outcome?: AuditOutcome;
  /** Only refusals and failures - what an investigation starts from. */
  failuresOnly: boolean;
  page: number;
  pageSize: number;
}

const MAX_PAGE_SIZE = 200;

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(private readonly prisma: PrismaService) {}

  async users(): Promise<BaseResponse<AdminUserDto[]>> {
    try {
      const users = await this.prisma.user.findMany({ orderBy: { email: 'asc' }, include: { roles: { include: { role: true } } } });

      return ok(
        'Users retrieved successfully.',
        users.map((u) => ({
          id: u.id,
          firstName: u.firstName,
          lastName: u.lastName,
          email: u.email,
          phoneNumber: u.phoneNumber,
          emailConfirmed: u.emailConfirmed,
          walletCreated: u.walletCreated ?? false,
          roles: u.roles.map((r) => r.role.name).sort(),
        })),
      );
    } catch (error) {
      this.logger.error(`Error retrieving users for admin: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving users.');
    }
  }

  async wallets(): Promise<BaseResponse<AdminWalletDto[]>> {
    try {
      const wallets = await this.prisma.wallet.findMany({
        include: { user: { select: { email: true } }, walletAccount: true },
        orderBy: { user: { email: 'asc' } },
      });

      return ok(
        'Wallets retrieved successfully.',
        wallets.map((w) => ({
          id: w.id,
          walletIdentifier: w.walletIdentifier,
          balance: toNumber(w.balance),
          userId: w.userId,
          userEmail: w.user?.email ?? null,
          bankName: w.walletAccount?.bankName ?? null,
          bankAccountNumber: w.walletAccount?.bankAccountNumber ?? null,
          createdAt: w.createdAt,
        })),
      );
    } catch (error) {
      this.logger.error(`Error retrieving wallets for admin: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving wallets.');
    }
  }

  async loans(status: LoanApprovalStatus | undefined): Promise<BaseResponse<AdminLoanDto[]>> {
    try {
      const loans = await this.prisma.loanRequest.findMany({
        where: status ? { status } : {},
        include: { user: { select: { email: true, firstName: true, lastName: true } } },
        orderBy: { createdAt: 'desc' },
      });

      return ok(
        'Loans retrieved successfully.',
        loans.map((l) => ({
          id: l.id,
          amount: toNumber(l.amount),
          paybackDate: l.paybackDate,
          status: l.status,
          approvedBy: l.approvedBy,
          userId: l.userId,
          userEmail: l.user?.email ?? null,
          userFullName: l.user ? `${l.user.firstName} ${l.user.lastName}` : null,
          createdAt: l.createdAt,
        })),
      );
    } catch (error) {
      this.logger.error(`Error retrieving loans for admin: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving loans.');
    }
  }

  /** The compliance read over the audit trail, filtered and paged, newest first. */
  async auditTrail(query: AuditTrailQuery): Promise<BaseResponse<AuditTrailPageDto>> {
    try {
      const where: Prisma.AuditTrailWhereInput = query.failuresOnly
        ? {
            outcome: { not: AuditOutcome.Success },
            ...(query.from ? { createdAt: { gte: query.from } } : {}),
          }
        : {
            ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } } : {}),
            ...(query.userId && query.userId.trim() !== '' ? { userId: query.userId } : {}),
            ...(query.action && query.action.trim() !== '' ? { action: query.action } : {}),
            ...(query.outcome ? { outcome: query.outcome } : {}),
          };

      const page = Math.max(1, query.page);
      const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, query.pageSize));

      const [total, rows] = await Promise.all([
        this.prisma.auditTrail.count({ where }),
        this.prisma.auditTrail.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);

      return ok('Audit trail retrieved successfully', {
        entries: rows.map((a) => ({
          id: Number(a.id),
          action: a.action,
          outcome: a.outcome,
          userId: a.userId,
          userEmail: a.userEmail,
          userRoles: a.userRoles,
          ipAddress: a.ipAddress,
          userAgent: a.userAgent,
          httpMethod: a.httpMethod,
          path: a.path,
          correlationId: a.correlationId,
          entityType: a.entityType,
          entityId: a.entityId,
          amount: toNumberOrNull(a.amount),
          reference: a.reference,
          statusMessage: a.statusMessage,
          requestSnapshot: a.requestSnapshot,
          durationMs: a.durationMs,
          occurredAt: a.createdAt,
        })),
        page,
        pageSize,
        totalCount: total,
        totalPages: Math.ceil(total / pageSize),
      });
    } catch (error) {
      this.logger.error(`Error retrieving the audit trail: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving the audit trail');
    }
  }
}
