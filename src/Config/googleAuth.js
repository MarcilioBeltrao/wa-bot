// src/config/googleAuth.js
/**
 * Adaptador de autenticação Google para o bot.
 * - Suporta GOOGLE_SERVICE_KEY (texto com \n) ou GOOGLE_SERVICE_KEY_BASE64 (base64).
 * - Define CONFIG_TAB_NAME com default "Configuracao".
 * - Exporta: { sheets, spreadsheetId, configTabName }
 *
 * ASSUNÇÕES:
 * 1) Pacote "googleapis" já instalado.
 * 2) Node >= 18.
 * 3) O projeto do bot já possui .env carregado (dotenv) em bot.js.
 */

const { google } = require('googleapis');

const spreadsheetId = process.env.GOOGLE_SHEETS_ID;
const serviceEmail = process.env.GOOGLE_SERVICE_EMAIL;
const configTabName = process.env.CONFIG_TAB_NAME || 'Configuracao';

// Prioridade: se vier em base64 usa, senão usa o texto com \n
function resolvePrivateKey() {
    const b64 = process.env.GOOGLE_SERVICE_KEY_BASE64;
    if (b64 && b64.trim() !== '') {
        const buf = Buffer.from(b64, 'base64');
        return buf.toString('utf-8');
    }
    const raw = process.env.GOOGLE_SERVICE_KEY || '';
    // Permite chave com "\n" literais no .env (Windows friendly)
    return raw.replace(/\\n/g, '\n');
}

function assertEnv() {
    const missing = [];
    if (!spreadsheetId) missing.push('GOOGLE_SHEETS_ID');
    if (!serviceEmail) missing.push('GOOGLE_SERVICE_EMAIL');
    const hasKey = (process.env.GOOGLE_SERVICE_KEY && process.env.GOOGLE_SERVICE_KEY.trim() !== '') ||
        (process.env.GOOGLE_SERVICE_KEY_BASE64 && process.env.GOOGLE_SERVICE_KEY_BASE64.trim() !== '');
    if (!hasKey) missing.push('GOOGLE_SERVICE_KEY ou GOOGLE_SERVICE_KEY_BASE64');

    if (missing.length) {
        const msg = `[googleAuth] Variáveis ausentes: ${missing.join(', ')}. Verifique o .env.`;
        throw new Error(msg);
    }
}

function buildSheets() {
    assertEnv();

    const privateKey = resolvePrivateKey();

    const jwt = new google.auth.JWT({
        email: serviceEmail,
        key: privateKey,
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    const sheets = google.sheets({ version: 'v4', auth: jwt });
    return sheets;
}

const sheets = buildSheets();

module.exports = {
    sheets,
    spreadsheetId,
    configTabName,
};
