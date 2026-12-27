import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PrismaService } from '../prisma/prisma.service';

type LabTrendSourceFile = {
  labOrderId: string;
  resultFileId: string | null;
  // Empty until the lab date is read from the results / entered by hand.
  scheduledDate: Date | null;
  filePath: string;
  fileName: string;
  mimeType: string;
  fileSize: number | null;
  createdAt: Date;
  remotePath: string | null;
};

type LabTrendAnalysisResult = {
  title: string;
  generatedAt: string;
  overallImpression: string;
  categories: Array<{
    key: string;
    title: string;
    summary: string;
    points: Array<{
      date: string;
      testName: string;
      value: string;
      unit: string | null;
      flag: 'normal' | 'high' | 'low' | 'critical' | 'unknown';
      referenceRange: string | null;
      sourceFile: string | null;
    }>;
  }>;
  limitations: string[];
  // Which prompt version produced this note. Stored inside the note itself so a
  // prompt change can invalidate cached analyses without a schema change.
  analysisVersion?: string;
};

@Injectable()
export class AiService {
  private readonly defaultLocation = 'us-central1';
  private readonly defaultModel = 'gemini-2.5-pro';

  // When a lab file isn't on THIS server's disk, try fetching it from each of these
  // backends in order (a file may live on the new OR the old backend). These MUST be
  // real API origins (…azurewebsites.net/api), NOT the frontend domain (formamd.com
  // returns the SPA's HTML for /api/*, which would corrupt the analysis).
  // Overridable via LAB_FILE_REMOTE_BASE_URLS (comma-separated).
  private readonly remoteApiBaseUrls: string[] = (
    process.env.LAB_FILE_REMOTE_BASE_URLS ||
    [
      'https://formamd-production-cpbfg3cdewf9grat.canadacentral-01.azurewebsites.net/api',
      'https://optimaleproduction-ckfmbfgyccfjg3dc.canadacentral-01.azurewebsites.net/api',
      // Staging, so labs uploaded there are analysable too.
      'https://staging-formamd-dzfzabbjc0gyfed4.westus3-01.azurewebsites.net/api',
    ].join(',')
  )
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  private readonly labTrendAnalysisVersion = 'lab-trends-v4-psa';

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  getConfigStatus() {
    const project = this.configService.get<string>('GOOGLE_CLOUD_PROJECT');
    const location = this.getLocation();
    const model = this.getModel();
    const hasCredentialsPath = Boolean(
      this.configService.get<string>('GOOGLE_APPLICATION_CREDENTIALS') ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS,
    );
    const hasCredentialsJson = Boolean(
      this.configService.get<string>('GOOGLE_APPLICATION_CREDENTIALS_JSON') ||
        this.configService.get<string>('GOOGLE_APPLICATION_CREDENTIALS_BASE64'),
    );

    return {
      configured: Boolean(project),
      project: project || null,
      location,
      model,
      authMode: hasCredentialsPath || hasCredentialsJson
        ? 'service-account'
        : 'application-default-credentials',
      missing: project ? [] : ['GOOGLE_CLOUD_PROJECT'],
    };
  }

