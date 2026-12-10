import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export class ListContentVerificationDto {
  @IsOptional()
  @IsIn(['all', 'needs_review', 'reviewed', 'mismatch', 'verified', 'unverified', 'history'])
  filter: 'all' | 'needs_review' | 'reviewed' | 'mismatch' | 'verified' | 'unverified' | 'history' = 'all';

  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  page = 1;

  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 50;
}
