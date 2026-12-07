import { Controller, Get, Param, ParseIntPipe, Query } from '@nestjs/common';
import { Permission } from '@bookorbit/types';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import type { RequestUser } from '../../../common/types/request-user';
import { MetadataHealthListDto, MetadataHealthSuggestionDto } from './metadata-health.dto';
import { MetadataHealthService } from './metadata-health.service';

@Controller('maintenance/metadata-health')
@RequirePermission(Permission.LibraryEditMetadata)
export class MetadataHealthController {
  constructor(private readonly service: MetadataHealthService) {}

  @Get()
  list(@Query() dto: MetadataHealthListDto, @CurrentUser() user: RequestUser) {
    return this.service.list(user, dto);
  }

  @Get(':bookId/evidence')
  evidence(@Param('bookId', ParseIntPipe) bookId: number, @CurrentUser() user: RequestUser) {
    return this.service.evidence(bookId, user);
  }

  @Get(':bookId/suggestions')
  suggestions(@Param('bookId', ParseIntPipe) bookId: number, @Query() dto: MetadataHealthSuggestionDto, @CurrentUser() user: RequestUser) {
    return this.service.suggestions(bookId, dto.fileId, user);
  }
}
