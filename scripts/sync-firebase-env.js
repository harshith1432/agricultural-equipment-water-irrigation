/**
 * Syncs root .env Firebase settings (VITE_FIREBASE_*) into backend/.env,
 * functions/.env, firebase.json, and .firebaserc so changing the database
 * or Firebase project in root .env keeps every target aligned.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ROOT_DIR, parseEnvFile, resolveFirebaseEnv } from './env-loader.js';

function upsertEnvVars(filePath, pairs) {
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath, 'utf-8');
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let lines = content.split(/\r?\n/);

  for (const [key, value] of Object.entries(pairs)) {
    if (value === undefined) continue;
    let updated = false;
    lines = lines.map((line) => {
      const eq = line.indexOf('=');
      if (eq > 0 && !line.trim().startsWith('#') && line.slice(0, eq).trim() === key) {
        updated = true;
        return `${key}=${value}`;
      }
      return line;
    });
    if (!updated) {
      if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.splice(lines.length - 1, 0, `${key}=${value}`);
      } else {
        lines.push(`${key}=${value}`);
      }
    }
  }

  fs.writeFileSync(filePath, lines.join(eol), 'utf-8');
  return true;
}

function findServiceAccountForProject(projectId) {
  const candidates = [
    `backend/service-account-${projectId}.json`,
    `credentials/service-account-${projectId}.json`,
    `service-account-${projectId}.json`,
    'backend/service-account.json',
    'service-account.json'
  ];
  for (const rel of candidates) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, 'utf-8'));
      if (parsed.project_id === projectId) {
        return path.relative(path.join(ROOT_DIR, 'backend'), abs).replace(/\\/g, '/');
      }
    } catch {
      // Ignore malformed candidate
    }
  }
  return null;
}

function syncJsonDatabaseConfig(projectId, databaseId) {
  const firebaseJsonPath = path.join(ROOT_DIR, 'firebase.json');
  if (fs.existsSync(firebaseJsonPath)) {
    const cfg = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf-8'));
    if (Array.isArray(cfg.firestore) && cfg.firestore.length > 0) {
      cfg.firestore[0] = { database: databaseId, ...cfg.firestore[0], database: databaseId };
    } else if (cfg.firestore && typeof cfg.firestore === 'object') {
      const { rules = 'firestore.rules', indexes = 'firestore.indexes.json', ...rest } = cfg.firestore;
      cfg.firestore = { database: databaseId, rules, indexes, ...rest };
    }
    fs.writeFileSync(firebaseJsonPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');
  }

  const firebasercPath = path.join(ROOT_DIR, '.firebaserc');
  if (fs.existsSync(firebasercPath)) {
    const rc = JSON.parse(fs.readFileSync(firebasercPath, 'utf-8'));
    rc.projects = rc.projects || {};
    rc.projects.default = projectId;
    fs.writeFileSync(firebasercPath, `${JSON.stringify(rc, null, 2)}\n`, 'utf-8');
  }
}

function main() {
  const rootEnv = parseEnvFile(path.join(ROOT_DIR, '.env'));
  const resolved = resolveFirebaseEnv();
  const projectId = (rootEnv.VITE_FIREBASE_PROJECT_ID || resolved.projectId).trim();
  const databaseId = (rootEnv.VITE_FIREBASE_DATABASE_ID || resolved.databaseId).trim() || '(default)';

  const matchingSaPath = findServiceAccountForProject(projectId);
  const backendPairs = {
    FIREBASE_PROJECT_ID: projectId,
    FIREBASE_DATABASE_ID: databaseId,
    ...(rootEnv.VITE_FIREBASE_API_KEY !== undefined ? { FIREBASE_API_KEY: rootEnv.VITE_FIREBASE_API_KEY } : {}),
    ...(rootEnv.VITE_FIREBASE_AUTH_DOMAIN !== undefined ? { FIREBASE_AUTH_DOMAIN: rootEnv.VITE_FIREBASE_AUTH_DOMAIN } : {}),
    ...(rootEnv.VITE_FIREBASE_STORAGE_BUCKET !== undefined ? { FIREBASE_STORAGE_BUCKET: rootEnv.VITE_FIREBASE_STORAGE_BUCKET } : {}),
    ...(matchingSaPath ? { GOOGLE_APPLICATION_CREDENTIALS: matchingSaPath.startsWith('.') ? matchingSaPath : `./${matchingSaPath}` } : {})
  };

  const backendUpdated = upsertEnvVars(path.join(ROOT_DIR, 'backend', '.env'), backendPairs);
  const functionsUpdated = upsertEnvVars(path.join(ROOT_DIR, 'functions', '.env'), {
    FIRESTORE_DATABASE_ID: databaseId
  });
  syncJsonDatabaseConfig(projectId, databaseId);

  console.log(`[env-sync] Project:  ${projectId}`);
  console.log(`[env-sync] Database: ${databaseId}`);
  console.log(`[env-sync] Updated:  firebase.json, .firebaserc${backendUpdated ? ', backend/.env' : ''}${functionsUpdated ? ', functions/.env' : ''}`);
  if (!matchingSaPath) {
    console.log(`[env-sync] Note:     No service-account JSON matching "${projectId}" found yet (backend will use ADC or resilient fallback until added).`);
  }
}

main();