  async generateSample(prompt: string) {
    if (!prompt?.trim()) {
      throw new BadRequestException('Prompt is required');
    }

    const project = this.configService.get<string>('GOOGLE_CLOUD_PROJECT');
    const location = this.getLocation();
    const model = this.getModel();

    if (!project) {
      throw new BadRequestException(
        'GOOGLE_CLOUD_PROJECT is not configured in the backend environment.',
      );
    }

    try {
      this.ensureVertexCredentials();

      const client = new GoogleGenAI({
        vertexai: true,
        project,
        location,
      });

      const response = await client.models.generateContent({
        model,
        contents: prompt.trim(),
      });

      return {
        model,
        text: response.text || '',
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown Gemini error';

      throw new InternalServerErrorException(
        `Gemini request failed. Check Vertex AI API, billing, IAM, and ADC login. ${message}`,
      );
    }
  }

  async analyzeLabTrendsForAppointment(
    patientId: string,
    appointmentId: string,
    authorization?: string,
    force = false,
  ) {
    if (!patientId || !appointmentId) {
      throw new BadRequestException('patientId and appointmentId are required');
    }

    const appointment = await this.prisma.appointment.findFirst({
      where: { id: appointmentId, patientId },
      select: {
        id: true,
        patientId: true,
        notesSignedAt: true,
        drAssessmentNotes: true,
        labTrendAnalysisHash: true,
        labTrendAnalysisNote: true,
        labTrendAnalysisAt: true,
        patient: {
          select: {
            firstName: true,
            lastName: true,
            dateOfBirth: true,
            gender: true,
          },
        },
      },
    });

    if (!appointment) {
      throw new BadRequestException('Appointment not found for this patient');
    }

    const labOrders = await this.prisma.labOrder.findMany({
      where: { patientId },
      include: {
        items: { include: { labTestType: true } },
        resultFiles: { orderBy: { createdAt: 'asc' } },
      },
      // Orders still waiting for their lab date go after the dated ones, oldest first.
      orderBy: [{ scheduledDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
    });

    const files: LabTrendSourceFile[] = labOrders.flatMap<LabTrendSourceFile>((order) => {
      const resultFiles: LabTrendSourceFile[] = order.resultFiles.map((file) => ({
        labOrderId: order.id,
        resultFileId: file.id,
        scheduledDate: order.scheduledDate,
        filePath: file.filePath,
        fileName: file.fileName,
        mimeType: file.mimeType || this.getMimeType(file.filePath),
        fileSize: file.fileSize ?? null,
        createdAt: file.createdAt,
        remotePath: `/uploads/lab-result-file/${file.id}`,
      }));

      if (resultFiles.length > 0 || !order.resultsPath) {
        return resultFiles;
      }

      return [
        {
          labOrderId: order.id,
          resultFileId: null,
          scheduledDate: order.scheduledDate,
          filePath: order.resultsPath,
          fileName: `legacy-results-${order.id}`,
          mimeType: this.getMimeType(order.resultsPath),
          fileSize: null,
          createdAt: order.updatedAt,
          remotePath: `/uploads/lab-results/${order.id}`,
        },
      ];
    });

    if (files.length === 0) {
      return {
        status: 'no_lab_results',
        skipped: true,
        message: 'No uploaded lab result files were found for this patient.',
      };
    }

    console.log('[AI lab trends] Candidate lab result files:', files.map((file) => ({
      fileName: file.fileName,
      localPath: file.filePath,
      localExists: fs.existsSync(file.filePath),
      remotePath: file.remotePath,
      mimeType: file.mimeType,
      fileSize: file.fileSize,
    })));

    const sourceHash = this.createLabSourceHash(files);
    const cachedNote = appointment.labTrendAnalysisNote;
    const hasUnreadableCachedNote = this.isUnreadableLabTrendNote(cachedNote);
    const cachedTrendData = cachedNote
      ? this.tryParseLabTrendAnalysis(cachedNote)
      : null;
    const canonicalCachedTrendData = cachedTrendData
      ? this.canonicalizeLabTrendDates(cachedTrendData, files)
      : null;
    const existingPatientAnalyses = force
      ? []
      : await this.prisma.appointment.findMany({
          where: {
            patientId,
            labTrendAnalysisNote: { not: null },
          },
          select: {
            id: true,
            labTrendAnalysisHash: true,
            labTrendAnalysisNote: true,
            labTrendAnalysisAt: true,
          },
          orderBy: { labTrendAnalysisAt: 'desc' },
        });

    const reusablePatientAnalysis = existingPatientAnalyses
      .map((analysis) => ({
        ...analysis,
        trendData: analysis.labTrendAnalysisNote
          ? this.canonicalizeLabTrendDates(
              this.tryParseLabTrendAnalysis(analysis.labTrendAnalysisNote),
              files,
            )
          : null,
      }))
      .find((analysis) => {
        if (!analysis.trendData) return false;
        if (this.isUnreadableLabTrendNote(analysis.labTrendAnalysisNote)) return false;
        // An analysis from an older prompt is missing whatever that prompt didn't
        // ask for (PSA, before v4), so it cannot stand in for a current one.
        if (!this.isCurrentAnalysisVersion(analysis.trendData)) return false;

        return analysis.labTrendAnalysisHash === sourceHash ||
          this.cachedTrendCoversFiles(analysis.trendData, files);
      });

    if (reusablePatientAnalysis?.trendData) {
      const analyzedAt = reusablePatientAnalysis.labTrendAnalysisAt || new Date();
      const trendData = {
        ...reusablePatientAnalysis.trendData,
        generatedAt: analyzedAt.toISOString(),
        analysisVersion: this.labTrendAnalysisVersion,
      };
      await this.prisma.appointment.updateMany({
        where: { patientId },
        data: {
          labTrendAnalysisHash: sourceHash,
          labTrendAnalysisNote: JSON.stringify(trendData),
          labTrendAnalysisAt: analyzedAt,
        },
      });

      return {
        status: 'cached',
        skipped: true,
        sourceHash,
        analyzedAt,
        trendData,
      };
    }

    if (
      !force &&
      canonicalCachedTrendData &&
      !hasUnreadableCachedNote &&
      this.isCurrentAnalysisVersion(canonicalCachedTrendData)
    ) {
      const analyzedAt = appointment.labTrendAnalysisAt || new Date();
      const trendData = {
        ...canonicalCachedTrendData,
        generatedAt: analyzedAt.toISOString(),
        analysisVersion: this.labTrendAnalysisVersion,
      };
      await this.prisma.appointment.updateMany({
        where: { patientId },
        data: {
          labTrendAnalysisHash: sourceHash,
          labTrendAnalysisNote: JSON.stringify(trendData),
          labTrendAnalysisAt: analyzedAt,
        },
      });

      return {
        status: 'cached',
        skipped: true,
        sourceHash,
        analyzedAt,
        trendData,
      };
    }

    const rawFreshTrendData = await this.runGeminiLabTrendAnalysis({
      patient: appointment.patient,
      labOrders,
      files,
      authorization,
    });
    const freshTrendData =
      this.canonicalizeLabTrendDates(rawFreshTrendData, files) || rawFreshTrendData;
    const mergedTrendData =
      !force &&
      canonicalCachedTrendData &&
      this.isCurrentAnalysisVersion(canonicalCachedTrendData)
        ? this.mergeLabTrendAnalysis(canonicalCachedTrendData, freshTrendData)
        : freshTrendData;

    const analyzedAt = new Date();
    const trendData = {
      ...mergedTrendData,
      generatedAt: analyzedAt.toISOString(),
      analysisVersion: this.labTrendAnalysisVersion,
    };
    await this.prisma.appointment.updateMany({
      where: { patientId },
      data: {
        labTrendAnalysisHash: sourceHash,
        labTrendAnalysisNote: JSON.stringify(trendData),
        labTrendAnalysisAt: analyzedAt,
      },
    });

    return {
      status: force ? 'reanalyzed' : 'analyzed',
      skipped: false,
      sourceHash,
      analyzedAt,
      trendData,
      insertedIntoNote: false,
    };
  }

  /**
   * Reads the date the blood was drawn from a lab order's uploaded result
   * files (the "collected" date on the report). Returns null when the files
   * don't show one clearly; the caller then asks for it to be entered by hand.
   * Never writes anything.
   *
   * `authorization` is forwarded only when a file has to be fetched from
   * another backend (see readLabFileAsBase64).
   */
  async extractLabCollectionDate(
    labOrderId: string,
    authorization?: string,
  ): Promise<{ date: string | null; source: string | null; fileCount: number }> {
    const order = await this.prisma.labOrder.findUnique({
      where: { id: labOrderId },
      include: { resultFiles: { orderBy: { createdAt: 'asc' } } },
    });
    if (!order) throw new BadRequestException('Lab order not found');

    const files: LabTrendSourceFile[] = order.resultFiles.map((file) => ({
      labOrderId: order.id,
      resultFileId: file.id,
      scheduledDate: order.scheduledDate,
      filePath: file.filePath,
      fileName: file.fileName,
      mimeType: file.mimeType || this.getMimeType(file.filePath),
      fileSize: file.fileSize ?? null,
      createdAt: file.createdAt,
      remotePath: `/uploads/lab-result-file/${file.id}`,
    }));
    if (files.length === 0 && order.resultsPath) {
      files.push({
        labOrderId: order.id,
        resultFileId: null,
        scheduledDate: order.scheduledDate,
        filePath: order.resultsPath,
        fileName: `legacy-results-${order.id}`,
        mimeType: this.getMimeType(order.resultsPath),
        fileSize: null,
        createdAt: order.updatedAt,
        remotePath: `/uploads/lab-results/${order.id}`,
      });
    }
    if (files.length === 0) {
      throw new BadRequestException('This lab order has no result files to read a date from.');
    }

    const project = this.configService.get<string>('GOOGLE_CLOUD_PROJECT');
    if (!project) {
      throw new BadRequestException('GOOGLE_CLOUD_PROJECT is not configured in the backend environment.');
    }
    this.ensureVertexCredentials();
    const client = new GoogleGenAI({ vertexai: true, project, location: this.getLocation() });

    const fileParts = await Promise.all(
      files.map(async (file) => ({
        inlineData: { mimeType: file.mimeType, data: await this.readLabFileAsBase64(file, authorization) },
      })),
    );

    const prompt = `
You are reading laboratory result reports for ONE lab order (one blood draw).
Find the date the specimen was COLLECTED (also printed as "Collected", "Collection Date",
"Date Collected", "Drawn", "Specimen Date" or "Date of Service").
If no collection date is printed, use the date the specimen was RECEIVED by the lab.
Do NOT use the report/printed/finalized date, the patient's date of birth, or any reference dates.
If the files show no clear collection or received date, answer null. Never guess.

Answer with JSON only:
{"date": "YYYY-MM-DD" or null, "source": "the exact label you read the date from, e.g. Collected" or null}
`.trim();

    let raw = '';
    try {
      const response = await client.models.generateContent({
        model: this.configService.get<string>('GEMINI_DATE_MODEL') || 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: prompt }, ...fileParts] }] as any,
        config: { responseMimeType: 'application/json', temperature: 0, topP: 0.1 },
      });
      raw = (response.text || '').trim();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown Gemini error';
      throw new InternalServerErrorException(`Lab date extraction failed. ${message}`);
    }

