import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Audit } from '../audit/audit.interceptor.js';
import { Authorize } from '../auth/auth.guard.js';
import { parseUtcDate } from '../common/dates.js';
import { badRequest } from '../common/http.js';
import { AuditOutcome, LOAN_STATUS_ORDINALS, parseEnum, Roles } from '../domain/domain.js';
import { AdminService } from './admin.service.js';

const OUTCOME_ORDINALS: readonly AuditOutcome[] = [AuditOutcome.Success, AuditOutcome.Denied, AuditOutcome.Failure];

function optionalInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw badRequest(`The value '${value}' is not valid for ${name}.`);
  return parsed;
}

function optionalDate(name: string, value: string | undefined): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = parseUtcDate(value);
  if (!parsed) throw badRequest(`The value '${value}' is not valid for ${name}.`);
  return parsed;
}

/** Back office. Admin only - and the only controller an Admin can reach beyond their own account. */
@ApiTags('Admin')
@ApiBearerAuth()
@Controller('api/Admin')
@Authorize(Roles.Admin)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Get('users')
  @Audit('GetUsers')
  users() {
    return this.admin.users();
  }

  @Get('wallets')
  @Audit('GetWallets')
  wallets() {
    return this.admin.wallets();
  }

  @Get('loans')
  @Audit('GetLoans')
  @ApiQuery({ name: 'status', required: false, enum: LOAN_STATUS_ORDINALS })
  loans(@Query('status') status?: string) {
    const parsed = status === undefined || status === '' ? undefined : parseEnum(status, LOAN_STATUS_ORDINALS);
    if (status && !parsed) throw badRequest(`The value '${status}' is not valid for status.`);
    return this.admin.loans(parsed);
  }

  /** The audit trail, filtered and paged. Reading it is itself audited. */
  @Get('audit-trail')
  @Audit('Admin.ReadAuditTrail')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({ name: 'action', required: false })
  @ApiQuery({ name: 'outcome', required: false, enum: OUTCOME_ORDINALS })
  @ApiQuery({ name: 'failuresOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  auditTrail(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('userId') userId?: string,
    @Query('action') action?: string,
    @Query('outcome') outcome?: string,
    @Query('failuresOnly') failuresOnly?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const parsedOutcome = outcome === undefined || outcome === '' ? undefined : parseEnum(outcome, OUTCOME_ORDINALS);
    if (outcome && !parsedOutcome) throw badRequest(`The value '${outcome}' is not valid for outcome.`);

    const flag = failuresOnly?.trim().toLowerCase();
    if (flag !== undefined && flag !== '' && flag !== 'true' && flag !== 'false') {
      throw badRequest(`The value '${failuresOnly}' is not valid for failuresOnly.`);
    }

    return this.admin.auditTrail({
      from: optionalDate('from', from),
      to: optionalDate('to', to),
      userId,
      action,
      outcome: parsedOutcome,
      failuresOnly: flag === 'true',
      page: optionalInt('page', page, 1),
      pageSize: optionalInt('pageSize', pageSize, 50),
    });
  }
}
