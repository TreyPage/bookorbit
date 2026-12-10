import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { Permission } from '@bookorbit/types';

import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { RequireAnyPermission } from '../../../common/decorators/require-any-permission.decorator';
import type { RequestUser } from '../../../common/types/request-user';
import { ContentVerificationService } from './content-verification.service';
import { ContentVerificationSchedulerService, type ContentVerificationSchedule } from './content-verification-scheduler.service';
import { ListContentVerificationDto } from './dto/list-content-verification.dto';
import { ReviewContentVerificationDto } from './dto/review-content-verification.dto';
import { PreviewContentVerificationCorrectionDto } from './dto/preview-content-verification-correction.dto';

@Controller('maintenance/content-verification')
@RequirePermission(Permission.LibraryDownload)
export class ContentVerificationController {
  constructor(
    private readonly service: ContentVerificationService,
    private readonly scheduler: ContentVerificationSchedulerService,
  ) {}

  @Get('background/status')
  @RequireAnyPermission(Permission.ManageLibraries, Permission.ManageAppSettings)
  getBackgroundStatus() {
    return this.scheduler.getStatus();
  }

  @Get('background/history')
  @RequireAnyPermission(Permission.ManageLibraries, Permission.ManageAppSettings)
  getBackgroundHistory() {
    return this.scheduler.getRunHistory();
  }

  @Post('background/providers/test-identity')
  @RequirePermission(Permission.ManageLibraries)
  testIdentityProvider() {
    return this.service.testIdentityProvider();
  }

  @Post('background/providers/test-transcription')
  @RequirePermission(Permission.ManageLibraries)
  testTranscriptionProvider() {
    return this.service.testTranscriptionProvider();
  }

  @Get('background/providers')
  @RequireAnyPermission(Permission.ManageLibraries, Permission.ManageAppSettings)
  getProviders() {
    return this.service.providerHealth();
  }

  @Get('background/settings')
  @RequireAnyPermission(Permission.ManageLibraries, Permission.ManageAppSettings)
  getBackgroundSettings() {
    return this.scheduler.getSchedule();
  }

  @Put('background/settings')
  @RequireAnyPermission(Permission.ManageLibraries, Permission.ManageAppSettings)
  updateBackgroundSettings(@Body() body: Partial<ContentVerificationSchedule>) {
    return this.scheduler.updateSchedule(body);
  }

  @Post('background/queue-all')
  @RequirePermission(Permission.ManageLibraries)
  queueAll() {
    return this.scheduler.queueAll();
  }

  @Post('background/run')
  @RequirePermission(Permission.ManageLibraries)
  runBackgroundBatch() {
    return this.scheduler.startBatch();
  }

  @Post('background/pause')
  @RequirePermission(Permission.ManageLibraries)
  pauseBackground() {
    return this.scheduler.pause();
  }

  @Post('background/resume')
  @RequirePermission(Permission.ManageLibraries)
  resumeBackground() {
    return this.scheduler.resume();
  }

  @Post('background/cancel')
  @RequirePermission(Permission.ManageLibraries)
  cancelBackground() {
    return this.scheduler.cancel();
  }

  @Post('background/retry')
  @RequirePermission(Permission.ManageLibraries)
  retryBackground() {
    return this.scheduler.retry();
  }

  @Get()
  list(@Query() dto: ListContentVerificationDto, @CurrentUser() user: RequestUser) {
    return this.service.list(user, dto.page, dto.pageSize, dto.filter);
  }

  @Get(':fileId/history')
  getHistory(@Param('fileId', ParseIntPipe) fileId: number, @CurrentUser() user: RequestUser) {
    return this.service.getHistory(user, fileId);
  }

  @Get(':fileId')
  getResult(@Param('fileId', ParseIntPipe) fileId: number, @CurrentUser() user: RequestUser) {
    return this.service.getResult(user, fileId);
  }

  @Patch(':fileId/review')
  @RequirePermission(Permission.LibraryEditMetadata)
  reviewFile(@Param('fileId', ParseIntPipe) fileId: number, @Body() dto: ReviewContentVerificationDto, @CurrentUser() user: RequestUser) {
    return this.service.reviewFile(user, fileId, dto.reviewStatus, dto.reviewNote);
  }

  @Get(':fileId/correction/targets')
  @RequirePermission(Permission.LibraryEditMetadata)
  searchCorrectionTargets(@Param('fileId', ParseIntPipe) fileId: number, @Query('q') query: string | undefined, @CurrentUser() user: RequestUser) {
    return this.service.searchCorrectionTargets(user, fileId, query);
  }

  @Post(':fileId/correction/preview')
  @RequirePermission(Permission.LibraryEditMetadata)
  previewCorrection(
    @Param('fileId', ParseIntPipe) fileId: number,
    @Body() dto: PreviewContentVerificationCorrectionDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.previewCorrection(user, fileId, dto);
  }

  @Post(':fileId/correction/execute')
  @RequirePermission(Permission.LibraryEditMetadata, Permission.LibraryDeleteBooks)
  executeCorrection(
    @Param('fileId', ParseIntPipe) fileId: number,
    @Body() dto: PreviewContentVerificationCorrectionDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.executeCorrection(user, fileId, dto);
  }

  @Post(':fileId/verify')
  @RequirePermission(Permission.LibraryEditMetadata)
  verifyFile(@Param('fileId', ParseIntPipe) fileId: number, @CurrentUser() user: RequestUser) {
    return this.service.verifyFile(user, fileId);
  }
}
