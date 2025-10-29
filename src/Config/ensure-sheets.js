// src/config/ensure-sheets.js
// Velocidade 8 — cria/verifica abas "Dados" e "Configuracao" na planilha Oportunidades_Whatspp.
// Requer credenciais de service account do Google (somente Sheets).
//
// VARIÁVEIS DE AMBIENTE OBRIGATÓRIAS:
// - GOOGLE_SHEETS_ID      -> ID da planilha Oportunidades_Whatspp (o ID do URL)
// - GOOGLE_SERVICE_EMAIL  -> email da service account (xxx@yyy.iam.gserviceaccount.com)
// - GOOGLE_SERVICE_KEY    -> chave privada da service account (pode conter \n ou ser base64)
// OPCIONAIS:
// - CONFIG_TAB_NAME       -> nome da aba de configuração (padrão: "Configuracao")
// - DATA_TAB_NAME         -> nome da aba de dados (padrão: "Dados")
//
// O que este módulo faz:
// 1) Garante a existência das abas "Dados" e "Configuracao".
// 2) Em "Configuracao", cria os cabeçalhos: ["keyword","alto","medio","acaoPadrao"] se vazia.
// 3) Se "Configuracao" ficou vazia (sem dados), preenche valores padrão na linha 2:
//      - alto = 0.85
//      - medio = 0.60
//      - acaoPadrao = "avaliar"
//      - keywords exemplo (linhas A2..A9)
//
// Observação: Próximo passo poderemos ajustar o dynamic-config para ler desta mesma aba.

const { google } = require('googleapis');

// ===== Helpers de credencial =====
function getPrivateKey() {
    const raw = process.env.GOOGLE_SERVICE_KEY || '';
    if (!raw) return '';
    // Suporta chave em base64 ou texto com \n escapado
    try {
        // tenta base64
        const decoded = Buffer.from(raw, 'base64').toString('utf8');
        if (decoded.includes('BEGIN PRIVATE KEY')) {
            return decoded;
        }
    } catch (_) { }
    // substitui \n literais por quebras reais
    return raw.replace(/\\n/g, '\n');
}

function getSheetsClient() {
    const email = process.env.GOOGLE_SERVICE_EMAIL;
    const key = getPrivateKey();
    if (!email || !key) {
        throw new Error('Credenciais ausentes: defina GOOGLE_SERVICE_EMAIL e GOOGLE_SERVICE_KEY.');
    }
    const auth = new google.auth.JWT(email, null, key, ['https://www.googleapis.com/auth/spreadsheets']);
    return google.sheets({ version: 'v4', auth });
}

// ===== Core =====
async function ensureSheetsStructure() {
    const spreadsheetId = process.env.GOOGLE_SHEETS_ID;
    if (!spreadsheetId) throw new Error('Defina GOOGLE_SHEETS_ID com o ID da planilha Oportunidades_Whatspp.');

    const sheets = getSheetsClient();
    const CONFIG_TAB_NAME = process.env.CONFIG_TAB_NAME || 'Configuracao';
    const DATA_TAB_NAME = process.env.DATA_TAB_NAME || 'Dados';

    // 1) Lê metadados
    const meta = await sheets.spreadsheets.get({ spreadsheetId });
    const sheetList = meta.data.sheets || [];

    const getByTitle = (title) => sheetList.find(s => s.properties && s.properties.title === title);

    let dataTab = getByTitle(DATA_TAB_NAME);
    let configTab = getByTitle(CONFIG_TAB_NAME);

    const requests = [];

    // 2) Cria "Dados" se não existir
    if (!dataTab) {
        requests.push({
            addSheet: {
                properties: {
                    title: DATA_TAB_NAME,
                    gridProperties: { rowCount: 1000, columnCount: 26 },
                },
            },
        });
    }

    // 3) Cria "Configuracao" se não existir
    if (!configTab) {
        requests.push({
            addSheet: {
                properties: {
                    title: CONFIG_TAB_NAME,
                    gridProperties: { rowCount: 1000, columnCount: 10 },
                },
            },
        });
    }

    if (requests.length > 0) {
        await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
        // Recarrega metadados para pegar os IDs atualizados
        const meta2 = await sheets.spreadsheets.get({ spreadsheetId });
        const sheetList2 = meta2.data.sheets || [];
        dataTab = getByTitle(DATA_TAB_NAME) || sheetList2.find(s => s.properties.title === DATA_TAB_NAME);
        configTab = getByTitle(CONFIG_TAB_NAME) || sheetList2.find(s => s.properties.title === CONFIG_TAB_NAME);
    }

    if (!configTab) throw new Error('Falha ao localizar/criar a aba "Configuracao".');
    const configTitle = configTab.properties.title;

    // 4) Verifica se já há cabeçalho em Configuracao (linha 1)
    const headerRange = `${configTitle}!A1:D1`;
    const readHeader = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: headerRange,
        valueRenderOption: 'UNFORMATTED_VALUE',
    });

    const expectedHeaders = ['keyword', 'alto', 'medio', 'acaoPadrao'];
    const hasHeader =
        readHeader.data.values &&
        readHeader.data.values.length > 0 &&
        Array.isArray(readHeader.data.values[0]) &&
        readHeader.data.values[0].slice(0, 4).map(String.toLowerCase).join('|') === expectedHeaders.join('|');

    if (!hasHeader) {
        // Escreve cabeçalho
        await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: headerRange,
            valueInputOption: 'RAW',
            requestBody: { values: [expectedHeaders] },
        });
    }

    // 5) Checa se há algum valor na linha 2..N; se não, preenche defaults
    const lookForData = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${configTitle}!A2:D50`,
        valueRenderOption: 'UNFORMATTED_VALUE',
    });

    const hasAnyData =
        lookForData.data.values &&
        lookForData.data.values.some(row => row && row.some(cell => cell !== null && cell !== ''));

    if (!hasAnyData) {
        // Defaults:
        // A2..A9 = keywords exemplo; B2=alto; C2=medio; D2=acaoPadrao
        const defaultKeywords = [
            'procurando',
            'alguém que',
            'conhece alguém',
            'preciso de',
            'quem faz',
            'recomendação',
            'serviço',
            'freelancer',
        ];
        const values = [];

        // Linha 2 com thresholds/acaoPadrao
        values.push([defaultKeywords[0], 0.85, 0.6, 'avaliar']);
        // Demais palavras (somente coluna A)
        for (let i = 1; i < defaultKeywords.length; i++) {
            values.push([defaultKeywords[i]]);
        }

        await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `${configTitle}!A2:D${1 + values.length}`,
            valueInputOption: 'RAW',
            requestBody: { values },
        });
    }

    return {
        ok: true,
        spreadsheetId,
        dataTab: DATA_TAB_NAME,
        configTab: CONFIG_TAB_NAME,
        message: 'Abas verificadas/criadas e cabeçalhos configurados.',
    };
}

// Executável direto via CLI: node src/config/ensure-sheets.js
if (require.main === module) {
    ensureSheetsStructure()
        .then(r => {
            console.log(JSON.stringify(r, null, 2));
            process.exit(0);
        })
        .catch(err => {
            console.error('[ensure-sheets] erro:', err?.message);
            process.exit(1);
        });
}

module.exports = { ensureSheetsStructure };
