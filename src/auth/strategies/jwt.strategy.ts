import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { ACCESS_TOKEN_COOKIE, readCookie } from '../cookies';
import { UsersService } from '../../users/services/users.service';
import { UserSession } from '../../users/entities/user-session.entity';
import { UserStatus } from '@vtu/types';
import { rolesOf } from '../../users/user-roles';

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  /** Every role the user held when the token was signed. */
  roles?: string[];
  /** Role-change counter the token was signed with. */
  tv?: number;
  /** Session row the token belongs to. Missing on tokens issued before this field existed. */
  sid?: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly usersService: UsersService,
    @InjectRepository(UserSession)
    private readonly sessionRepo: Repository<UserSession>,
  ) {
    super({
      // Web sends the httpOnly cookie; the mobile app sends a Bearer token.
      jwtFromRequest: ExtractJwt.fromExtractors([
        (request: Request) => readCookie(request.headers?.cookie, ACCESS_TOKEN_COOKIE),
        ExtractJwt.fromAuthHeaderAsBearerToken(),
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
    });
  }

  async validate(payload: JwtPayload) {
    const user = await this.usersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    if (user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Account is not active');
    }
    // A role change bumps this counter and revokes the sessions, so an old
    // token can never keep the old permissions.
    if ((payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      throw new UnauthorizedException('Your permissions changed. Sign in again.');
    }
    // A logout or a revoked device marks the session row. Check it so the
    // access token stops working at once instead of waiting to expire.
    if (payload.sid) {
      const session = await this.sessionRepo.findOne({
        where: { id: payload.sid, userId: payload.sub },
        select: ['id', 'revokedAt', 'expiresAt'],
      });
      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        throw new UnauthorizedException('Your session ended. Sign in again.');
      }
    }
    // Read the roles from the database, not the token, so a removal applies
    // at once even if the token is still in date.
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      roles: rolesOf(user),
      sessionId: payload.sid,
    };
  }
}
