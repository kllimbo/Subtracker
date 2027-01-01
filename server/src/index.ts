import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { migrate } from './migrate.js';
import { createMailer } from './mail.js';
import { buildApp } from './app.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const applied = await migrate(pool);
  if (applied.length) {
    console.info('[subio-server] applied migrations:', applied.join(', '));
  }
  const mailer = createMailer(config);
  const app = await buildApp({ pool, config, mailer });

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ host: config.host, port: config.port });
}

main().catch((err) => {
  console.error('[subio-server] startup failed:', err?.message || err);
  process.exit(1);
});
