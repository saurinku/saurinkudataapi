import { IsArray, IsIn, IsOptional } from 'class-validator';
import { UserRole } from '@vtu/types';

export class UpdateUserRoleDto {
  /** Older clients send a single role. */
  @IsOptional()
  @IsIn(Object.values(UserRole))
  role?: UserRole;

  /** New clients send every role the user should hold. */
  @IsOptional()
  @IsArray()
  @IsIn(Object.values(UserRole), { each: true })
  roles?: UserRole[];
}
