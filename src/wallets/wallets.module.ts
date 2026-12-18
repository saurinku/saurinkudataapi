import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Wallet } from './entities/wallet.entity';
import { LedgerEntry } from '../ledger/entities/ledger-entry.entity';
import { WalletsService } from './services/wallets.service';
import { RefundsService } from './services/refunds.service';
import { WalletsController } from './controllers/wallets.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Wallet, LedgerEntry])],
  providers: [WalletsService, RefundsService],
  controllers: [WalletsController],
  exports: [WalletsService, RefundsService],
})
export class WalletsModule {}
