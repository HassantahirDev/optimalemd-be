import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_CODES_PER_BATCH } from '../promo-codes.service';

export class GeneratePromoCodesDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_CODES_PER_BATCH)
  count: number;

  /** Who the codes are for, e.g. "Instagram – Jane Doe". */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;
}

export class ListPromoCodesQueryDto {
  @IsOptional()
  @IsIn(['UNUSED', 'USED', 'REVOKED'])
  status?: 'UNUSED' | 'USED' | 'REVOKED';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}
