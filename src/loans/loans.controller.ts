import { Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Audit } from '../audit/audit.interceptor.js';
import { Authorize } from '../auth/auth.guard.js';
import { badRequest } from '../common/http.js';
import { parseEnum, PLATFORM_USERS, Roles } from '../domain/domain.js';
import { FundLoanDto, LoanRequestDto, RepayLoanDto } from './loan.dto.js';
import { LOAN_SCOPE_ORDINALS, LoanScope, LoansService } from './loans.service.js';

const loanId = new ParseIntPipe({ errorHttpStatusCode: 400 });

/**
 * Everything to do with loans, split strictly by role. The class admits the two transacting
 * roles (keeping Admin out); each action then names the one role it belongs to. Both halves
 * are enforced again in the services, because a decorator is one edit away from removal.
 *
 * Static routes are declared before `:id` so they are matched first.
 */
@ApiTags('Loan')
@ApiBearerAuth()
@Controller('api/Loan')
@Authorize(...PLATFORM_USERS)
export class LoansController {
  constructor(private readonly loans: LoansService) {}

  // ---- borrowing: Loanee only -----------------------------------------------------------

  /** Opens a loan request. */
  @Post()
  @Authorize(Roles.Loanee)
  @Audit({ action: 'Loan.Request', amount: (i) => i.amount as number })
  loanRequest(@Body() request: LoanRequestDto) {
    return this.loans.requestLoan(request);
  }

  /** Whether the caller may open a new request, and why not if they may not. */
  @Get('eligibility')
  @Authorize(Roles.Loanee)
  @Audit('GetLoanEligibility')
  eligibility() {
    return this.loans.getEligibility();
  }

  /** The caller's own loans. `scope` is All, Due, History or Outstanding. */
  @Get('mine')
  @Authorize(Roles.Loanee)
  @Audit('GetMyLoans')
  @ApiQuery({ name: 'scope', required: false, enum: LOAN_SCOPE_ORDINALS })
  myLoans(@Query('scope') scope?: string) {
    const parsed = scope === undefined || scope === '' ? LoanScope.All : parseEnum(scope, LOAN_SCOPE_ORDINALS);
    if (!parsed) throw badRequest(`The value '${scope}' is not valid for scope.`);
    return this.loans.myLoans(parsed);
  }

  /** Outstanding loans on or past their payback date - the repayment screen. */
  @Get('due')
  @Authorize(Roles.Loanee)
  @Audit('GetMyLoans')
  dueLoans() {
    return this.loans.myLoans(LoanScope.Due);
  }

  /** Settled loans - the history screen. */
  @Get('history')
  @Authorize(Roles.Loanee)
  @Audit('GetMyLoans')
  history() {
    return this.loans.myLoans(LoanScope.History);
  }

  // ---- lending: Loaner only -------------------------------------------------------------

  /** The signed-in lender's funded book, with its totals. */
  @Get('funded')
  @Authorize(Roles.Loaner)
  @Audit('GetFundedLoans')
  fundedLoans() {
    return this.loans.fundedLoans();
  }

  // ---- shared ---------------------------------------------------------------------------

  /** The open loan market. */
  @Get('loan-list')
  @Audit('LoanList')
  loanRequestList() {
    return this.loans.marketList();
  }

  /** A borrower paying back, in full or in part. Requires the transaction PIN. */
  @Post(':id/repay')
  @Authorize(Roles.Loanee)
  @Audit({ action: 'Loan.Repay', entityType: 'LoanRequest', entityId: (i) => String(i.id), amount: (i) => i.amount as number })
  repayLoan(@Param('id', loanId) id: number, @Body() request: RepayLoanDto) {
    return this.loans.repayLoan(id, request);
  }

  /** Approve and disburse in one call - the lender's single "approve and fund". Requires the PIN. */
  @Post(':id/fund')
  @Authorize(Roles.Loaner)
  @Audit({ action: 'Loan.Fund', entityType: 'LoanRequest', entityId: (i) => String(i.id) })
  fundLoan(@Param('id', loanId) id: number, @Body() _request: FundLoanDto) {
    return this.loans.fundLoan(id);
  }

  /** One loan, visible only to the borrower and the lender who funded it. */
  @Get(':id')
  @Audit('GetLoanById')
  loanById(@Param('id', loanId) id: number) {
    return this.loans.loanById(id);
  }
}
