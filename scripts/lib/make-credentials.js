#!/usr/bin/env node
'use strict';
/**
 * Builds the n8n credential import file from environment variables at deploy time.
 * Runs inside the n8n-bootstrap container. The output file lives in a private temp
 * directory and is deleted by n8n-bootstrap.sh right after import. Nothing is committed.
 *
 *   node make-credentials.js <outfile> <kinds...>
 *   kinds: postgres google openai telegram
 */
const fs = require('fs');

const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
].join(' ');

const env = process.env;
const [, , outFile, ...kinds] = process.argv;

const builders = {
  postgres: () => ({
    id: 'AswanCredPg00001',
    name: 'Aswan Postgres',
    type: 'postgres',
    data: {
      host: 'postgres', port: 5432, database: 'aswan', user: 'aswan_app',
      password: env.ASWAN_DB_PASSWORD, ssl: 'disable', allowUnauthorizedCerts: false, maxConnections: 10,
    },
  }),
  google: () => {
    const data = {
      clientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
      clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || '',
      scope: GOOGLE_SCOPES,
    };
    // Automated end-to-end tests only: a fake token accepted by the local mock API.
    if (env.ASWAN_E2E_GOOGLE_TOKEN) {
      data.oauthTokenData = { access_token: env.ASWAN_E2E_GOOGLE_TOKEN, token_type: 'Bearer', refresh_token: 'e2e-refresh', scope: GOOGLE_SCOPES };
    }
    return { id: 'AswanCredGoogle1', name: 'Aswan Google OAuth2', type: 'googleOAuth2Api', data };
  },
  openai: () => ({
    id: 'AswanCredOpenAI1',
    name: 'Aswan OpenAI API Key',
    type: 'httpHeaderAuth',
    data: { name: 'Authorization', value: `Bearer ${env.OPENAI_API_KEY || 'not-configured'}` },
  }),
  gemini: () => ({
    id: 'AswanCredGemini1',
    name: 'Aswan Gemini API Key',
    type: 'httpHeaderAuth',
    data: { name: 'x-goog-api-key', value: env.GEMINI_API_KEY || 'not-configured' },
  }),
  telegram: () => ({
    id: 'AswanCredTgram01',
    name: 'Aswan Telegram Bot',
    type: 'telegramApi',
    data: { accessToken: env.TELEGRAM_BOT_TOKEN || '', baseUrl: env.TELEGRAM_API_BASE || 'https://api.telegram.org' },
  }),
};

if (!outFile || !kinds.length) {
  console.error('usage: make-credentials.js <outfile> <postgres|google|openai|gemini|telegram>...');
  process.exit(2);
}
const creds = kinds.map((k) => {
  if (!builders[k]) throw new Error(`unknown credential kind ${k}`);
  return builders[k]();
});
const fd = fs.openSync(outFile, 'w', 0o600);
fs.writeSync(fd, JSON.stringify(creds));
fs.closeSync(fd);
