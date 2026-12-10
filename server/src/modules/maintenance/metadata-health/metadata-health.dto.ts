import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import type { MetadataHealthIssue } from '../content-verification/content-verification.repository';

const ISSUES = [
  'all',
  'priority',
  'missingTitle',
  'missingAuthor',
  'missingDescription',
  'missingSeriesPosition',
  'identityConflict',
  'staleVerification',
] as const;

export class MetadataHealthListDto {
  @IsOptional()
  @IsIn(ISSUES)
  issue?: MetadataHealthIssue | 'all' | 'priority';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class MetadataHealthSuggestionDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  fileId!: number;
}
