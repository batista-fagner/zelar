import { Inject, Injectable } from '@nestjs/common';
import type { IWhatsAppProvider } from './providers/whatsapp-provider.interface';

@Injectable()
export class EvolutionService {
  constructor(
    @Inject('WHATSAPP_PROVIDER') private readonly provider: IWhatsAppProvider,
  ) {}

  sendTextMessage(phone: string, text: string): Promise<void> {
    return this.provider.sendTextMessage(phone, text);
  }

  sendAudioMessage(phone: string, buffer: Buffer): Promise<void> {
    return this.provider.sendAudioMessage(phone, buffer);
  }

  sendTypingIndicator(phone: string, durationMs?: number): Promise<void> {
    return this.provider.sendTypingIndicator(phone, durationMs);
  }

  downloadAudio(mediaId: string): Promise<{ buffer: Buffer; mimeType: string }> {
    return this.provider.downloadAudio(mediaId);
  }

  sendButtonMessage(phone: string, text: string, choices: string[], footerText?: string): Promise<string | null> {
    if (!this.provider.sendButtonMessage) return Promise.resolve(null);
    return this.provider.sendButtonMessage(phone, text, choices, footerText);
  }

  checkMessageStatus(messageid: string): Promise<string | null> {
    if (!this.provider.checkMessageStatus) return Promise.resolve(null);
    return this.provider.checkMessageStatus(messageid);
  }
}
