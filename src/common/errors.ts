/** The outcome of checking a transaction PIN. Names cross the wire as the 403's ResponseCode. */
export enum PinVerificationResult {
  Ok = 'Ok',
  /** The user has never set one; the client should send them to set it up. */
  NotSet = 'NotSet',
  Incorrect = 'Incorrect',
  /** Too many wrong attempts; refused until the lockout expires. */
  LockedOut = 'LockedOut',
}

/** A PIN that is missing, wrong or locked out. Mapped to 403 with the result as ResponseCode. */
export class TransactionPinError extends Error {
  constructor(
    readonly result: PinVerificationResult,
    message: string,
  ) {
    super(message);
    this.name = 'TransactionPinError';
  }
}

/** C# InvalidOperationException: the exception middleware answered these with 403. */
export class InvalidOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidOperationError';
  }
}

/**
 * Two writers raced on the same wallet: the version it read was no longer current. Stands in
 * for EF's DbUpdateConcurrencyException over Postgres xmin.
 */
export class ConcurrencyError extends Error {
  constructor(message = 'The row was changed by another operation.') {
    super(message);
    this.name = 'ConcurrencyError';
  }
}

/** Request validation failed (FluentValidation's ValidationException). Mapped to 400. */
export class RequestValidationError extends Error {
  constructor(readonly errors: { property: string; message: string }[]) {
    super(
      `Validation failed: ${errors.map((e) => `\n -- ${e.property}: ${e.message} Severity: Error`).join('')}`,
    );
    this.name = 'RequestValidationError';
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Prisma's unique-constraint violation. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}
