import { Module } from "@nestjs/common";
import { PurchasesService } from "./purchases.service";
import { PurchasesController } from "./purchases.controller";
import { RefundService } from '../shared/refund.service';
import { StockService } from '../shared/stock.service';
import { FeeService } from '../shared/fee.service';
import { InvoiceCalcService } from '../shared/invoice-calc.service';

@Module({
  providers: [PurchasesService, RefundService, StockService, FeeService, InvoiceCalcService],
  controllers: [PurchasesController],
  exports: [PurchasesService],
})
export class PurchasesModule {}
