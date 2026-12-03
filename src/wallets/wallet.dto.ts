import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MoneyAmount, OptionalText, Rule, ToNumber, ToText, isFiniteNumber } from '../common/validation.js';
import { PinProtected } from '../pin/pin-protected.js';

/** Withdraws from the caller's wallet to one of their saved bank accounts. */
@PinProtected()
export class TransferToBankDto {
  @ApiProperty({ example: '0123456789' })
  @ToText()
  @Rule<unknown>('accountNumber', (v) => typeof v === 'string' && v.trim() !== '', 'Enter the account number to withdraw to.')
  accountNumber: string;

  @ApiProperty({ example: '058' })
  @ToText()
  @Rule<unknown>('bankCode', (v) => typeof v === 'string' && v.trim() !== '', 'Choose the bank to withdraw to.')
  bankCode: string;

  @ApiProperty({ example: 5000 })
  @ToNumber()
  @Rule<unknown>('amountNumber', (v) => v === undefined || v === null || isFiniteNumber(v), 'Amount must be a number.')
  @MoneyAmount('Amount')
  amount: number;

  @ApiPropertyOptional({ example: 'Rent' })
  @ToText()
  @OptionalText('Narration', 200)
  narration?: string | null;

  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('TransactionPin', 32)
  transactionPin?: string | null;
}

/** Pays into the caller's own wallet as if from a bank, confirmed with their PIN. Not mapped in production. */
@PinProtected()
export class FundMyWalletDto {
  @ApiProperty({ example: 10000 })
  @ToNumber()
  @Rule<unknown>('amountNumber', (v) => v === undefined || v === null || isFiniteNumber(v), 'Amount must be a number.')
  @MoneyAmount('Amount')
  amount: number;

  @ApiPropertyOptional()
  @ToText()
  @OptionalText('Narration', 200)
  narration?: string | null;

  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('TransactionPin', 32)
  transactionPin?: string | null;
}

/** A payment landing on a virtual account, as the provider reports it. */
export interface ProviderCredit {
  bankAccountNumber: string;
  amount: number;
  /** The provider's own reference: the idempotency key. */
  reference?: string | null;
  narration?: string | null;
}

/** The provider reporting that an accepted withdrawal did not reach the bank. */
export interface WithdrawalFailure {
  /** The withdrawal's own reference (WDR-…), which the provider echoes back. */
  reference: string;
  reason?: string | null;
  /** What the provider says the failed transfer was for, in naira. */
  amount?: number | null;
}