    let parsed: { date?: unknown; source?: unknown } = {};
    try {
      parsed = JSON.parse(this.extractJsonObject(raw) || raw);
    } catch {
      console.warn('[AI lab date] unreadable answer:', raw.slice(0, 200));
    }

    const date = typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date.trim())
      ? parsed.date.trim()
      : null;
    // Sanity check: a real calendar date, not in the future, not absurdly old.
    const valid = (() => {
      if (!date) return false;
      const d = new Date(`${date}T12:00:00Z`);
      if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return false;
      return d.getTime() <= Date.now() + 86_400_000 && d.getUTCFullYear() >= 2000;
    })();

    return {
      date: valid ? date : null,
      source: valid && typeof parsed.source === 'string' ? parsed.source.slice(0, 80) : null,
      fileCount: files.length,
    };
  }

  /**
   * Reads the draw date from the order's results (extractLabCollectionDate) and
   * saves it as the order's scheduledDate. With onlyIfEmpty, an order that
   * already has a date is left alone (used right after a result upload, so a
   * second file or a date typed by hand isn't overwritten).
   */
  async applyLabCollectionDate(
    labOrderId: string,
    authorization?: string,
    { onlyIfEmpty = false }: { onlyIfEmpty?: boolean } = {},
  ): Promise<{ found: boolean; skipped?: boolean; scheduledDate: Date | null; source: string | null }> {
    const order = await this.prisma.labOrder.findUnique({
      where: { id: labOrderId },
      select: { scheduledDate: true },
    });
    if (!order) throw new BadRequestException('Lab order not found');
    if (onlyIfEmpty && order.scheduledDate) {
      return { found: true, skipped: true, scheduledDate: order.scheduledDate, source: null };
    }

    const { date, source } = await this.extractLabCollectionDate(labOrderId, authorization);
    if (!date) {
      return { found: false, scheduledDate: order.scheduledDate, source: null };
    }
    // Noon UTC, so the calendar day is the same in every US time zone.
    const scheduledDate = new Date(`${date}T12:00:00Z`);
    await this.prisma.labOrder.update({ where: { id: labOrderId }, data: { scheduledDate } });
    return { found: true, scheduledDate, source };
  }

  private getLocation(): string {
    return (
      this.configService.get<string>('GOOGLE_CLOUD_LOCATION') ||
      this.defaultLocation
    );
  }

  private getModel(): string {
    return this.configService.get<string>('GEMINI_MODEL') || this.defaultModel;
  }

  private ensureVertexCredentials() {
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      return;
    }

    const credentialsPath = this.configService.get<string>('GOOGLE_APPLICATION_CREDENTIALS');
    if (credentialsPath) {
      process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
      return;
    }

    const credentialsJson = this.configService.get<string>('GOOGLE_APPLICATION_CREDENTIALS_JSON');
    const credentialsBase64 = this.configService.get<string>('GOOGLE_APPLICATION_CREDENTIALS_BASE64');

    if (!credentialsJson && !credentialsBase64) {
      return;
    }

    const rawCredentials = credentialsJson ||
      Buffer.from(credentialsBase64 as string, 'base64').toString('utf8');

    try {
      JSON.parse(rawCredentials);
    } catch {
      throw new BadRequestException(
        'Google service account credentials are not valid JSON. Check GOOGLE_APPLICATION_CREDENTIALS_JSON or GOOGLE_APPLICATION_CREDENTIALS_BASE64.',
      );
    }

    const tempCredentialsPath = path.join(
      os.tmpdir(),
      'optimalemd-vertex-service-account.json',
    );

    fs.writeFileSync(tempCredentialsPath, rawCredentials, { mode: 0o600 });
    process.env.GOOGLE_APPLICATION_CREDENTIALS = tempCredentialsPath;
  }

  private async runGeminiLabTrendAnalysis({
    patient,
    labOrders,
    files,
    authorization,
  }: {
    patient: {
      firstName: string | null;
      lastName: string | null;
      dateOfBirth: Date | null;
      gender: string | null;
    };
    labOrders: Array<any>;
    files: LabTrendSourceFile[];
    authorization?: string;
  }): Promise<LabTrendAnalysisResult> {
    const project = this.configService.get<string>('GOOGLE_CLOUD_PROJECT');
    if (!project) {
      throw new BadRequestException(
        'GOOGLE_CLOUD_PROJECT is not configured in the backend environment.',
      );
    }

    this.ensureVertexCredentials();

    const client = new GoogleGenAI({
      vertexai: true,
      project,
      location: this.getLocation(),
    });

    const labTimeline = labOrders.map((order) => ({
      labOrderId: order.id,
      scheduledDate: order.scheduledDate,
      status: order.status,
      orderedTests: order.items.map((item) => item.labTestType.name),
      resultFiles: files
        .filter((file) => file.labOrderId === order.id)
        .map((file) => file.fileName),
    }));

    const prompt = `
You are extracting structured lab trends from uploaded lab result files for a clinician-facing UI.

Patient:
- Name: ${patient.firstName || ''} ${patient.lastName || ''}
- DOB: ${patient.dateOfBirth ? patient.dateOfBirth.toISOString().split('T')[0] : 'unknown'}
- Gender: ${patient.gender || 'unknown'}

Historical lab order timeline:
${JSON.stringify(labTimeline, null, 2)}

Task:
1. Read all attached lab result files, including scanned/visual PDF pages and table images.
2. Extract EVERY lab result visible in the files. Nothing is skipped. Group the
   results as follows — each group's members are listed explicitly, so assign every
   matching result to the group named here and do not move a test between groups or
   drop it because it is not literally the group's namesake.
   - Testosterone: Testosterone Total / Free / Bioavailable (any assay suffix),
     Sex Hormone Binding Globulin (SHBG), LH, FSH
   - Estradiol: Estradiol, Estrone
   - Lipids: total cholesterol, HDL, LDL, triglycerides, non-HDL, and the
     cholesterol ratios
   - A1c: Hemoglobin A1c, estimated average glucose
   - Thyroid labs: TSH, Free/Total T4, Free/Total T3, thyroid antibodies
   - CBC: hemoglobin, hematocrit, RBC, WBC, platelets, and the differential
   - CMP: glucose, BUN, creatinine, eGFR, electrolytes, calcium, total protein,
     albumin, globulin, A/G ratio, bilirubin, alkaline phosphatase, AST, ALT
   - PSA: total PSA, free PSA, % free PSA, PSA free:total ratio
   These member lists name the common tests, they are not limits. Any other result
   that belongs to one of these panels belongs in that group too — e.g. reverse T3
   and thyroglobulin are thyroid, RDW and MPV are CBC, anion gap is CMP.
   Any result that fits none of the groups above still has to be reported: put it in
   an additional group of your own naming (for example vitamin D, iron studies,
   insulin, IGF-1, cortisol, inflammatory markers), with a short lowercase key and a
   readable title. Never discard a result because no listed group fits it.
   Report each result once. If the same test, same date and same value is printed on
   more than one page or panel, report it a single time in the most appropriate group.
3. Display trends chronologically.
4. Include exact values and units when visible.
5. If a value is not present, omit that item.
6. Do not invent values.
7. Important: Quest PDFs often show result tables across multiple pages. Inspect every page. If one page is a requisition/order page, continue to later pages for actual result tables.
8. Treat rows like "CHOLESTEROL, TOTAL 215 H <200 mg/dL", "GLUCOSE 90 65-99 mg/dL", and "TESTOSTERONE, TOTAL 716 250-827 ng/dL" as readable lab result data.
9. Return ONLY valid JSON. No markdown, no code fences, no comments.
10. Use these stable keys for the listed groups:
    testosterone, estradiol, lipids, a1c, thyroid, cbc, cmp, psa
    For a group of your own naming, use a short lowercase key (letters, digits and
    hyphens only), e.g. "vitamin-d", "iron", "cortisol".
11. For flags use only: normal, high, low, critical, unknown.
12. If there are no visible values for a category, omit that category entirely.
13. Extract every visible matching result, not just one representative value.
14. For repeated tests across multiple files or dates, include one point per test/date/source file. For example, Total Testosterone and Free Testosterone are separate tests and both must be included for every date where visible.
15. PSA is reported under several names. Treat all of these as the "psa" category and
    extract every one that is visible: "PSA", "PSA, Total", "Prostate Specific Antigen",
    "PSA, Free", "Free PSA", "% Free PSA", "PSA, Free:Total Ratio". PSA is frequently
    printed on its own page or in a separate panel from the CMP/CBC tables — check every
    page before concluding it is absent.
16. testName must be the test's name only. Strip any order or LOINC code the lab
    prints alongside it, so "PSA, Total (2857-1)" is reported as "PSA, Total".
    The same test must carry the same testName across every file and date.
17. Use the lab result collection/specimen/result date shown in the file when visible. If only the lab order scheduled date is known, use that scheduled date.

Required JSON shape:
{
  "title": "Lab Analysis",
  "generatedAt": "ISO-8601 timestamp",
  "overallImpression": "brief clinician-facing trend impression",
  "categories": [
    {
      "key": "lipids",
      "title": "Lipids",
      "summary": "brief category summary",
      "points": [
        {
          "date": "2026-02-12",
          "testName": "Total cholesterol",
          "value": "215",
          "unit": "mg/dL",
          "flag": "high",
          "referenceRange": "<200 mg/dL",
          "sourceFile": "Lab Results 5.5:26.pdf"
        }
      ]
    }
  ],
  "limitations": []
}
`.trim();

    const fileParts = await Promise.all(
      files.map(async (file) => {
        const data = await this.readLabFileAsBase64(file, authorization);

        return {
          inlineData: {
            mimeType: file.mimeType,
            data,
          },
        };
      }),
    );

    try {
      const response = await client.models.generateContent({
        model: this.getModel(),
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }, ...fileParts],
          },
        ] as any,
        config: {
          responseMimeType: 'application/json',
          temperature: 0,
          topP: 0.1,
        },
      });

      const rawText = (response.text || '').trim();
      if (!rawText) {
        throw new Error('Gemini returned an empty lab trend analysis.');
      }

      return this.parseLabTrendAnalysis(rawText);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown Gemini error';
      throw new InternalServerErrorException(
        `Lab trend analysis failed. ${message}`,
      );
    }
  }

  /**
   * Labs print the same test under slightly different labels from one report to
   * the next — most often by appending an order/LOINC code, e.g. "PSA, Total"
   * on one panel and "PSA, Total (2857-1)" on another. Grouping is by test name
   * everywhere downstream, so an unstripped code splits one test into two rows
   * that can never show a trend. Only a purely numeric parenthetical is removed,
   * so meaningful ones like "(BUN)", "(calc)" or "(Adult)" survive.
   */
  private canonicalizeTestName(testName: string) {
    return testName
      .replace(/\s*\(\s*\d{2,6}(?:-\d)?\s*\)\s*$/, '')
      .replace(/\s+/g, ' ')
      .replace(/[\s,]+$/, '')
      .trim();
  }

  private isCurrentAnalysisVersion(trendData: LabTrendAnalysisResult | null) {
    return trendData?.analysisVersion === this.labTrendAnalysisVersion;
  }

  private createLabSourceHash(files: LabTrendSourceFile[]) {
    const fileSignatures = files.map((file) => {
      const stat = fs.existsSync(file.filePath) ? fs.statSync(file.filePath) : null;
      return {
        labOrderId: file.labOrderId,
        resultFileId: file.resultFileId,
        scheduledDate: file.scheduledDate ? file.scheduledDate.toISOString() : null,
        fileName: file.fileName,
        mimeType: file.mimeType,
        size: stat?.size ?? file.fileSize,
        createdAt: file.createdAt.toISOString(),
      };
    }).sort((a, b) =>
      [
        a.labOrderId,
        a.resultFileId || '',
        a.fileName,
        a.createdAt,
      ].join('|').localeCompare([
        b.labOrderId,
        b.resultFileId || '',
        b.fileName,
        b.createdAt,
      ].join('|')),
    );

    return createHash('sha256')
      .update(JSON.stringify({
        analysisVersion: this.labTrendAnalysisVersion,
        fileSignatures,
      }))
      .digest('hex');
  }

  /**
   * Read-only: return the AI lab-trend analyses already stored for a patient (the
   * notes doctors have generated). Never calls Gemini. De-duplicated by content —
   * because the writer replicates the latest note across the patient's appointments,
   * this typically yields the single current trend. Empty array => no trends.
   */
  async getStoredLabTrendsForPatient(patientId: string) {
    const appointments = await this.prisma.appointment.findMany({
      where: { patientId, labTrendAnalysisNote: { not: null } },
      select: {
        id: true,
        appointmentDate: true,
        labTrendAnalysisNote: true,
        labTrendAnalysisAt: true,
      },
      orderBy: { labTrendAnalysisAt: 'desc' },
    });

    const seen = new Set<string>();
    const trends: Array<{
      appointmentId: string;
      appointmentDate: Date;
      analyzedAt: Date | null;
      trendData: LabTrendAnalysisResult;
    }> = [];

    for (const appt of appointments) {
      if (this.isUnreadableLabTrendNote(appt.labTrendAnalysisNote)) continue;
      const trendData = appt.labTrendAnalysisNote
        ? this.tryParseLabTrendAnalysis(appt.labTrendAnalysisNote)
        : null;
      if (!trendData) continue;

      // De-dupe replicated notes (same content across appointments).
      const dedupeKey = JSON.stringify({
        overallImpression: trendData.overallImpression,
        categories: trendData.categories,
      });
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      trends.push({
        appointmentId: appt.id,
        appointmentDate: appt.appointmentDate,
        analyzedAt: appt.labTrendAnalysisAt,
        trendData,
      });
    }

    return trends;
  }

  /**
   * Analysis is otherwise clinician-triggered only (analyzeLabTrendsForAppointment
   * is gated to non-patient users at the controller). A patient whose results are
   * uploaded but whose doctor hasn't run the analysis yet would otherwise see an
   * indefinite "preparing" state with nothing actually running to finish it. This
   * runs the same pipeline on the patient's own behalf, once, best-effort — still
   * Gemini-backed, still cached by content hash so repeat loads don't re-analyze.
   * Never throws: a failure here should never break the patient's dashboard load.
   */
  async ensureLabTrendsAnalyzedForPatient(patientId: string, authorization?: string, force = false) {
    try {
      const hasUploadedResults = await this.prisma.labOrder.findFirst({
        where: {
          patientId,
          OR: [{ resultsPath: { not: null } }, { resultFiles: { some: {} } }],
        },
        select: { id: true },
      });
      if (!hasUploadedResults) return null;

      // Any appointment belonging to this patient works as the anchor — the
      // analysis result is written across all of the patient's appointments.
      const anchorAppointment = await this.prisma.appointment.findFirst({
        where: { patientId },
        orderBy: { appointmentDate: 'desc' },
        select: { id: true },
      });
      if (!anchorAppointment) return null;

      return await this.analyzeLabTrendsForAppointment(patientId, anchorAppointment.id, authorization, force);
    } catch (err) {
      console.error('[AI lab trends] Patient auto-trigger failed:', err);
      return null;
    }
  }

  private tryParseLabTrendAnalysis(rawText: string): LabTrendAnalysisResult | null {
    try {
      return this.parseLabTrendAnalysis(rawText);
    } catch {
      return null;
    }
  }

  private parseLabTrendAnalysis(rawText: string): LabTrendAnalysisResult {
    const cleaned = this.extractJsonObject(rawText
      .trim()
      .replace(/^```(?:json)?/i, '')
      .replace(/```$/i, '')
      .trim());

    let parsed: LabTrendAnalysisResult;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      console.error('[AI lab trends] Gemini returned invalid JSON preview:', {
        preview: rawText.slice(0, 1200),
      });
      throw new Error('Gemini returned invalid JSON for lab trend analysis.');
    }

    return this.normalizeLabTrendAnalysis(parsed);
  }

  private isUnreadableLabTrendNote(note?: string | null) {
    return Boolean(
      note?.toLowerCase().includes('do not contain readable lab result data') ||
        note?.toLowerCase().includes('unable to generate lab trend summary'),
    );
  }

  private extractJsonObject(value: string) {
    const firstBrace = value.indexOf('{');
    const lastBrace = value.lastIndexOf('}');

    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
      return value;
    }

    return value.slice(firstBrace, lastBrace + 1);
  }

  private canonicalizeLabTrendDates(
    trendData: LabTrendAnalysisResult | null,
    files: LabTrendSourceFile[],
  ): LabTrendAnalysisResult | null {
    if (!trendData) return null;

    // Files whose order has no lab date yet are left out, so the model's own
    // reading of the date is used for them.
    const fileDates = files
      .filter((file) => file.scheduledDate)
      .map((file) => ({
        fileName: file.fileName.trim().toLowerCase(),
        date: (file.scheduledDate as Date).toISOString().split('T')[0],
      }));

    // The lab order's scheduledDate is the authoritative ordering for a
    // patient's labs, so it's preferred over whatever date the model read out
    // of the file. When the model's sourceFile can't be matched back to a
    // known file, fall back in this order:
    //   1. the model's own date, if it's a usable ISO date
    //   2. the only source file's date, when there IS just one file — then
    //      every point provably came from it, so it can't be ambiguous
    // Only when neither applies does a point stay undated.
    const soleFileDate = files.length === 1 && fileDates.length === 1 ? fileDates[0].date : null;
    const isIsoDate = (value: unknown) => /^\d{4}-\d{2}-\d{2}/.test(String(value ?? '').trim());

    return this.normalizeLabTrendAnalysis({
      ...trendData,
      categories: trendData.categories.map((category) => ({
        ...category,
        points: category.points.map((point) => ({
          ...point,
          date:
            this.getCanonicalLabDate(point.sourceFile, fileDates) ||
            (isIsoDate(point.date) ? point.date : null) ||
            soleFileDate ||
            point.date,
        })),
      })),
    });
  }

  private getCanonicalLabDate(
    sourceFile: string | null,
    fileDates: Array<{ fileName: string; date: string }>,
  ) {
    if (!sourceFile) return null;

    const normalizedSource = sourceFile.trim().toLowerCase();
    const match = fileDates.find(({ fileName }) =>
      normalizedSource === fileName ||
        normalizedSource.includes(fileName) ||
        fileName.includes(normalizedSource),
    );

    return match?.date || null;
  }

  private cachedTrendCoversFiles(
    trendData: LabTrendAnalysisResult,
    files: LabTrendSourceFile[],
  ) {
    const sourceFiles = new Set(
      trendData.categories
        .flatMap((category) => category.points)
        .map((point) => point.sourceFile)
        .filter(Boolean)
        .map((sourceFile) => String(sourceFile).trim().toLowerCase()),
    );

    if (sourceFiles.size === 0) {
      return false;
    }

    return files.every((file) => {
      const fileName = file.fileName.trim().toLowerCase();
      return Array.from(sourceFiles).some(
        (sourceFile) => sourceFile === fileName ||
          sourceFile.includes(fileName) ||
          fileName.includes(sourceFile),
      );
    });
  }

  private mergeLabTrendAnalysis(
    cached: LabTrendAnalysisResult,
    fresh: LabTrendAnalysisResult,
  ): LabTrendAnalysisResult {
    const categoriesByKey = new Map<string, LabTrendAnalysisResult['categories'][number]>();

    [...cached.categories, ...fresh.categories].forEach((category) => {
      const existing = categoriesByKey.get(category.key);
      if (!existing) {
        categoriesByKey.set(category.key, {
          ...category,
          points: [...category.points],
        });
        return;
      }

      existing.summary = category.summary || existing.summary;
      existing.points.push(...category.points);
    });

    return this.normalizeLabTrendAnalysis({
      title: fresh.title || cached.title,
      generatedAt: fresh.generatedAt || cached.generatedAt,
      overallImpression: fresh.overallImpression || cached.overallImpression,
      categories: Array.from(categoriesByKey.values()),
      limitations: Array.from(new Set([
        ...cached.limitations,
        ...fresh.limitations,
      ])),
    });
  }

  private normalizeLabTrendAnalysis(
    input: Partial<LabTrendAnalysisResult>,
  ): LabTrendAnalysisResult {
    // The eight groups the prompt defines explicitly. These are NOT an allowlist —
    // a lab result that fits none of them still has to reach the patient, so any
    // other key the model returns is kept (sanitised) rather than discarded. They
    // only fix the display order, so the familiar panels lead.
    const knownKeys = [
      'testosterone',
      'estradiol',
      'lipids',
      'a1c',
      'thyroid',
      'cbc',
      'cmp',
      'psa',
    ];
    const allowedFlags = new Set(['normal', 'high', 'low', 'critical', 'unknown']);
    // A test printed on two panels of the same report (albumin appears in both the
    // CMP and the endocrinology panel, for instance) is one result, not two.
    const seenAcrossCategories = new Set<string>();

    return {
      title: input.title || 'Lab Analysis',
      generatedAt: new Date().toISOString(),
      overallImpression: input.overallImpression || 'No trend impression provided.',
      categories: Array.isArray(input.categories)
        ? input.categories
            .filter((category) => Boolean(this.sanitizeCategoryKey(category?.key)))
            .map((category) => ({
              key: this.sanitizeCategoryKey(category.key),
              title: category.title || this.toTitleCase(category.key),
              summary: category.summary || '',
              points: Array.isArray(category.points)
                ? Array.from(
                    new Map(category.points.map((point) => {
                      const normalizedPoint = {
                        date: point.date || 'Unknown date',
                        testName:
                          this.canonicalizeTestName(point.testName || '') ||
                          'Unknown test',
                        value: String(point.value ?? ''),
                        unit: point.unit ?? null,
                        flag: allowedFlags.has(point.flag) ? point.flag : 'unknown',
                        referenceRange: point.referenceRange ?? null,
                        sourceFile: point.sourceFile ?? null,
                      };
                      const pointKey = [
                        normalizedPoint.date,
                        normalizedPoint.testName.toLowerCase(),
                        normalizedPoint.sourceFile || '',
                      ].join('|');

                      return [pointKey, normalizedPoint];
                    })).values(),
                  )
                    .filter((point) => {
                      const globalKey = [
                        point.date,
                        point.testName.toLowerCase(),
                        String(point.value).trim().toLowerCase(),
                      ].join('|');
                      if (seenAcrossCategories.has(globalKey)) return false;
                      seenAcrossCategories.add(globalKey);
                      return true;
                    })
                    .sort((a, b) =>
                      `${a.date}|${a.testName}`.localeCompare(`${b.date}|${b.testName}`),
                    )
                : [],
            }))
            .filter((category) => category.points.length > 0)
            .sort((a, b) => {
              const ra = knownKeys.indexOf(a.key);
              const rb = knownKeys.indexOf(b.key);
              return (ra === -1 ? knownKeys.length : ra) - (rb === -1 ? knownKeys.length : rb);
            })
        : [],
      limitations: Array.isArray(input.limitations) ? input.limitations : [],
      analysisVersion: input.analysisVersion,
    };
  }

  /**
   * Keep whatever grouping the model returned, but make the key safe to use as a
   * lookup key in the UIs. Returns '' for anything unusable, which drops only the
   * malformed category — never a well-formed one we simply didn't anticipate.
   */
  private sanitizeCategoryKey(key: unknown) {
    return String(key ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
  }

  private toTitleCase(value: string) {
    return value
      .split(/[-_\s]+/)
      .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
      .join(' ');
  }

  private getMimeType(filePath: string) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.pdf')) return 'application/pdf';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    return 'application/octet-stream';
  }

  private async readLabFileAsBase64(
    file: LabTrendSourceFile,
    authorization?: string,
  ) {
    if (fs.existsSync(file.filePath)) {
      const buffer = fs.readFileSync(file.filePath);
      console.log('[AI lab trends] Reading local lab file:', {
        fileName: file.fileName,
        localPath: file.filePath,
        mimeType: file.mimeType,
        bytes: buffer.length,
      });
      return buffer.toString('base64');
    }

    if (!file.remotePath) {
      throw new Error(`Lab result file is missing locally: ${file.fileName}`);
    }

    // The file may live on either backend (new or old). Try each in order and
    // accept the first that returns a real file (a valid status AND not the SPA's
    // HTML page — formamd.com/api/* returns text/html which must be rejected).
    // Local dev's own backend is appended as a LAST-resort fallback only — a
    // record created against a locally-running backend can have a filePath that
    // only exists on this machine's disk under a different working directory
    // (or a DB shared with production, where the file simply isn't on either
    // configured production host at all). This never runs before the real
    // production URLs above it, and in production a request to localhost:3000
    // just fails fast and falls through to the same error as before.
    const baseUrlsToTry = [...this.remoteApiBaseUrls, 'http://localhost:3000/api'];
    const failures: string[] = [];
    for (const baseUrl of baseUrlsToTry) {
      const remoteUrl = `${baseUrl}${file.remotePath}`;
      try {
        console.log('[AI lab trends] Fetching remote lab file:', {
          fileName: file.fileName,
          remoteUrl,
          localPath: file.filePath,
          hasAuthorizationHeader: Boolean(authorization),
        });

        const response = await fetch(remoteUrl, {
          headers: authorization ? { Authorization: authorization } : undefined,
        });

        const contentType = response.headers.get('content-type');
        console.log('[AI lab trends] Remote lab file response:', {
          fileName: file.fileName,
          remoteUrl,
          status: response.status,
          contentType,
          contentLength: response.headers.get('content-length'),
        });

        if (!response.ok) {
          failures.push(`${remoteUrl} -> ${response.status}`);
          continue;
        }
        // Reject HTML (e.g. a frontend SPA responding 200 with its index page).
        if (contentType && contentType.includes('text/html')) {
          failures.push(`${remoteUrl} -> got HTML, not a file`);
          continue;
        }

        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length === 0) {
          failures.push(`${remoteUrl} -> empty`);
          continue;
        }
        if (contentType && contentType !== 'application/octet-stream') {
          file.mimeType = contentType.split(';')[0];
        }
        console.log('[AI lab trends] Remote lab file fetched:', {
          fileName: file.fileName,
          remoteUrl,
          mimeType: file.mimeType,
          bytes: buffer.length,
        });
        return buffer.toString('base64');
      } catch (e: any) {
        failures.push(`${remoteUrl} -> ${e?.message || e}`);
      }
    }

    throw new Error(
      `Unable to fetch lab result file "${file.fileName}" from any backend. Tried: ${failures.join('; ')}`,
    );
  }
}
