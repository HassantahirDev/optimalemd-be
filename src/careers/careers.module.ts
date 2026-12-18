import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { MailerModule } from '../mailer/mailer.module';
import { CareersController } from './careers.controller';
import { CareersService } from './careers.service';

@Module({
  imports: [PrismaModule, MailerModule, ConfigModule],
  controllers: [CareersController],
  providers: [CareersService],
})
export class CareersModule {}
