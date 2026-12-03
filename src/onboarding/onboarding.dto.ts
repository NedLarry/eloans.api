import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { OptionalText, Rule, ToText } from '../common/validation.js';
import { parseEnum, UserRole } from '../domain/domain.js';
import { PhoneNumbers } from './phone-number.js';

const notEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/**
 * FluentValidation's AspNetCoreCompatibleEmailValidator and DataAnnotations' [EmailAddress]:
 * one '@', not first, not last. Null passes; the "required" rule reports a missing value.
 */
const looksLikeEmail = (v: unknown): boolean => {
  if (v === null || v === undefined) return true;
  if (typeof v !== 'string') return false;
  const at = v.indexOf('@');
  return at > 0 && at !== v.length - 1 && at === v.lastIndexOf('@');
};

const ROLE_ORDINALS: readonly UserRole[] = [UserRole.Loaner, UserRole.Loanee];

/** Rules and messages are the C# RegisterUserCommandValidator's. */
export class RegisterUserDto {
  @ApiProperty({ example: 'Chidi' })
  @ToText()
  @Rule('firstNameRequired', notEmpty, 'First name is required')
  firstName: string;

  @ApiProperty({ example: 'Okeke' })
  @ToText()
  @Rule('lastNameRequired', notEmpty, 'Last Name is required')
  lastName: string;

  @ApiProperty({ example: 'chidi@example.com' })
  @ToText()
  @Rule('emailRequired', notEmpty, 'Email is required')
  @Rule('emailFormat', looksLikeEmail, 'Invalid email format')
  email: string;

  @ApiProperty({ example: 'Password123', description: 'At least 10 characters, with a digit.' })
  @ToText()
  @Rule('passwordRequired', notEmpty, 'Password is required')
  password: string;

  @ApiProperty({ example: '08012345678' })
  @ToText()
  @Rule('phoneRequired', notEmpty, "'Phone Number' must not be empty.")
  @Rule<unknown>('phoneValid', (v) => typeof v === 'string' && PhoneNumbers.isValid(v), 'Invalid mobile number')
  phoneNumber: string;

  @ApiPropertyOptional({ example: 'Lagos' })
  @ToText()
  @Rule<unknown>('stateLength', (v) => v === null || v === undefined || (typeof v === 'string' && v.length <= 100), 'State of residence is too long')
  stateOfResidence?: string | null;

  @ApiPropertyOptional({ example: 'Full-time Employed' })
  @ToText()
  @Rule<unknown>('employmentLength', (v) => v === null || v === undefined || (typeof v === 'string' && v.length <= 100), 'Employment status is too long')
  employmentStatus?: string | null;

  /**
   * Loaner to lend, Loanee to borrow - by name or as 0/1. Omitted, it is Loaner: the C# enum's
   * default value, kept so existing clients register exactly as they did.
   */
  @ApiProperty({ enum: ROLE_ORDINALS, example: 'Loanee' })
  @Transform(({ value }) => (value === undefined || value === null ? UserRole.Loaner : (parseEnum(value, ROLE_ORDINALS) ?? value)))
  @Rule<unknown>('roleKnown', (v) => ROLE_ORDINALS.includes(v as UserRole), 'Role must be either Loaner (lender) or Loanee (borrower)')
  role: UserRole = UserRole.Loaner;
}

export class LoginDto {
  @ApiProperty({ example: 'chidi@baboon.test' })
  @ToText()
  @Rule('emailRequired', notEmpty, 'email is required')
  @Rule('emailFormat', looksLikeEmail, 'The email field is not a valid e-mail address.')
  email: string;

  @ApiProperty({ example: 'Password123' })
  @ToText()
  @Rule('passwordRequired', notEmpty, 'password is required')
  password: string;
}

export class RefreshTokenDto {
  @ApiProperty()
  @ToText()
  @OptionalText('RefreshToken', 512)
  refreshToken?: string | null;
}

export class ValidateEmailTokenDto {
  @ApiProperty({ example: 'chidi@example.com' })
  @ToText()
  @Rule('emailFormat', looksLikeEmail, 'The EmailAddress field is not a valid e-mail address.')
  emailAddress?: string | null;

  @ApiProperty()
  @ToText()
  @OptionalText('EmailToken', 2048)
  emailToken?: string | null;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'chidi@example.com' })
  @ToText()
  @Rule('emailFormat', looksLikeEmail, 'The Email field is not a valid e-mail address.')
  email?: string | null;
}

export class ResetPasswordDto {
  @ApiProperty()
  @ToText()
  @OptionalText('Email', 320)
  email?: string | null;

  @ApiProperty()
  @ToText()
  @OptionalText('NewPassword', 512)
  newPassword?: string | null;

  @ApiProperty()
  @ToText()
  @OptionalText('ConfirmPassword', 512)
  confirmPassword?: string | null;

  @ApiProperty()
  @ToText()
  @OptionalText('Token', 2048)
  token?: string | null;
}

export class AddBankDto {
  @ApiProperty({ example: '058' })
  @ToText()
  @OptionalText('BankCode', 32)
  bankCode?: string | null;

  @ApiPropertyOptional({ example: 'Guaranty Trust Bank' })
  @ToText()
  @OptionalText('BankName', 200)
  bankName?: string | null;

  @ApiProperty({ example: '0123456789' })
  @ToText()
  @OptionalText('AccountNumber', 32)
  accountNumber?: string | null;
}
