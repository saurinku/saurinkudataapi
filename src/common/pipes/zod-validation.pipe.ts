import { PipeTransform, Injectable, BadRequestException } from '@nestjs/common';
import { ZodSchema, ZodIssue } from 'zod';

const FIELD_LABELS: Record<string, string> = {
  email: 'Email address',
  password: 'Password',
  currentPassword: 'Current password',
  newPassword: 'New password',
  pin: 'Transaction PIN',
  currentPin: 'Current PIN',
  newPin: 'New PIN',
  confirmPin: 'PIN confirmation',
  amount: 'Amount',
  phoneNumber: 'Phone number',
  meterNumber: 'Meter number',
  meterType: 'Meter type',
  smartcardNumber: 'Smartcard number',
  planId: 'Plan',
  networkCode: 'Network',
  providerCode: 'Provider',
  firstName: 'First name',
  lastName: 'Last name',
  phone: 'Phone number',
  name: 'Name',
  identifier: 'Value',
  type: 'Type',
  token: 'Reset token',
  code: 'Verification code',
};

function labelFor(issue: ZodIssue): string {
  const last = issue.path[issue.path.length - 1];
  const key = last === undefined ? '' : String(last);
  return FIELD_LABELS[key] ?? key;
}

function toFriendlyMessage(issue: ZodIssue): string {
  // Client sent data the server doesn't recognise (e.g. outdated app or
  // mismatched request shape) — never leak internal schema details.
  if (issue.code === 'unrecognized_keys') {
    return 'This request contains unexpected information. Please refresh the page and try again.';
  }

  const label = labelFor(issue);

  switch (issue.code) {
    case 'invalid_type':
      return issue.received === 'undefined'
        ? `${label} is required`
        : `${label} is invalid`;
    case 'invalid_enum_value':
      return `Please choose a valid ${label.toLowerCase() || 'option'}`;
    case 'too_small':
      return issue.type === 'string' && issue.minimum === 1
        ? `${label} is required`
        : `${label} is too short`;
    case 'too_big':
      return `${label} is too long`;
    case 'invalid_string':
      return `${label} is invalid`;
    case 'custom':
    default:
      // Schema-authored messages ("PINs do not match", etc.) are already friendly
      return issue.message || 'Please check your input and try again';
  }
}

@Injectable()
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodSchema) {}

  transform(value: unknown): unknown {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new BadRequestException(
        issue ? toFriendlyMessage(issue) : 'Please check your input and try again',
      );
    }
    return result.data;
  }
}
