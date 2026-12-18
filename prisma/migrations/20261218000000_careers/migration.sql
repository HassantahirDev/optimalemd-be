-- Careers: job posts, applications and uploaded CV / work-sample files (see the Careers section of schema.prisma).

-- CreateEnum
CREATE TYPE "public"."CareerJobStatus" AS ENUM ('DRAFT', 'OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "public"."CareerEmploymentType" AS ENUM ('FULL_TIME', 'PART_TIME', 'CONTRACT', 'FREELANCE', 'INTERNSHIP');

-- CreateEnum
CREATE TYPE "public"."CareerApplicationStatus" AS ENUM ('NEW', 'REVIEWING', 'SHORTLISTED', 'INTERVIEWING', 'OFFERED', 'HIRED', 'REJECTED');

-- CreateEnum
CREATE TYPE "public"."CareerFileKind" AS ENUM ('RESUME', 'WORK_SAMPLE');

-- CreateTable
CREATE TABLE "public"."career_jobs" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "department" TEXT,
    "employmentType" "public"."CareerEmploymentType" NOT NULL DEFAULT 'CONTRACT',
    "engagementLabel" TEXT,
    "location" TEXT NOT NULL DEFAULT 'Remote',
    "isRemote" BOOLEAN NOT NULL DEFAULT true,
    "remoteCountries" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "compensation" TEXT,
    "summary" TEXT NOT NULL,
    "descriptionMarkdown" TEXT NOT NULL,
    "screeningQuestions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "workSamplesRequired" BOOLEAN NOT NULL DEFAULT true,
    "status" "public"."CareerJobStatus" NOT NULL DEFAULT 'DRAFT',
    "publishedAt" TIMESTAMP(3),
    "closesAt" TIMESTAMP(3),
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "career_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."career_applications" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "location" TEXT,
    "linkedinUrl" TEXT,
    "portfolioUrl" TEXT,
    "healthcareExperience" TEXT,
    "workSampleLinks" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "screeningAnswers" JSONB NOT NULL DEFAULT '[]',
    "expectedCompensation" TEXT,
    "availability" TEXT,
    "coverNote" TEXT,
    "source" TEXT,
    "consentAt" TIMESTAMP(3) NOT NULL,
    "status" "public"."CareerApplicationStatus" NOT NULL DEFAULT 'NEW',
    "statusUpdatedAt" TIMESTAMP(3),
    "rating" INTEGER,
    "adminNotes" TEXT,
    "viewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "career_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."career_application_files" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "kind" "public"."CareerFileKind" NOT NULL,
    "originalName" TEXT NOT NULL,
    "storedName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "career_application_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "career_jobs_slug_key" ON "public"."career_jobs"("slug");

-- CreateIndex
CREATE INDEX "career_jobs_status_sortOrder_idx" ON "public"."career_jobs"("status", "sortOrder");

-- CreateIndex
CREATE INDEX "career_applications_jobId_createdAt_idx" ON "public"."career_applications"("jobId", "createdAt");

-- CreateIndex
CREATE INDEX "career_applications_status_createdAt_idx" ON "public"."career_applications"("status", "createdAt");

-- CreateIndex
CREATE INDEX "career_applications_email_idx" ON "public"."career_applications"("email");

-- CreateIndex
CREATE INDEX "career_application_files_applicationId_idx" ON "public"."career_application_files"("applicationId");

-- AddForeignKey
ALTER TABLE "public"."career_applications" ADD CONSTRAINT "career_applications_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "public"."career_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."career_application_files" ADD CONSTRAINT "career_application_files_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "public"."career_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Starter job post: Google Ads Specialist (Healthcare & Telehealth), open for applications.
-- Skipped if a job with this slug already exists, so re-running is harmless.
INSERT INTO "public"."career_jobs" (
    "id", "slug", "title", "department", "employmentType", "engagementLabel",
    "location", "isRemote", "remoteCountries", "compensation", "summary",
    "descriptionMarkdown", "screeningQuestions", "workSamplesRequired",
    "status", "publishedAt", "sortOrder", "createdAt", "updatedAt"
) VALUES (
    '9825aca4-9831-44dc-b3f1-a41138b2fc92',
    'google-ads-specialist-healthcare',
    $t$Google Ads Specialist – Healthcare & Telehealth$t$,
    'Marketing',
    'CONTRACT',
    'One-time project (contract)',
    'Remote',
    true,
    ARRAY[]::TEXT[],
    'Project fee, quoted by applicant',
    $s$Audit, optimize and scale FormaMD's Google Ads for patient acquisition. A one-time, results-focused project for a specialist with proven healthcare and telehealth experience.$s$,
    $md$## About Us

FormaMD is a US telehealth clinic providing care for men and women, including TRT, menopause care and HRT, medical weight loss, sexual health, low libido, hair loss, thyroid, heart health and longevity. We reached our first growth milestone organically and are now scaling patient acquisition through Google Ads.

## The Project

A fixed-scope, one-time engagement to **audit, optimize and deliver measurable growth** in patient sign-ups from Google Ads.

## Scope of Work

**1. Audit**

- Campaign structure, keywords, match types, search terms, bids and Quality Score
- Landing page relevance and the sign-up flow
- Conversion tracking across GTM, GA4 and Google Ads
- Compliance with Google's healthcare ad policies

**2. Optimize**

- Restructure campaigns around high-intent patient searches
- Build negative keyword lists
- Write compliant, conversion-focused ad copy
- Set the bidding strategy and budget allocation
- Make sure conversion tracking is accurate and privacy-safe

**3. Deliver Results**

- Measurable improvement in cost per patient sign-up within an agreed period
- A written handover report with findings, changes and guidance for ongoing management

## Requirements

- **Proven Google Ads experience in healthcare** (mandatory); telehealth or hormone therapy preferred
- **Strong knowledge of Google's healthcare ad policies**, including prescription drugs, unapproved substances and LegitScript
- **Understanding of HIPAA** and how it applies to ad tracking, pixels, conversion data and patient information
- **Understanding of FDA approval status** (including compounded medications) and how it affects ad eligibility and permitted claims
- **Privacy-safe conversion tracking** experience (GTM, GA4, Enhanced Conversions)
- Experience with **US and state-level targeting**

## What to Include in Your Application

- **Your CV**
- **Examples of practical work in the healthcare field** with results (mandatory). Anonymized case studies are fine.
- **Your project fee and timeline**

**Applications without practical healthcare examples will not be considered.**$md$,
    ARRAY[]::TEXT[],
    true,
    'OPEN',
    CURRENT_TIMESTAMP,
    0,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
) ON CONFLICT ("slug") DO NOTHING;
