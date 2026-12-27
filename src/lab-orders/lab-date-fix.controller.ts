import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Request } from 'express';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';
import { LabOrdersService } from './lab-orders.service';

/**
 * TEMPORARY: one-off back-fill of lab dates for lab orders created before the
 * lab date started coming from the results. Lists every lab order that has
 * results, and lets each one's lab date be read from its results by AI (or
 * typed in) one at a time. Used by the frontend page /lab-date-fix.
 *
 * No login: every request must carry ?key= matching the LAB_DATE_FIX_KEY env
 * var. Without that env var the whole thing answers 404, so removing the env
 * var switches it off. Delete this file (and the page) once the dates are done.
 */
@ApiExcludeController()
@Controller('lab-date-fix')
export class LabDateFixController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
    private readonly labOrders: LabOrdersService,
  ) {}

  private assertKey(key: string | undefined) {
    const expected = process.env.LAB_DATE_FIX_KEY?.trim();
    if (!expected || expected.length < 24) throw new NotFoundException();
    const given = Buffer.from(String(key ?? ''));
    const want = Buffer.from(expected);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      throw new UnauthorizedException('Invalid or missing key');
    }
  }

  @Get('orders')
  async list(@Query('key') key: string, @Query('search') search?: string) {
    this.assertKey(key);
    const q = search?.trim();
    const orders = await this.prisma.labOrder.findMany({
      where: {
        // Only orders whose results have been uploaded: those are the ones a date can be read from.
        OR: [{ resultFiles: { some: {} } }, { resultsPath: { not: null } }],
        // Patient self-uploads already carry the test date the patient entered.
        NOT: { source: 'self_upload' },
        ...(q
          ? {
              patient: {
                OR: [
                  { firstName: { contains: q, mode: 'insensitive' as const } },
                  { lastName: { contains: q, mode: 'insensitive' as const } },
                  {
                    primaryEmail: { contains: q, mode: 'insensitive' as const },
                  },
                ],
              },
            }
          : {}),
      },
      include: {
        patient: {
          select: {
            id: true,
            patientId: true,
            firstName: true,
            lastName: true,
            primaryEmail: true,
          },
        },
        items: { include: { labTestType: { select: { name: true } } } },
        resultFiles: {
          select: { createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: [
        { patient: { lastName: 'asc' } },
        { patient: { firstName: 'asc' } },
        { createdAt: 'asc' },
      ],
      take: 1000,
    });

    return {
      success: true,
      data: orders.map((o) => ({
        id: o.id,
        status: o.status,
        orderDate: o.createdAt,
        scheduledDate: o.scheduledDate,
        resultsUploadedAt: o.resultFiles[0]?.createdAt ?? null,
        resultFileCount: o.resultFiles.length || (o.resultsPath ? 1 : 0),
        tests: o.items.map((i) => i.labTestType.name),
        patient: {
          id: o.patient.id,
          patientNumber: o.patient.patientId,
          name:
            [o.patient.firstName, o.patient.lastName]
              .filter(Boolean)
              .join(' ') || 'Unnamed patient',
          email: o.patient.primaryEmail,
        },
      })),
    };
  }

  /** Reads the draw date from this order's results with AI and saves it as the lab date. */
  @Post('orders/:id/extract')
  @HttpCode(HttpStatus.OK)
  async extract(
    @Query('key') key: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ) {
    this.assertKey(key);
    // A signed-in admin's token (if the browser has one) is only forwarded when
    // a result file has to be fetched from another backend.
    const result = await this.ai.applyLabCollectionDate(
      id,
      req.headers.authorization,
    );
    return { success: true, data: result };
  }

  /** The date typed in by hand, when the AI couldn't find one ("YYYY-MM-DD", or null to clear). */
  @Patch('orders/:id/date')
  async setDate(
    @Query('key') key: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body('scheduledDate') scheduledDate: string | null,
  ) {
    this.assertKey(key);
    const order = await this.labOrders.setScheduledDate(
      id,
      scheduledDate || null,
    );
    return { success: true, data: { scheduledDate: order.scheduledDate } };
  }
}
