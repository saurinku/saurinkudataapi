import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@vtu/types';

export const ROLES_KEY = 'roles';

/**
 * Allowed roles for a controller, or for one route. A decorator on a route
 * wins over the controller, so a money read may be opened to finance while the
 * rest of the controller stays admin-only.
 */
export function Roles(...roles: UserRole[]) {
  return (target: object, _key?: string | symbol, descriptor?: PropertyDescriptor) => {
    if (descriptor?.value) {
      Reflect.defineMetadata(ROLES_KEY, roles, descriptor.value as object);
      return;
    }
    Reflect.defineMetadata(ROLES_KEY, roles, target);
  };
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredRoles) return true;
    const { user } = context.switchToHttp().getRequest();
    // A user may hold more than one role; any of them may open the route.
    const held: string[] = Array.isArray(user?.roles) && user.roles.length ? user.roles : [user?.role];
    return held.some((role) => requiredRoles.includes(role as UserRole));
  }
}
