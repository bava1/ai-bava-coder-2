import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Compiled location: dist/backend/app/bootstrap → repository/app root is four levels up.
const rootDir = join(__dirname, '..', '..', '..', '..');
const distDir = join(rootDir, 'dist');

export const pageUrl = 'app://desktop/index.html';
export const appUserModelId = 'com.bavastudio.aibavacoder2';
export const appTitle = 'AI-Bava-Coder-2';

export const appPaths = {
  icon: join(rootDir, 'build', 'icon.ico'),
  preload: join(distDir, 'backend', 'app', 'preload', 'preload.cjs'),
  frontend: join(distDir, 'frontend'),
  shared: join(distDir, 'shared'),
} as const;

export const publicVersion = (JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { shortVersion: string }).shortVersion;
