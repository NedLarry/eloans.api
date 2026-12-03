import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { OptionalText, ToText } from '../common/validation.js';

export class UpdateProfileDto {
  @ApiProperty({ example: 'Chidi' })
  @ToText()
  @OptionalText('FirstName', 100)
  firstName?: string | null;

  @ApiProperty({ example: 'Okeke' })
  @ToText()
  @OptionalText('LastName', 100)
  lastName?: string | null;

  @ApiPropertyOptional({ example: '08012345678' })
  @ToText()
  @OptionalText('PhoneNumber', 32)
  phoneNumber?: string | null;

  @ApiPropertyOptional()
  @ToText()
  @OptionalText('StateOfResidence', 100)
  stateOfResidence?: string | null;

  @ApiPropertyOptional()
  @ToText()
  @OptionalText('EmploymentStatus', 100)
  employmentStatus?: string | null;

  @ApiPropertyOptional()
  @ToText()
  @OptionalText('BVN', 32)
  bvn?: string | null;

  @ApiPropertyOptional()
  @ToText()
  @OptionalText('NIN', 32)
  nin?: string | null;
}

/** Creates the transaction PIN - where the client sends a user straight after registration. */
export class SetTransactionPinDto {
  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('Pin', 32)
  pin?: string | null;

  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('ConfirmPin', 32)
  confirmPin?: string | null;
}

/** Changes it. Requires the current PIN - otherwise a hijacked session is a hijacked wallet. */
export class ChangeTransactionPinDto {
  @ApiProperty({ example: '4826' })
  @ToText()
  @OptionalText('CurrentPin', 32)
  currentPin?: string | null;

  @ApiProperty({ example: '7391' })
  @ToText()
  @OptionalText('NewPin', 32)
  newPin?: string | null;

  @ApiProperty({ example: '7391' })
  @ToText()
  @OptionalText('ConfirmNewPin', 32)
  confirmNewPin?: string | null;
}
