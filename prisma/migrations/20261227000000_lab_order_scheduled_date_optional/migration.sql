-- Lab orders no longer get a scheduled date when they are ordered; it is set
-- from the lab results later (see LabOrder.scheduledDate in schema.prisma).

-- AlterTable
ALTER TABLE "public"."lab_orders" ALTER COLUMN "scheduledDate" DROP NOT NULL;
