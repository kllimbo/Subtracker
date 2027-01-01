import nodemailer from 'nodemailer';
import type { ServerConfig } from './config.js';

export interface Mailer {
  sendVerification(email: string, token: string): Promise<void>;
  sendPasswordReset(email: string, token: string): Promise<void>;
}

export function createMailer(config: ServerConfig): Mailer {
  const transport = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: false,
  });

  return {
    async sendVerification(email: string, token: string): Promise<void> {
      const link = `${config.appOrigin}/?verify=${encodeURIComponent(token)}`;
      await transport.sendMail({
        from: config.smtpFrom,
        to: email,
        subject: 'Subio — confirm your email',
        text: `Confirm your email address by opening:\n${link}\n\nVerification token: ${token}\nThis link expires in 24 hours.`,
      });
    },
    async sendPasswordReset(email: string, token: string): Promise<void> {
      const link = `${config.appOrigin}/?reset=${encodeURIComponent(token)}`;
      await transport.sendMail({
        from: config.smtpFrom,
        to: email,
        subject: 'Subio — reset your password',
        text: `Reset your password by opening:\n${link}\n\nReset token: ${token}\nThis link expires in 1 hour.`,
      });
    },
  };
}
