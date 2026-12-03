import { Injectable, Logger } from '@nestjs/common';
import { ConcurrencyError, InvalidOperationError } from '../common/errors.js';
import { formatN2, money, toDb, type MoneyLike } from '../common/money.js';
import { Prisma, type Wallet, type WalletTransaction } from '../generated/prisma/client.js';
import type { WalletTransactionType } from '../domain/domain.js';
import type { Db } from '../prisma/prisma.service.js';

/**
 * Moves money between wallets and records it. Nothing here opens or commits a transaction:
 * the caller owns it, because a transfer is only correct alongside whatever else it is part of
 * (a loan status change, a repayment total).
 *
 * Every balance write is conditional on the wallet's version, the stand-in for Postgres xmin:
 * two concurrent payments touching one wallet cannot both read the old balance and silently
 * erase each other - the second fails with a ConcurrencyError and the transaction rolls back.
 * The wallet objects passed in are updated in place to the values written.
 */
@Injectable()
export class WalletLedgerService {
  private readonly logger = new Logger(WalletLedgerService.name);

  async transfer(
    db: Db,
    from: Wallet,
    to: Wallet,
    amount: MoneyLike,
    type: WalletTransactionType,
    reference: string,
    narration?: string | null,
    loanRequestId?: number | null,
  ): Promise<WalletTransaction> {
    const value = money(amount);

    if (value.lte(0)) {
      throw new RangeError('A transfer must be for a positive amount.');
    }

    if (money(from.balance).lt(value)) {
      throw new InvalidOperationError(
        `Wallet ${from.walletIdentifier} has ${formatN2(from.balance)}, which is less than ${formatN2(value)}.`,
      );
    }

    await this.adjust(db, from, value.negated());
    await this.adjust(db, to, value);

    const now = new Date();
    const transaction = await db.walletTransaction.create({
      data: {
        transactAmount: toDb(value),
        fromUserId: from.userId,
        toUserId: to.userId,
        type,
        reference,
        narration: narration ?? null,
        loanRequestId: loanRequestId ?? null,
        createdAt: now,
        modifiedAt: now,
      },
    });

    this.logger.log(`Staged ${type} of ${value.toFixed(2)} from ${from.userId} to ${to.userId}, ref ${reference}`);
    return transaction;
  }

  /**
   * Credits a wallet from outside the platform - a bank payment landing on the virtual account.
   * There is no counterparty wallet, so the holder is on both sides and the type tells them apart.
   */
  async credit(
    db: Db,
    wallet: Wallet,
    amount: MoneyLike,
    type: WalletTransactionType,
    reference: string,
    narration?: string | null,
  ): Promise<WalletTransaction> {
    const value = money(amount);

    if (value.lte(0)) {
      throw new RangeError('A credit must be for a positive amount.');
    }

    await this.adjust(db, wallet, value);

    const now = new Date();
    const transaction = await db.walletTransaction.create({
      data: {
        transactAmount: toDb(value),
        fromUserId: wallet.userId,
        toUserId: wallet.userId,
        type,
        reference,
        narration: narration ?? null,
        createdAt: now,
        modifiedAt: now,
      },
    });

    this.logger.log(`Staged ${type} of ${value.toFixed(2)} into ${wallet.walletIdentifier}, ref ${reference}`);
    return transaction;
  }

  /**
   * Debits a wallet for money leaving the platform. Like `credit`, the holder is on both sides
   * of the ledger row.
   */
  async debit(
    db: Db,
    wallet: Wallet,
    amount: MoneyLike,
    type: WalletTransactionType,
    reference: string,
    narration?: string | null,
  ): Promise<WalletTransaction> {
    const value = money(amount);

    if (value.lte(0)) {
      throw new RangeError('A debit must be for a positive amount.');
    }

    if (money(wallet.balance).lt(value)) {
      throw new InvalidOperationError(
        `Wallet ${wallet.walletIdentifier} has ${formatN2(wallet.balance)}, which is less than ${formatN2(value)}.`,
      );
    }

    await this.adjust(db, wallet, value.negated());

    const now = new Date();
    return db.walletTransaction.create({
      data: {
        transactAmount: toDb(value),
        fromUserId: wallet.userId,
        toUserId: wallet.userId,
        type,
        reference,
        narration: narration ?? null,
        createdAt: now,
        modifiedAt: now,
      },
    });
  }

  /** Writes the new balance only if nobody else has written since this wallet was read. */
  private async adjust(db: Db, wallet: Wallet, delta: MoneyLike): Promise<void> {
    const balance = toDb(money(wallet.balance).plus(money(delta)));
    const now = new Date();

    const { count } = await db.wallet.updateMany({
      where: { id: wallet.id, version: wallet.version },
      data: { balance, version: { increment: 1 }, modifiedAt: now },
    });

    if (count === 0) {
      throw new ConcurrencyError(`Wallet ${wallet.walletIdentifier} was updated by another payment.`);
    }

    wallet.balance = new Prisma.Decimal(balance);
    wallet.version += 1;
    wallet.modifiedAt = now;
  }
}
