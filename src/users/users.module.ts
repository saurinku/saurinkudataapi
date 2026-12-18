import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from './entities/user.entity';
import { UserSession } from './entities/user-session.entity';
import { UsersService } from './services/users.service';
import { PinService } from './services/pin.service';
import { UsersController } from './controllers/users.controller';

@Module({
  imports: [TypeOrmModule.forFeature([User, UserSession])],
  providers: [UsersService, PinService],
  controllers: [UsersController],
  exports: [UsersService, PinService, TypeOrmModule],
})
export class UsersModule {}
