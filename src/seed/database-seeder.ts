import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { addDays } from '../common/dates.js';
import { money, round2, toDb } from '../common/money.js';
import { UsersService } from '../auth/users.service.js';
import { AppConfig } from '../config/app-config.js';
import { ALL_ROLES, isOutstanding, LoanApprovalStatus, LoanTypes, Roles, WalletTransactionType } from '../domain/domain.js';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PaymentGateway } from '../payments/payment-gateway.js';
import { PrismaService, type Db } from '../prisma/prisma.service.js';

export const DEFAULT_SEED_PASSWORD = 'Password123';

/** A clean pair for walking the whole flow by hand: a lender with money, a borrower with no history. */
export const E2E_LOANER_EMAIL = 'folake.loaner@baboon.test';
export const E2E_LOANEE_EMAIL = 'emeka.loanee@baboon.test';

const LENDER_EMAIL = 'lender@baboon.test';
/** Spending money for the seeded lender, so loans can be funded in testing. */
const LENDER_FLOAT = 2_000_000;
const E2E_LOANER_FLOAT = 500_000;

/**
 * Creates the roles the application depends on, the configured administrators, and - for local
 * development - a set of demo users with wallets, banks, loans and ledger history.
 */
@Injectable()
export class DatabaseSeeder {
  private readonly logger = new Logger(DatabaseSeeder.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly config: AppConfig,
    private readonly gateway: PaymentGateway,
  ) {}

  async seed(): Promise<void> {
    for (const role of ALL_ROLES) {
      if (await this.users.ensureRole(role)) this.logger.log(`Created role ${role}`);
    }

    // Reconciled on every start: the list in configuration is the source of truth.
    await this.seedConfiguredAdmins();

    // Guarded per user, so this pair can be added to a database seeded before they existed.
    await this.seedEndToEndUsers();

    // The demo data is laid down once, so restarts do not stack duplicate loans.
    if (await this.users.findByEmail(LENDER_EMAIL)) {
      this.logger.log('Seed data already present, skipping');
      return;
    }

    // One transaction: a later failure must not leave orphaned users behind that the guard
    // above would then skip over, wedging the database half-seeded.
    await this.prisma.$transaction((tx) => this.seedDemoData(tx), { timeout: 120_000, maxWait: 10_000 });
  }

  /**
   * Administrators get no wallet and no bank - they never transact - and arrive with email
   * confirmed and profile complete, so the holder only ever logs in.
   */
  private async seedConfiguredAdmins(): Promise<void> {
    const admins = this.config.seeding.admins;
    if (admins.length === 0) {
      this.logger.warn('No administrators configured (SEED_ADMINS / SEED_ADMINS_FILE) - nobody can reach the admin endpoints.');
      return;
    }

    for (const admin of admins) {
      if (await this.users.findByEmail(admin.email)) {
        this.logger.log(`Admin ${admin.email} already present`);
        continue;
      }

      const { result, user } = await this.users.create(
        {
          email: admin.email,
          firstName: admin.firstName,
          lastName: admin.lastName ?? '',
          phoneNumber: admin.phoneNumber?.replace(/^\++/, '') ?? null,
          emailConfirmed: true,
          stateOfResidence: admin.stateOfResidence ?? 'Lagos',
          employmentStatus: admin.employmentStatus ?? 'Full-time Employed',
          // null, not false: no wallet is ever created for an administrator.
          walletCreated: null,
        },
        admin.password ?? DEFAULT_SEED_PASSWORD,
      );

      if (!result.succeeded || !user) {
        // Loud but not fatal: one malformed entry must not stop the app booting.
        this.logger.error(`Could not seed admin ${admin.email}: ${result.errors.join(', ')}`);
        continue;
      }

      await this.users.addToRole(user.id, Roles.Admin);
      this.logger.log(`Seeded Admin ${admin.email}`);
    }
  }

  private async seedEndToEndUsers(): Promise<void> {
    const loaner = await this.ensureUser('Folake', 'Adeyemi', E2E_LOANER_EMAIL, '+2348035000001', Roles.Loaner);
    const loanee = await this.ensureUser('Emeka', 'Nwachukwu', E2E_LOANEE_EMAIL, '+2348035000002', Roles.Loanee);

    // The lender needs a balance to lend from; the borrower starts empty, which makes "fund the
    // wallet, then repay" a real step.
    await this.ensureWallet(this.prisma, loaner, E2E_LOANER_FLOAT);
    await this.ensureWallet(this.prisma, loanee, 0);

    // A saved bank each, so withdrawal is reachable.
    await this.ensureBank(this.prisma, loaner);
    await this.ensureBank(this.prisma, loanee);
  }

