import { defineConfig, loadEnv } from 'vite';
import { buildOfflineShell, checkData } from './scripts/offline-build.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const version = JSON.parse(readFileSync('package.json')).version;
function buildId(mode) {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const digest = createHash('sha256');
  digest.update(
    JSON.stringify([
      mode,
      env.VITE_ONESIGNAL_APP_ID,
      env.VITE_RATES_URL,
      env.VITE_API_ORIGIN,
      env.VITE_ACCOUNTS_ENABLED,
    ]),
  );
  for (const path of ['src', 'public', 'config']
    .flatMap((dir) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.parentPath + '/' + e.name),
    )
    .concat(
      'index.html',
      'scripts/offline-build.mjs',
      'package.json',
      'package-lock.json',
      'vite.config.mjs',
    )
    .sort()) {
    digest.update(path.replaceAll('\\', '/')).update('\0').update(readFileSync(path));
  }
  return digest.digest('hex').slice(0, 8);
}
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const outDir = mode === 'test' ? '.test-dist' : mode === 'staging' ? 'dist-staging' : 'dist';
  const proxy = env.VITE_API_PROXY_TARGET
    ? { '/api': { target: env.VITE_API_PROXY_TARGET, changeOrigin: false } }
    : undefined;
  return {
    define: { __VERSION__: JSON.stringify(version), __BUILD_ID__: JSON.stringify(buildId(mode)) },
    build: { outDir, target: 'es2022', modulePreload: false },
    server: {
      host: '127.0.0.1',
      fs: { deny: ['.env', '.env.*', '**/.local-history/**', '**/*.pem', '**/*.key'] },
      ...(proxy ? { proxy } : {}),
    },
    ...(proxy ? { preview: { proxy } } : {}),
    plugins: [
      {
        name: 'test-interface',
        transform(code, id) {
          if (mode === 'test' && id.endsWith('/src/main.js'))
            return code + "\nimport '../tests/browser-api.js'";
        },
      },
      {
        name: 'subio-offline',
        apply: 'build',
        buildStart: checkData,
        async writeBundle() {
          await buildOfflineShell(outDir);
        },
      },
    ],
  };
});
