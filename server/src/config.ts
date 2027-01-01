export interface ServerConfig {
  port: number;
  host: string;
  databaseUrl: string;
  allowedOrigins: Set<string>;
  appOrigin: string;
  cookieSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpFrom: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }

  const smtpPort = Number(env.SMTP_PORT || 1025);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new Error('SMTP_PORT must be an integer between 1 and 65535');
  }

  const allowedList = (env.ALLOWED_ORIGINS || 'http://127.0.0.1:4173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  return {
    port,
    host: env.HOST?.trim() || '0.0.0.0',
    databaseUrl,
    allowedOrigins: new Set(allowedList),
    appOrigin: env.APP_ORIGIN?.trim() || allowedList[0] || 'http://127.0.0.1:4173',
    cookieSecure: env.COOKIE_SECURE !== 'false',
    smtpHost: env.SMTP_HOST?.trim() || 'mail',
    smtpPort,
    smtpFrom: env.SMTP_FROM?.trim() || 'Subio <no-reply@subio.local>',
  };
}
