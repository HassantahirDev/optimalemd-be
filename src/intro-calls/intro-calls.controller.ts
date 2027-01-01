import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ConfirmIntroCallDto, CreateIntroCallDto } from './dto/intro-call.dto';
import { IntroCallsService } from './intro-calls.service';

/** Tiny per-IP limiter for the public booking endpoint (single-instance, best-effort). */
const attempts = new Map<string, number[]>();
function rateLimit(ip: string, max = 8, windowMs = 60 * 60 * 1000) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    throw new HttpException('Too many booking attempts. Please try again later.', HttpStatus.TOO_MANY_REQUESTS);
  }
  recent.push(now);
  attempts.set(ip, recent);
  if (attempts.size > 5000) attempts.clear();
}

const clientIp = (req: any) =>
  String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';

@ApiTags('Intro Calls')
@Controller('intro-calls')
export class IntroCallsController {
  constructor(private readonly introCalls: IntroCallsService) {}

  // Public ────────────────────────────────────────────

  // INTRO CALLS PAUSED: public access disabled; restore by uncommenting.
  // These three routes need no login, so they are commented out to keep the
  // public from booking/paying. Doctor/admin routes below stay live.
  /*
  @Get('slots')
  @ApiOperation({ summary: 'Open intro-call times (no physician details)' })
  async slots() {
    return { success: true, data: await this.introCalls.listOpenSlots() };
  }

  @Post()
  @ApiOperation({ summary: 'Book an intro call as a guest; returns a card PaymentIntent' })
  async create(@Body() dto: CreateIntroCallDto, @Req() req: any) {
    rateLimit(clientIp(req));
    return { success: true, data: await this.introCalls.createBooking(dto) };
  }

  @Post('confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Confirm an intro call after the card payment succeeds' })
  async confirm(@Body() dto: ConfirmIntroCallDto) {
    return { success: true, data: await this.introCalls.confirmBooking(dto.paymentIntentId) };
  }
  */

  // Doctor / admin ─────────────────────────────────────

  @Get('staff')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Intro calls for the signed-in doctor (admins see all)" })
  async staffList(@Req() req: any, @Query('scope') scope?: string) {
    const data = await this.introCalls.listForStaff(req.user, scope === 'past' ? 'past' : 'upcoming');
    return { success: true, data };
  }

  @Get('admin/guests')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Admin: intro-call guests and conversions (filter: guests | converted | all)' })
  async adminGuests(@Req() req: any, @Query('filter') filter?: string, @Query('search') search?: string) {
    const f = filter === 'converted' || filter === 'all' ? filter : 'guests';
    return { success: true, data: await this.introCalls.listGuestsForAdmin(req.user, f, search) };
  }

  @Post(':id/signup-invite')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @HttpCode(200)
  @ApiOperation({ summary: 'Email the guest a sign-up link that keeps their intro call on record' })
  async signupInvite(@Req() req: any, @Param('id') id: string) {
    return { success: true, data: await this.introCalls.sendSignupInvite(req.user, id) };
  }
}
