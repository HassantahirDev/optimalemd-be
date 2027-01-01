import { IsBoolean, IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * States FormaMD's physicians are licensed in. Keep in sync with SERVED_STATES in
 * the frontend (src/components/Landing/states.ts). A consult outside these states
 * isn't allowed, so the server enforces it too.
 */
export const SERVED_STATE_CODES = ['AL', 'AZ', 'CA', 'CO', 'FL', 'GA', 'HI', 'LA', 'MI', 'OK', 'PA', 'TX', 'UT', 'VA'];

export class CreateIntroCallDto {
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(60)
  firstName: string;

  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(60)
  lastName: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail({}, { message: 'Please enter a valid email address' })
  @MaxLength(254)
  email: string;

  @Transform(trim) @IsString() @Matches(/^[0-9+()\-\s.]{7,20}$/, { message: 'Please enter a valid phone number' })
  phone: string;

  /** YYYY-MM-DD */
  @Transform(trim) @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Please enter your date of birth' })
  dateOfBirth: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(SERVED_STATE_CODES, { message: "Intro calls are only available in the states we serve" })
  state: string;

  @Transform(trim) @IsOptional() @IsString() @MaxLength(500)
  reason?: string;

  @IsString() @IsNotEmpty()
  slotId: string;

  /** Visitor's IANA time zone, used for their confirmation email. */
  @IsOptional() @IsString() @MaxLength(64)
  timeZone?: string;

  @IsBoolean()
  consent: boolean;
}

export class ConfirmIntroCallDto {
  @IsString() @IsNotEmpty()
  paymentIntentId: string;
}
