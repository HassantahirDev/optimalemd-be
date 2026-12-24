-- Single-use promo codes (see the Promo codes section of schema.prisma).

-- CreateTable
CREATE TABLE "public"."promo_codes" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT,
    "batchId" TEXT,
    "createdById" TEXT,
    "redeemedAt" TIMESTAMP(3),
    "redeemedEmail" TEXT,
    "redeemedWelcomeOrderId" TEXT,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "promo_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_code_key" ON "public"."promo_codes"("code");

-- CreateIndex
CREATE INDEX "promo_codes_batchId_idx" ON "public"."promo_codes"("batchId");

-- CreateIndex
CREATE INDEX "promo_codes_createdAt_idx" ON "public"."promo_codes"("createdAt");

-- AlterTable
ALTER TABLE "public"."welcome_orders" ADD COLUMN "promoCodeId" TEXT;
