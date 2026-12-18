import { Injectable, Logger } from '@nestjs/common';

export interface WhatsAppSendResult {
  sent: boolean;
  error?: string;
}

/**
 * Delivers a message through the WhatsApp Cloud API (Meta).
 *
 * Credentials live in the API environment, never in the database:
 *   WHATSAPP_ACCESS_TOKEN       permanent/system-user token with whatsapp_business_messaging
 *   WHATSAPP_PHONE_NUMBER_ID    the business number that sends the message
 *   WHATSAPP_TEMPLATE_NAME      optional approved support template (required outside the 24h window)
 *   WHATSAPP_TEMPLATE_LANG      template language, defaults to en_US
 *
 * Without credentials `isConfigured()` is false and callers fall back to a
 * wa.me hand-off or to email, so a request is never dropped.
 */
@Injectable()
export class WhatsAppSenderService {
  private readonly logger = new Logger(WhatsAppSenderService.name);
  private readonly token =
    process.env.WHATSAPP_ACCESS_TOKEN ?? process.env.WHATSAPP_TOKEN ?? '';
  private readonly phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? '';
  private readonly apiVersion = process.env.WHATSAPP_API_VERSION ?? 'v21.0';
  private readonly templateName = process.env.WHATSAPP_TEMPLATE_NAME ?? '';
  private readonly templateLang = process.env.WHATSAPP_TEMPLATE_LANG ?? 'en_US';

  isConfigured(): boolean {
    return Boolean(this.token && this.phoneNumberId);
  }

  /**
   * Support message.
   * @param to     recipient digits with country code, e.g. 2348012345678
   * @param body   plain-text message used when no template is configured
   * @param params template body parameters, in order: category, customer, message
   */
  async send(to: string, body: string, params: string[] = []): Promise<WhatsAppSendResult> {
    if (this.templateName) {
      return this.post({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
          name: this.templateName,
          language: { code: this.templateLang },
          components: [
            {
              type: 'body',
              parameters: params.map((text) => ({ type: 'text', text: text.slice(0, 1000) })),
            },
          ],
        },
      });
    }

    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: body.slice(0, 4000) },
    });
  }

  private async post(payload: unknown): Promise<WhatsAppSendResult> {
    if (!this.isConfigured()) {
      return { sent: false, error: 'WhatsApp sending is not configured' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    try {
      const response = await fetch(
        `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        const error = `WhatsApp API ${response.status}: ${detail.slice(0, 300)}`;
        this.logger.warn(error);
        return { sent: false, error };
      }

      return { sent: true };
    } catch (error) {
      const message = (error as Error).message;
      this.logger.warn(`WhatsApp send failed: ${message}`);
      return { sent: false, error: message };
    } finally {
      clearTimeout(timer);
    }
  }
}
