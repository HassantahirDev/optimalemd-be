import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  CareerApplicationStatus,
  CareerEmploymentType,
  CareerJobStatus,
} from '@prisma/client';

// ─── Admin: job posts ───────────────────────────────────────────────────────

export class CreateCareerJobDto {
  @IsString()
  @MinLength(3)
  @MaxLength(160)
  title: string;

  /** Lower-case words joined by dashes. Made from the title when left out. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'slug may only contain lower-case letters, numbers and dashes',
  })
  slug?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  department?: string;

  @IsEnum(CareerEmploymentType)
  employmentType: CareerEmploymentType;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  engagementLabel?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  location: string;

  @IsBoolean()
  isRemote: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  remoteCountries?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(160)
  compensation?: string;

  @IsString()
  @MinLength(20)
  @MaxLength(400)
  summary: string;

  @IsString()
  @MinLength(50)
  @MaxLength(20000)
  descriptionMarkdown: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  screeningQuestions?: string[];

  @IsBoolean()
  workSamplesRequired: boolean;

  @IsEnum(CareerJobStatus)
  status: CareerJobStatus;

  /** ISO date. Send null to remove the closing date. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  closesAt?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1000)
  sortOrder?: number;
}

export class UpdateCareerJobDto extends PartialType(CreateCareerJobDto) {}

// ─── Admin: applications ────────────────────────────────────────────────────

export class UpdateCareerApplicationDto {
  @IsOptional()
  @IsEnum(CareerApplicationStatus)
  status?: CareerApplicationStatus;

  /** 1 to 5 stars. Send null to clear. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  adminNotes?: string;
}

// ─── Public: application form (multipart, so every field arrives as text) ──

export class ApplyForCareerJobDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  fullName: string;

  @IsEmail({}, { message: 'Please enter a valid email address' })
  @MaxLength(200)
  email: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  location?: string;

  @IsString({ message: 'Please add your LinkedIn profile link' })
  @MaxLength(300)
  linkedinUrl: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  portfolioUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  healthcareExperience?: string;

  /** JSON array of links to case studies or other work. */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  workSampleLinks?: string;

  /** JSON array of answers, in the same order as the job's screening questions. */
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  screeningAnswers?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  expectedCompensation?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  availability?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  coverNote?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  source?: string;

  @IsIn(['true'], { message: 'Please agree to the privacy notice to apply' })
  consent: string;

  /** Spam trap: hidden from people, so it is only ever filled in by bots. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  website?: string;
}
