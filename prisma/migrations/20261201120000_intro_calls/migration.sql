-- Paid 15-minute intro calls booked without an account (additive, safe on live data).

-- AlterTable
ALTER TABLE "public"."users" ADD COLUMN "isIntroGuest" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "public"."users" ADD COLUMN "introConvertedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "public"."appointments" ADD COLUMN "isIntroCall" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "appointments_isIntroCall_idx" ON "public"."appointments"("isIntroCall");
