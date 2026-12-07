import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class ChapterAssistDto {
  @IsString()
  @MaxLength(200)
  baseRevision!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @IsInt({ each: true })
  @Min(0, { each: true })
  points!: number[];

  @IsOptional()
  @IsBoolean()
  discover?: boolean;
}