  private async ensureUser(firstName: string, lastName: string, email: string, phone: string, role: string): Promise<User> {
    const existing = await this.users.findByEmail(email);
    if (existing) {
      this.logger.log(`Seed user ${email} already present`);
      return existing;
    }

    const user = await this.createUser(this.prisma, firstName, lastName, email, phone, role);
    this.logger.log(`Seeded ${role} ${email}`);
    return user;
  }

  private async seedDemoData(tx: Prisma.TransactionClient): Promise<void> {
    const lender = await this.createUser(tx, 'Lucy', 'Lender', LENDER_EMAIL, '+2348030000002', Roles.Loaner);

    const borrowers = [
      await this.createUser(tx, 'Chidi', 'Okeke', 'chidi@baboon.test', '+2348031000001', Roles.Loanee),
      await this.createUser(tx, 'Ngozi', 'Eze', 'ngozi@baboon.test', '+2348031000002', Roles.Loanee),
      await this.createUser(tx, 'Tunde', 'Bello', 'tunde@baboon.test', '+2348031000003', Roles.Loanee),
      await this.createUser(tx, 'Amara', 'Nwosu', 'amara@baboon.test', '+2348031000004', Roles.Loanee),
    ];

    for (const borrower of borrowers) {
      await this.createWallet(tx, borrower, 0);
      await this.createBank(tx, borrower);
    }
    await this.createWallet(tx, lender, 0);

    // One loan per borrower, covering every funded state: two settled, one disbursed and
    // untouched, one part paid.
    const specs: [User, number, number, LoanApprovalStatus, string][] = [
      [borrowers[0]!, 95_000, 90, LoanApprovalStatus.Repaid, 'Rent'],
      [borrowers[1]!, 80_000, 60, LoanApprovalStatus.Repaid, 'School fees'],
      [borrowers[2]!, 100_000, 20, LoanApprovalStatus.Disbursed, 'Home appliance'],
      [borrowers[3]!, 45_000, 10, LoanApprovalStatus.PendingRepayment, 'Medical bills'],
    ];

    const now = new Date();
    let repaid = 0;
    let pending = 0;

    for (const [borrower, amount, daysAgo, status, purpose] of specs) {
      const takenOn = addDays(now, -daysAgo);
      const settled = status === LoanApprovalStatus.Repaid;
      const toPayBack = round2(money(amount).times('1.10'));
      // A part-paid loan has covered a third of what it owes; a settled one, all of it.
      const amountRepaid = settled ? toPayBack : status === LoanApprovalStatus.PendingRepayment ? round2(toPayBack.dividedBy(3)) : money(0);

      const loan = await tx.loanRequest.create({
        data: {
          amount: toDb(amount),
          amountToPayBack: toDb(toPayBack),
          amountRepaid: toDb(amountRepaid),
          // Settled loans fell due in the past; outstanding ones are still ahead.
          paybackDate: settled ? addDays(takenOn, 30) : addDays(now, 30),
          loanType: LoanTypes.Personal,
          loanPurpose: purpose,
          status,
          approvedBy: lender.email,
          approvedByUserId: lender.id,
          disbursedAt: takenOn,
          repaidAt: settled ? addDays(takenOn, 30) : null,
          userId: borrower.id,
          initiatedBy: borrower.email,
          createdAt: takenOn,
          modifiedAt: takenOn,
        },
      });

      await this.addTransaction(tx, lender.id, borrower.id, amount, takenOn, WalletTransactionType.Disbursement, loan.id, `Loan #${loan.id} disbursement`);

      if (amountRepaid.gt(0)) {
        await this.addTransaction(tx, borrower.id, lender.id, amountRepaid, loan.repaidAt ?? loan.modifiedAt, WalletTransactionType.Repayment, loan.id, `Loan #${loan.id} repayment`);
      }

      // Outstanding loans left money sitting in the borrower's wallet, less what they repaid.
      if (isOutstanding(status)) {
        await tx.wallet.update({ where: { userId: borrower.id }, data: { balance: { increment: toDb(money(amount).minus(amountRepaid)) } } });
      }

      if (settled) repaid++;
      if (status === LoanApprovalStatus.PendingRepayment) pending++;
    }

    // The lender keeps a float so their funded book can grow during testing.
    await tx.wallet.update({ where: { userId: lender.id }, data: { balance: { increment: toDb(LENDER_FLOAT) } } });

    this.logger.log(
      `Seeded ${borrowers.length + 1} users (${borrowers.length} borrowers), ${specs.length} loans - ${repaid} repaid, ${pending} pending repayment`,
    );
  }

