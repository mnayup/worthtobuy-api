import { Module } from '@nestjs/common';
import { PrismaModule } from '../../config/prisma/prisma.module';
import { PublicController } from './public.controller';
import { PublicService } from './public.service';
import { InvoiceCalcService } from '../shared/invoice-calc.service';
import { RefundService } from '../shared/refund.service';

@Module({
  imports: [PrismaModule],
  controllers: [PublicController],
  providers: [PublicService, InvoiceCalcService, RefundService],
  exports: [PublicService],
})
export class PublicModule {}
