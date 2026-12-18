import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { ApplyFiles, CareersService } from './careers.service';
import {
  ApplyForCareerJobDto,
  CreateCareerJobDto,
  UpdateCareerApplicationDto,
  UpdateCareerJobDto,
} from './dto/careers.dto';
import { MAX_FILE_BYTES, MAX_WORK_SAMPLE_FILES } from './careers.files';

/** The visitor's IP, as seen through Azure's proxy (which may append a port). */
function clientIp(req: Request): string {
  const forwarded = (req.headers['x-forwarded-for'] as string | undefined)
    ?.split(',')[0]
    ?.trim();
  const ip = forwarded || req.ip || req.socket?.remoteAddress || 'unknown';
  return /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip) ? ip.replace(/:\d+$/, '') : ip;
}

/** Content-Disposition with a plain fallback name and the real (UTF-8) name. */
function contentDisposition(
  type: 'inline' | 'attachment',
  name: string,
): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

@ApiTags('Careers')
@Controller('careers')
export class CareersController {
  constructor(private readonly careers: CareersService) {}

  private assertAdmin(req: any) {
    if (req.user?.userType !== 'admin') {
      throw new ForbiddenException('Admin access required');
    }
  }

  // ─── Public ─────────────────────────────────────────────────────────────

  @Get('jobs')
  async listOpenJobs() {
    return { success: true, data: await this.careers.listOpenJobs() };
  }

  /** Admins can open drafts here to preview them. */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('jobs/:slug')
  async getJob(@Param('slug') slug: string, @Req() req: any) {
    const viewerIsAdmin = req.user?.userType === 'admin';
    return {
      success: true,
      data: await this.careers.getPublicJob(slug, viewerIsAdmin),
    };
  }

  @Post('jobs/:slug/apply')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'resume', maxCount: 1 },
        { name: 'workSamples', maxCount: MAX_WORK_SAMPLE_FILES },
      ],
      {
        storage: memoryStorage(),
        limits: {
          fileSize: MAX_FILE_BYTES,
          files: 1 + MAX_WORK_SAMPLE_FILES,
          fields: 30,
          fieldSize: 64 * 1024,
        },
      },
    ),
  )
  async apply(
    @Param('slug') slug: string,
    @Body() dto: ApplyForCareerJobDto,
    @UploadedFiles() files: ApplyFiles,
    @Req() req: Request,
  ) {
    const data = await this.careers.apply(
      slug,
      dto,
      files || {},
      clientIp(req),
    );
    return { success: true, message: 'Application received', data };
  }

  // ─── Admin ──────────────────────────────────────────────────────────────

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('admin/stats')
  async stats(@Req() req: any) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.adminStats() };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('admin/jobs')
  async adminJobs(@Req() req: any) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.adminListJobs() };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('admin/jobs/:id')
  async adminJob(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.adminGetJob(id) };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('admin/jobs')
  async createJob(@Req() req: any, @Body() dto: CreateCareerJobDto) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.createJob(dto) };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Put('admin/jobs/:id')
  async updateJob(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCareerJobDto,
  ) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.updateJob(id, dto) };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Delete('admin/jobs/:id')
  async deleteJob(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.deleteJob(id) };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('admin/applications')
  async adminApplications(
    @Req() req: any,
    @Query('jobId') jobId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('unread') unread?: string,
    @Query('page', new ParseIntPipe({ optional: true })) page?: number,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
  ) {
    this.assertAdmin(req);
    const data = await this.careers.adminListApplications({
      jobId: jobId || undefined,
      status: status || undefined,
      search,
      unread: unread === 'true',
      page,
      limit,
    });
    return { success: true, data };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('admin/applications/:id')
  async adminApplication(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    this.assertAdmin(req);
    return { success: true, data: await this.careers.adminGetApplication(id) };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Patch('admin/applications/:id')
  async updateApplication(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCareerApplicationDto,
  ) {
    this.assertAdmin(req);
    return {
      success: true,
      data: await this.careers.adminUpdateApplication(id, dto),
    };
  }

  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Delete('admin/applications/:id')
  async deleteApplication(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    this.assertAdmin(req);
    return {
      success: true,
      data: await this.careers.adminDeleteApplication(id),
    };
  }

  /** Streams a CV or work-sample file. Add ?download=1 to save instead of view. */
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('admin/applications/:id/files/:fileId')
  async applicationFile(
    @Req() req: any,
    @Res() res: Response,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('fileId', ParseUUIDPipe) fileId: string,
    @Query('download') download?: string,
  ) {
    this.assertAdmin(req);
    const { file, fullPath } = await this.careers.getApplicationFile(
      id,
      fileId,
    );
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      contentDisposition(download ? 'attachment' : 'inline', file.originalName),
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    return res.sendFile(fullPath);
  }
}
