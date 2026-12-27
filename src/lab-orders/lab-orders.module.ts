import { Module } from '@nestjs/common';
import { LabOrdersService } from './lab-orders.service';
import { LabOrdersController } from './lab-orders.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { UploadsModule } from '../uploads/uploads.module';
import { AiModule } from '../ai/ai.module';
import { LabDateFixController } from './lab-date-fix.controller';

@Module({
  imports: [PrismaModule, UploadsModule, AiModule],
  // LabDateFixController is TEMPORARY (one-off back-fill of lab dates); remove it when done.
  controllers: [LabOrdersController, LabDateFixController],
  providers: [LabOrdersService],
  exports: [LabOrdersService],
})
export class LabOrdersModule {}