  private async createUser(db: Db, firstName: string, lastName: string, email: string, phone: string, role: string): Promise<User> {
    const { result, user } = await this.users.create(
      { email, firstName, lastName, phoneNumber: phone.replace(/^\++/, ''), emailConfirmed: true, walletCreated: true },
      DEFAULT_SEED_PASSWORD,
      db,
    );
    if (!result.succeeded || !user) throw new Error(`Could not seed user ${email}: ${result.errors.join(', ')}`);

    const roleResult = await this.users.addToRole(user.id, role, db);
    if (!roleResult.succeeded) throw new Error(`Could not give ${email} the ${role} role: ${roleResult.errors.join(', ')}`);

    return user;
  }

  private async ensureWallet(db: Db, user: User, balance: number): Promise<void> {
    if (await db.wallet.findUnique({ where: { userId: user.id } })) return;
    await this.createWallet(db, user, balance);
  }

  /**
   * With Instantly, the wallet is a real virtual account at the gateway, issued under the
   * user's id exactly as registration does it, so money paid into it (or simulated into it)
   * reaches this wallet. With Mock, a predictable number from the phone: 90 + its last 8 digits.
   */
  private async createWallet(db: Db, user: User, openingBalance: number): Promise<void> {
    const now = new Date();
    const fullName = `${user.firstName} ${user.lastName}`;

    let account: Prisma.WalletAccountUncheckedCreateInput;
    if (this.config.paymentProvider === 'Mock') {
      const accountNumber = `90${(user.phoneNumber ?? '').slice(-8)}`;
      account = {
        accountName: fullName,
        bankAccountName: fullName,
        bankAccountNumber: accountNumber,
        bankName: 'Baboon Test Bank',
        currency: 'NGN',
        accountRef: `seed_${randomUUID().replace(/-/g, '')}`.slice(0, 24),
        accountHolderId: user.id,
        providerCreatedAt: now,
        userId: user.id,
      };
    } else {
      const issued = (await this.gateway.createVirtualAccount(fullName, user.id, user.email))?.data;
      if (!issued?.bankAccountNumber) {
        throw new Error(
          `The payment provider issued no virtual account for seed user ${user.email}. Is Instantly.gateway.api running at ${this.config.instantly.baseUrl}?`,
        );
      }
      account = {
        accountName: issued.accountName,
        bankAccountName: issued.bankAccountName,
        bankAccountNumber: issued.bankAccountNumber,
        bankName: issued.bankName,
        currency: issued.currency,
        accountRef: issued.accountRef,
        accountHolderId: issued.accountHolderId,
        providerCreatedAt: issued.createdAt ? new Date(issued.createdAt) : now,
        userId: user.id,
      };
    }

    const created = await db.walletAccount.create({ data: { ...account, createdAt: now, modifiedAt: now } });

    await db.wallet.create({
      data: {
        balance: toDb(openingBalance),
        userId: user.id,
        walletIdentifier: created.bankAccountNumber!,
        walletAccountId: created.id,
        createdAt: now,
        modifiedAt: now,
      },
    });
  }

  private async ensureBank(db: Db, user: User): Promise<void> {
    if ((await db.bank.count({ where: { userId: user.id } })) > 0) return;
    await this.createBank(db, user);
  }

  private async createBank(db: Db, user: User): Promise<void> {
    const now = new Date();
    await db.bank.create({
      data: {
        bankCode: '058',
        bankName: 'Baboon Test Bank',
        accountNumber: `90${(user.phoneNumber ?? '').slice(-8)}`,
        userId: user.id,
        createdAt: now,
        modifiedAt: now,
      },
    });
  }

  private async addTransaction(
    db: Db,
    fromUserId: string,
    toUserId: string,
    amount: Parameters<typeof money>[0],
    occurredAt: Date,
    type: WalletTransactionType,
    loanRequestId: number,
    narration: string,
  ): Promise<void> {
    await db.walletTransaction.create({
      data: {
        transactAmount: toDb(money(amount)),
        fromUserId,
        toUserId,
        type,
        reference: `SEED-${type.toUpperCase().slice(0, 3)}-${String(loanRequestId).padStart(6, '0')}`,
        narration,
        loanRequestId,
        createdAt: occurredAt,
        modifiedAt: occurredAt,
      },
    });
  }
}
