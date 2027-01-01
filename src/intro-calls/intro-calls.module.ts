import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { MailerModule } from '../mailer/mailer.module';
import { PaymentsModule } from '../payments/payments.module';
import { GoogleCalendarModule } from '../google-calendar/google-calendar.module';
import { IntroCallsController } from './intro-calls.controller';
import { INTRO_CALLS_SERVICE, IntroCallsService } from './intro-calls.service';

@Module({
  imports: [ConfigModule, PrismaModule, MailerModule, PaymentsModule, GoogleCalendarModule],
  controllers: [IntroCallsController],
  providers: [IntroCallsService, { provide: INTRO_CALLS_SERVICE, useExisting: IntroCallsService }],
  exports: [IntroCallsService],
})
export class IntroCallsModule {}
