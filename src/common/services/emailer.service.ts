import { Injectable, Logger } from '@nestjs/common';

export interface EmailPayload {
  to: string;
  subject: string;
  body: string;
}

/**
 * Sends transactional email through Resend's HTTP API when RESEND_API_KEY is
 * set. Without a key it writes the message to the server log, so development
 * never fails because email is missing.
 *
 * Env: RESEND_API_KEY, MAIL_FROM (e.g. "SaurinkuData <no-reply@saurinku.com>")
 */
@Injectable()
export class EmailerService {
  private readonly logger = new Logger(EmailerService.name);
  private readonly apiKey = process.env.RESEND_API_KEY ?? '';
  private readonly from = process.env.MAIL_FROM ?? 'SaurinkuData <no-reply@saurinku.com>';

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  /** Returns true only when the mail provider accepted the message. */
  async send(payload: EmailPayload): Promise<boolean> {
    if (!this.isConfigured()) {
      // The body contains verification and reset tokens. Never write it to
      // production logs.
      if (process.env['NODE_ENV'] === 'production') {
        this.logger.error(
          `Email is not configured (RESEND_API_KEY). Skipped "${payload.subject}" to ${payload.to}.`,
        );
        return false;
      }
      this.logger.log(
        `[EMAIL-DEV] to=${payload.to} subject="${payload.subject}"\n${payload.body}`,
      );
      return false;
    }

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: this.from,
          to: [payload.to],
          subject: payload.subject,
          text: payload.body,
        }),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        this.logger.warn(
          `Resend rejected mail to ${payload.to}: ${response.status} ${detail.slice(0, 300)}`,
        );
        return false;
      }

      return true;
    } catch (error) {
      this.logger.warn(`Mail to ${payload.to} failed: ${(error as Error).message}`);
      return false;
    }
  }
}
