import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CareerApplicationStatus, CareerJob, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import slugify from 'slugify';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from '../mailer/mailer.service';
import {
  ApplyForCareerJobDto,
  CreateCareerJobDto,
  UpdateCareerApplicationDto,
  UpdateCareerJobDto,
} from './dto/careers.dto';
import {
  MAX_TOTAL_BYTES,
  MAX_WORK_SAMPLE_FILES,
  ValidatedUpload,
  removeApplicationDir,
  storedFilePath,
  validateUpload,
  writeUploads,
} from './careers.files';
import { applicantReceiptEmail, hrNotificationEmail } from './careers.emails';

/** Fields the public job list needs. */
const JOB_LIST_SELECT = {
  id: true,
  slug: true,
  title: true,
  department: true,
  employmentType: true,
  engagementLabel: true,
  location: true,
  isRemote: true,
  compensation: true,
  summary: true,
  publishedAt: true,
  closesAt: true,
} satisfies Prisma.CareerJobSelect;

const APPLICATIONS_PER_IP_PER_HOUR = 5;
const MAX_WORK_SAMPLE_LINKS = 10;

export type ApplyFiles = {
  resume?: Express.Multer.File[];
  workSamples?: Express.Multer.File[];
};

@Injectable()
export class CareersService {
  private readonly logger = new Logger(CareersService.name);
  /** Recent application times per visitor IP, for a simple rate limit. */
  private readonly recentApplications = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailer: MailerService,
    private readonly config: ConfigService,
  ) {}

  private get hrEmail(): string {
    return this.config.get<string>('CAREERS_NOTIFY_EMAIL') || 'hr@formamd.com';
  }

  private get frontendUrl(): string {
    return (
      this.config.get<string>('FRONTEND_URL') || 'https://formamd.com'
    ).replace(/\/+$/, '');
  }

  /** OPEN and not past its closing date. */
  isAcceptingApplications(
    job: Pick<CareerJob, 'status' | 'closesAt'>,
  ): boolean {
    return (
      job.status === 'OPEN' &&
      (!job.closesAt || job.closesAt.getTime() > Date.now())
    );
  }

  // ─── Public ─────────────────────────────────────────────────────────────

  async listOpenJobs() {
    return this.prisma.careerJob.findMany({
      where: {
        status: 'OPEN',
        OR: [{ closesAt: null }, { closesAt: { gt: new Date() } }],
      },
      orderBy: [{ sortOrder: 'asc' }, { publishedAt: 'desc' }],
      select: JOB_LIST_SELECT,
    });
  }

  /** Drafts are only visible to admins (for previewing before publishing). */
  async getPublicJob(slug: string, viewerIsAdmin: boolean) {
    const job = await this.prisma.careerJob.findUnique({ where: { slug } });
    if (!job || (job.status === 'DRAFT' && !viewerIsAdmin)) {
      throw new NotFoundException('Job not found');
    }
    return {
      ...job,
      isAcceptingApplications: this.isAcceptingApplications(job),
    };
  }

  /** Recent successful applications from this IP within the last hour. */
  private recentFrom(ip: string): number[] {
    const hourAgo = Date.now() - 60 * 60 * 1000;
    return (this.recentApplications.get(ip) || []).filter((t) => t > hourAgo);
  }

  private assertUnderRateLimit(ip: string) {
    if (this.recentFrom(ip).length >= APPLICATIONS_PER_IP_PER_HOUR) {
      throw new HttpException(
        'Too many applications from this connection. Please try again in an hour, or email us instead.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** Only successful applications count, so fixing form errors never locks anyone out. */
  private recordApplication(ip: string) {
    this.recentApplications.set(ip, [...this.recentFrom(ip), Date.now()]);
    if (this.recentApplications.size > 5000) {
      for (const key of [...this.recentApplications.keys()]) {
        if (this.recentFrom(key).length === 0)
          this.recentApplications.delete(key);
      }
    }
  }

  /** Accepts "linkedin.com/in/x" as well as full links; only http(s) is allowed. */
  private normalizeUrl(raw: string | undefined, label: string): string | null {
    const value = (raw || '').trim();
    if (!value) return null;
    const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
      ? value
      : `https://${value}`;
    let url: URL;
    try {
      url = new URL(withProtocol);
    } catch {
      throw new BadRequestException(`${label} isn't a valid link`);
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !url.hostname.includes('.')
    ) {
      throw new BadRequestException(`${label} isn't a valid link`);
    }
    return url.toString();
  }

  private parseJsonArray(raw: string | undefined, label: string): unknown[] {
    if (!raw || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      /* fall through */
    }
    throw new BadRequestException(`${label} could not be read`);
  }

  private clean(value: string | undefined, max: number): string | null {
    const v = (value || '').trim();
    return v ? v.slice(0, max) : null;
  }

  async apply(
    slug: string,
    dto: ApplyForCareerJobDto,
    files: ApplyFiles,
    ip: string,
  ) {
    // Bots fill in the hidden "website" field. Pretend it worked and store nothing.
    if (dto.website && dto.website.trim()) {
      this.logger.warn(`Spam application ignored for "${slug}"`);
      return { applicationId: null, jobTitle: '' };
    }

    const job = await this.prisma.careerJob.findUnique({ where: { slug } });
    if (!job || job.status === 'DRAFT')
      throw new NotFoundException('Job not found');
    if (!this.isAcceptingApplications(job)) {
      throw new BadRequestException(
        'This role is no longer accepting applications.',
      );
    }

    this.assertUnderRateLimit(ip);

    const fullName = dto.fullName.trim().replace(/\s+/g, ' ');
    const email = dto.email.trim().toLowerCase();

    // Links
    const linkedinUrl = this.normalizeUrl(
      dto.linkedinUrl,
      'Your LinkedIn link',
    );
    if (!linkedinUrl) {
      throw new BadRequestException('Please add your LinkedIn profile link.');
    }
    const linkedinHost = new URL(linkedinUrl).hostname.toLowerCase();
    if (
      linkedinHost !== 'linkedin.com' &&
      !linkedinHost.endsWith('.linkedin.com')
    ) {
      throw new BadRequestException(
        'Please use your LinkedIn profile link, e.g. linkedin.com/in/your-name.',
      );
    }
    const portfolioUrl = this.normalizeUrl(
      dto.portfolioUrl,
      'Your website / portfolio link',
    );
    const rawLinks = this.parseJsonArray(
      dto.workSampleLinks,
      'Work example links',
    );
    if (rawLinks.length > MAX_WORK_SAMPLE_LINKS) {
      throw new BadRequestException(
        `Please add at most ${MAX_WORK_SAMPLE_LINKS} work example links`,
      );
    }
    const workSampleLinks = rawLinks
      .map((l, i) =>
        this.normalizeUrl(
          typeof l === 'string' ? l : '',
          `Work example link ${i + 1}`,
        ),
      )
      .filter((l): l is string => !!l);

    // Screening questions: one answer per question, in order.
    const rawAnswers = this.parseJsonArray(
      dto.screeningAnswers,
      'Your answers',
    );
    const screeningAnswers = job.screeningQuestions.map((question, i) => {
      const value = rawAnswers[i];
      const answer = typeof value === 'string' ? value.trim() : '';
      if (!answer)
        throw new BadRequestException(`Please answer: "${question}"`);
      if (answer.length > 3000)
        throw new BadRequestException(
          `Your answer to "${question}" is too long`,
        );
      return { question, answer };
    });

    const expectedCompensation = this.clean(dto.expectedCompensation, 200);
    const availability = this.clean(dto.availability, 200);
    if (!expectedCompensation)
      throw new BadRequestException('Please tell us your expected fee or rate');
    if (!availability)
      throw new BadRequestException(
        'Please tell us your timeline or availability',
      );

    // Files
    const resumeFiles = files.resume || [];
    const sampleFiles = files.workSamples || [];
    if (resumeFiles.length !== 1)
      throw new BadRequestException('Please attach your CV');
    if (sampleFiles.length > MAX_WORK_SAMPLE_FILES) {
      throw new BadRequestException(
        `Please attach at most ${MAX_WORK_SAMPLE_FILES} work example files`,
      );
    }
    const uploads: ValidatedUpload[] = [
      validateUpload(resumeFiles[0], 'RESUME'),
      ...sampleFiles.map((f) => validateUpload(f, 'WORK_SAMPLE')),
    ];
    const sampleBytes = uploads
      .filter((u) => u.kind === 'WORK_SAMPLE')
      .reduce((sum, u) => sum + u.buffer.length, 0);
    if (sampleBytes > MAX_TOTAL_BYTES) {
      throw new BadRequestException(
        'Your work examples add up to more than 25 MB. Please remove a file or share it as a link instead.',
      );
    }

    // Proof of practical work, when the role asks for it.
    const healthcareExperience = this.clean(dto.healthcareExperience, 5000);
    if (job.workSamplesRequired) {
      if (!healthcareExperience || healthcareExperience.length < 30) {
        throw new BadRequestException(
          'Please describe your practical healthcare work (at least a few sentences)',
        );
      }
    }

    const existing = await this.prisma.careerApplication.findFirst({
      where: { jobId: job.id, email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        `You've already applied for this role. To update your application, email ${this.hrEmail}.`,
      );
    }

    const applicationId = randomUUID();
    let fileRows: ReturnType<typeof writeUploads>;
    try {
      fileRows = writeUploads(applicationId, uploads);
    } catch (error) {
      removeApplicationDir(applicationId);
      this.logger.error(
        `Could not save uploaded files: ${error?.message || error}`,
      );
      throw new HttpException(
        'We could not save your files. Please try again.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    let application: { id: string };
    try {
      application = await this.prisma.careerApplication.create({
        data: {
          id: applicationId,
          jobId: job.id,
          fullName,
          email,
          phone: this.clean(dto.phone, 40),
          location: this.clean(dto.location, 120),
          linkedinUrl,
          portfolioUrl,
          healthcareExperience,
          workSampleLinks,
          screeningAnswers,
          expectedCompensation,
          availability,
          coverNote: this.clean(dto.coverNote, 5000),
          source: this.clean(dto.source, 60)?.toLowerCase() ?? null,
          consentAt: new Date(),
          files: { create: fileRows },
        },
      });
    } catch (error) {
      removeApplicationDir(applicationId);
      throw error;
    }
    this.recordApplication(ip);

    // Emails go out in the background; a mail problem must not lose the application.
    void this.sendApplicationEmails(application.id, job.title).catch((error) =>
      this.logger.error(
        `Application emails failed for ${application.id}: ${error?.message || error}`,
      ),
    );

    return { applicationId: application.id, jobTitle: job.title };
  }

  private async sendApplicationEmails(applicationId: string, jobTitle: string) {
    const app = await this.prisma.careerApplication.findUnique({
      where: { id: applicationId },
      include: { files: true },
    });
    if (!app) return;

    const resume = app.files.find((f) => f.kind === 'RESUME');
    const hr = hrNotificationEmail({
      applicationId: app.id,
      jobTitle,
      fullName: app.fullName,
      email: app.email,
      phone: app.phone,
      location: app.location,
      linkedinUrl: app.linkedinUrl,
      portfolioUrl: app.portfolioUrl,
      healthcareExperience: app.healthcareExperience,
      workSampleLinks: app.workSampleLinks,
      screeningAnswers:
        (app.screeningAnswers as { question: string; answer: string }[]) || [],
      expectedCompensation: app.expectedCompensation,
      availability: app.availability,
      coverNote: app.coverNote,
      source: app.source,
      fileNames: app.files.map(
        (f) =>
          `${f.kind === 'RESUME' ? 'CV' : 'Work example'}: ${f.originalName}`,
      ),
      adminUrl: `${this.frontendUrl}/superadmin-dashboard/careers?application=${app.id}`,
    });

    try {
      if (resume) {
        await this.mailer.sendEmailWithAttachment(
          this.hrEmail,
          hr.subject,
          hr.text,
          [
            {
              filename: resume.originalName,
              path: storedFilePath(app.id, resume.storedName),
              contentType: resume.mimeType,
            },
          ],
          { html: hr.html, replyTo: app.email },
        );
      } else {
        await this.mailer.sendEmail(
          this.hrEmail,
          hr.subject,
          hr.text,
          hr.html,
          app.email,
        );
      }
    } catch (error) {
      this.logger.error(
        `HR notification failed for ${app.id}: ${error?.message || error}`,
      );
    }

    const receipt = applicantReceiptEmail({
      firstName: app.fullName.split(' ')[0] || app.fullName,
      jobTitle,
      hrEmail: this.hrEmail,
    });
    await this.mailer.sendEmail(
      app.email,
      receipt.subject,
      receipt.text,
      receipt.html,
      this.hrEmail,
    );
  }

  // ─── Admin: overview ───────────────────────────────────────────────────

  async adminStats() {
    const [openJobs, totalApplications, unread, grouped] = await Promise.all([
      this.prisma.careerJob.count({ where: { status: 'OPEN' } }),
      this.prisma.careerApplication.count(),
      this.prisma.careerApplication.count({ where: { viewedAt: null } }),
      this.prisma.careerApplication.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);
    const byStatus = Object.fromEntries(
      Object.values(CareerApplicationStatus).map((s) => [s, 0]),
    ) as Record<CareerApplicationStatus, number>;
    for (const g of grouped) byStatus[g.status] = g._count._all;
    return { openJobs, totalApplications, unread, byStatus };
  }

  // ─── Admin: jobs ────────────────────────────────────────────────────────

  async adminListJobs() {
    const [jobs, unread] = await Promise.all([
      this.prisma.careerJob.findMany({
        orderBy: [
          { status: 'asc' },
          { sortOrder: 'asc' },
          { createdAt: 'desc' },
        ],
        include: { _count: { select: { applications: true } } },
      }),
      this.prisma.careerApplication.groupBy({
        by: ['jobId'],
        where: { viewedAt: null },
        _count: { _all: true },
      }),
    ]);
    const unreadByJob = new Map(unread.map((u) => [u.jobId, u._count._all]));
    return jobs.map(({ _count, ...job }) => ({
      ...job,
      applicationCount: _count.applications,
      unreadCount: unreadByJob.get(job.id) || 0,
      isAcceptingApplications: this.isAcceptingApplications(job),
    }));
  }

  async adminGetJob(id: string) {
    const job = await this.prisma.careerJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException('Job not found');
    return job;
  }

  private async uniqueSlug(base: string, excludeId?: string): Promise<string> {
    const root = (base || 'job').slice(0, 110).replace(/-+$/, '') || 'job';
    let candidate = root;
    for (let n = 2; ; n++) {
      const taken = await this.prisma.careerJob.findFirst({
        where: {
          slug: candidate,
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
        select: { id: true },
      });
      if (!taken) return candidate;
      candidate = `${root}-${n}`;
    }
  }

  private cleanList(values: string[] | undefined, max: number): string[] {
    return (values || [])
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, max);
  }

  async createJob(dto: CreateCareerJobDto) {
    const base = dto.slug || slugify(dto.title, { lower: true, strict: true });
    const slug = await this.uniqueSlug(base);
    return this.prisma.careerJob.create({
      data: {
        slug,
        title: dto.title.trim(),
        department: dto.department?.trim() || null,
        employmentType: dto.employmentType,
        engagementLabel: dto.engagementLabel?.trim() || null,
        location: dto.location.trim(),
        isRemote: dto.isRemote,
        remoteCountries: this.cleanList(dto.remoteCountries, 20),
        compensation: dto.compensation?.trim() || null,
        summary: dto.summary.trim(),
        descriptionMarkdown: dto.descriptionMarkdown.trim(),
        screeningQuestions: this.cleanList(dto.screeningQuestions, 5),
        workSamplesRequired: dto.workSamplesRequired,
        status: dto.status,
        publishedAt: dto.status === 'OPEN' ? new Date() : null,
        closesAt: dto.closesAt ? new Date(dto.closesAt) : null,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async updateJob(id: string, dto: UpdateCareerJobDto) {
    const job = await this.adminGetJob(id);
    const data: Prisma.CareerJobUpdateInput = {};

    if (dto.title !== undefined) data.title = dto.title.trim();
    if (dto.slug !== undefined && dto.slug !== job.slug)
      data.slug = await this.uniqueSlug(dto.slug, id);
    if (dto.department !== undefined)
      data.department = dto.department?.trim() || null;
    if (dto.employmentType !== undefined)
      data.employmentType = dto.employmentType;
    if (dto.engagementLabel !== undefined)
      data.engagementLabel = dto.engagementLabel?.trim() || null;
    if (dto.location !== undefined) data.location = dto.location.trim();
    if (dto.isRemote !== undefined) data.isRemote = dto.isRemote;
    if (dto.remoteCountries !== undefined)
      data.remoteCountries = this.cleanList(dto.remoteCountries, 20);
    if (dto.compensation !== undefined)
      data.compensation = dto.compensation?.trim() || null;
    if (dto.summary !== undefined) data.summary = dto.summary.trim();
    if (dto.descriptionMarkdown !== undefined)
      data.descriptionMarkdown = dto.descriptionMarkdown.trim();
    if (dto.screeningQuestions !== undefined)
      data.screeningQuestions = this.cleanList(dto.screeningQuestions, 5);
    if (dto.workSamplesRequired !== undefined)
      data.workSamplesRequired = dto.workSamplesRequired;
    if (dto.closesAt !== undefined)
      data.closesAt = dto.closesAt ? new Date(dto.closesAt) : null;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.status !== undefined) {
      data.status = dto.status;
      if (dto.status === 'OPEN' && !job.publishedAt)
        data.publishedAt = new Date();
    }

    return this.prisma.careerJob.update({ where: { id }, data });
  }

  async deleteJob(id: string) {
    const job = await this.prisma.careerJob.findUnique({
      where: { id },
      include: { _count: { select: { applications: true } } },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (job._count.applications > 0) {
      throw new BadRequestException(
        'This job has applications, so it can’t be deleted. Close it instead, or delete its applications first.',
      );
    }
    await this.prisma.careerJob.delete({ where: { id } });
    return { deleted: true };
  }

  // ─── Admin: applications ────────────────────────────────────────────────

  async adminListApplications(query: {
    jobId?: string;
    status?: string;
    search?: string;
    unread?: boolean;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 25));
    const where: Prisma.CareerApplicationWhereInput = {};
    if (query.jobId) where.jobId = query.jobId;
    if (
      query.status &&
      (Object.values(CareerApplicationStatus) as string[]).includes(
        query.status,
      )
    ) {
      where.status = query.status as CareerApplicationStatus;
    }
    if (query.unread) where.viewedAt = null;
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { fullName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { location: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.careerApplication.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          fullName: true,
          email: true,
          location: true,
          status: true,
          rating: true,
          viewedAt: true,
          source: true,
          expectedCompensation: true,
          createdAt: true,
          job: { select: { id: true, title: true, slug: true } },
          _count: { select: { files: true } },
        },
      }),
      this.prisma.careerApplication.count({ where }),
    ]);

    return {
      items: items.map(({ _count, ...a }) => ({
        ...a,
        fileCount: _count.files,
      })),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /** Opening an application marks it as seen. */
  async adminGetApplication(id: string) {
    const app = await this.prisma.careerApplication.findUnique({
      where: { id },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            slug: true,
            screeningQuestions: true,
          },
        },
        files: { orderBy: [{ kind: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!app) throw new NotFoundException('Application not found');
    if (!app.viewedAt) {
      const viewedAt = new Date();
      await this.prisma.careerApplication.update({
        where: { id },
        data: { viewedAt },
      });
      app.viewedAt = viewedAt;
    }
    return app;
  }

  async adminUpdateApplication(id: string, dto: UpdateCareerApplicationDto) {
    const app = await this.prisma.careerApplication.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!app) throw new NotFoundException('Application not found');
    const data: Prisma.CareerApplicationUpdateInput = {};
    if (dto.status !== undefined && dto.status !== app.status) {
      data.status = dto.status;
      data.statusUpdatedAt = new Date();
    }
    if (dto.rating !== undefined) data.rating = dto.rating;
    if (dto.adminNotes !== undefined)
      data.adminNotes = dto.adminNotes.trim() || null;
    return this.prisma.careerApplication.update({
      where: { id },
      data,
      select: {
        id: true,
        status: true,
        statusUpdatedAt: true,
        rating: true,
        adminNotes: true,
        updatedAt: true,
      },
    });
  }

  /** Deletes the application and its files from disk. */
  async adminDeleteApplication(id: string) {
    const app = await this.prisma.careerApplication.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!app) throw new NotFoundException('Application not found');
    await this.prisma.careerApplication.delete({ where: { id } });
    removeApplicationDir(id);
    return { deleted: true };
  }

  async getApplicationFile(applicationId: string, fileId: string) {
    const file = await this.prisma.careerApplicationFile.findFirst({
      where: { id: fileId, applicationId },
    });
    if (!file) throw new NotFoundException('File not found');
    const fullPath = storedFilePath(applicationId, file.storedName);
    if (!fs.existsSync(fullPath)) {
      throw new NotFoundException('This file is missing from the server');
    }
    return { file, fullPath };
  }
}
