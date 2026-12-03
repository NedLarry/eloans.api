import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { addDays, utcDate } from '../common/dates.js';
import { formatN0 } from '../common/money.js';
import { MoneyAmount, OptionalText, Rule, ToNumber, ToText, ToUtcDate, isFiniteNumber } from '../common/validation.js';
import { LoanLimits, LoanTypes } from '../domain/domain.js';
import { PinProtected } from '../pin/pin-protected.js';

/** A loan has to be repayable at least a week out, and inside a year. */
const MINIMUM_TERM_DAYS = 7;
const MAXIMUM_TERM_DAYS = 365;

const today = () => utcDate(new Date());

/** The apply form. Rules and messages are the C# LoanRequestCommandValidator's. */
export class LoanRequestDto {
  @ApiProperty({ example: 50000, description: `At most ${LoanLimits.MaximumRequestAmount}` })
  @ToNumber()
  @Rule<unknown>('amountPositive', (v) => isFiniteNumber(v) && v > 0, 'Enter how much you want to borrow')
  @Rule<unknown>(
    'amountMaximum',
    (v) => !isFiniteNumber(v) || v <= LoanLimits.MaximumRequestAmount,
    `You cannot request more than ${formatN0(LoanLimits.MaximumRequestAmount)} naira`,
  )
  @MoneyAmount('Amount')
  amount: number;

  @ApiProperty({ example: '2027-01-15T00:00:00Z' })
  @ToUtcDate()
  @Rule<Date | null>(
    'paybackMinimum',
    (v) => v instanceof Date && utcDate(v) >= addDays(today(), MINIMUM_TERM_DAYS),
    `Pick a payback date at least ${MINIMUM_TERM_DAYS} days away`,
  )
  @Rule<Date | null>(
    'paybackMaximum',
    (v) => !(v instanceof Date) || utcDate(v) <= addDays(today(), MAXIMUM_TERM_DAYS),
    `A loan cannot run longer than ${MAXIMUM_TERM_DAYS} days`,
  )
  paybackDate: Date;

  @ApiProperty({ example: 57500, description: 'Principal plus the interest the borrower is offering' })
  @ToNumber()
  @Rule<unknown, LoanRequestDto>(
    'payBackCoversAmount',
    (v, o) => isFiniteNumber(v) && (!isFiniteNumber(o.amount) || v >= o.amount),
    'What you pay back cannot be less than what you borrow',
  )
  @MoneyAmount('AmountToPayBack')
  amountToPayBack: number;

  @ApiProperty({ example: 'Rent' })
  @ToText()
  @Rule<unknown>('purposeRequired', (v) => typeof v === 'string' && v.trim() !== '', 'Tell us what the loan is for')
  @Rule<unknown>('purposeLength', (v) => typeof v !== 'string' || v.length <= 500, 'Keep the purpose under 500 characters')
  loanPurpose?: string | null;

  @ApiProperty({ example: 'Personal', description: 'One of: Personal. Tolerant of labels like "Personal-Loan".' })
  @ToText()
  @Rule<unknown>('loanTypeKnown', (v) => typeof v === 'string' && LoanTypes.isKnown(v), `Loan type must be: ${LoanTypes.All.join(', ')}`)
  loanType?: string | null;
}

/** A borrower paying back. Leave the amount out to settle the loan in full. */
@PinProtected()
export class RepayLoanDto {
  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('TransactionPin', 32)
  transactionPin?: string | null;

  @ApiPropertyOptional({ example: 25000, description: 'Omit to settle the outstanding balance in full.' })
  @ToNumber()
  @MoneyAmount('Amount')
  amount?: number | null;
}

/** Approve and fund in one call. */
@PinProtected()
export class FundLoanDto {
  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('TransactionPin', 32)
  transactionPin?: string | null;
}
