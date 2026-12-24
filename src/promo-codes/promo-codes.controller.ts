import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PromoCodesService } from './promo-codes.service';
import {
  GeneratePromoCodesDto,
  ListPromoCodesQueryDto,
} from './dto/promo-codes.dto';

type AuthedRequest = { user?: { id?: string; userType?: string } };

/** Admin dashboard → Promo codes. Patients redeem codes through the signup checkout, not here. */
@ApiTags('Promo codes')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('promo-codes')
export class PromoCodesController {
  constructor(private readonly promoCodes: PromoCodesService) {}

  private assertAdmin(req: AuthedRequest) {
    if (req.user?.userType !== 'admin') {
      throw new ForbiddenException('Admin access required');
    }
  }

  @Get()
  async list(
    @Req() req: AuthedRequest,
    @Query() query: ListPromoCodesQueryDto,
  ) {
    this.assertAdmin(req);
    return {
      success: true,
      data: await this.promoCodes.list(query.status, query.search),
    };
  }

  @Post()
  async generate(
    @Req() req: AuthedRequest,
    @Body() dto: GeneratePromoCodesDto,
  ) {
    this.assertAdmin(req);
    return {
      success: true,
      data: await this.promoCodes.generate(dto.count, dto.label, req.user?.id),
    };
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  async revoke(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    this.assertAdmin(req);
    return { success: true, data: await this.promoCodes.revoke(id) };
  }
}
