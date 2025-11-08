// ===========================
// 1) IMPORTS
// ===========================
const { N8N_WEBHOOK_URL, GOOGLE_SHEETS_WEBHOOK, GROQ_API_KEY } = require('./config/envLoader');

require('dotenv').config();

const fs = require('fs');
const path = require('path')
const express = require('express');
const axios = require('axios');


// ===== IMPORTS DO BAILEYS =====
// akeCacheableSignalKeyStore: evita leituras concorrentes/perda de sessão.
// fetchLatestBaileysVersion: alinha protocolo ao WA Web atual.
// makeInMemoryStore: permite getMessage/retry.
// pino: logger estável (alguns paths do Baileys esperam um logger tipo pino).
const {
    default: makeWASocket,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion,
    // makeInMemoryStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');

// ===== CONTROLE DE FILA E RETRY (NOVO) =====
const { default: PQueue } = require('p-queue');
const queue = new PQueue({ concurrency: 1, interval: 1000, intervalCap: 1 });
const delay = (ms) => new Promise((res) => setTimeout(res, ms));

// ===== INTEGRAÇÃO COM IA (GROQ, OLLAMA, HUGGINGFACE, LM STUDIO) =====
// Importa o roteador de análise inteligente (arquivo: integracao_ia.original.js)
const { analisarMensagem } = require('./integracao_ia.original');

// ===========================
// 2) CONFIGURAÇÕES
// ===========================
const WEBHOOK_URL = process.env.WEBHOOK_URL || 'http://localhost:3001/webhook';
const GOOGLE_SHEETS_URL = process.env.GOOGLE_SHEETS_WEBHOOK;
if (!GOOGLE_SHEETS_URL) {
    console.error('❌ Faltando GOOGLE_SHEETS_WEBHOOK no .env (URL do Web App do GAS /exec)');
    process.exit(1);
}

// Validação simples para evitar 404 por placeholder
if (
    GOOGLE_SHEETS_URL.includes('SEU_DEPLOY_ID') ||
    !GOOGLE_SHEETS_URL.startsWith('https://script.google.com/macros/s/') ||
    !GOOGLE_SHEETS_URL.endsWith('/exec')
) {
    console.error('❌ GOOGLE_SHEETS_WEBHOOK inválida: verifique o Deployment URL do Web App (precisa terminar com /exec).');
    console.error('Valor atual:', GOOGLE_SHEETS_URL);
    process.exit(1);
}

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// ===== VALIDAÇÃO DE VARIÁVEIS .ENV =====
if (!OPENAI_API_KEY) {
    console.warn('⚠️ OPENAI_API_KEY não definido (análise GPT pode falhar).');
}
if (!WEBHOOK_URL) throw new Error('Falta a variável WEBHOOK_URL no arquivo .env');

// Palavras-chave para triagem (mantidas)
const palavrasChave = [
    'procurando', 'alguém que', 'conhece alguém', 'preciso de',
    'quem faz', 'recomendação', 'serviço', 'freelancer',
];

// ===== LOG DE CAPTURA (garantia de diretório/arquivo) =====
const LOG_DIR = path.join(__dirname, 'logs');
const CAPTURE_FILE = path.join(LOG_DIR, 'captures.log');
try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    if (!fs.existsSync(CAPTURE_FILE)) fs.writeFileSync(CAPTURE_FILE, '');
} catch (e) {
    console.warn('⚠️ Não foi possível preparar diretório/arquivo de log:', e.message);
}

// ===========================
// 3) LOGGER + STORE (NOVO)
// ===========================
// Cache mínimo em memória para dar suporte ao getMessage do Baileys (retry/quoted)
const messageCache = new Map(); // chave: `${remoteJid}|${id}` -> valor: message
const getMessage = async (key) => {
    const k = `${key.remoteJid}|${key.id}`;
    return messageCache.get(k);
};

// ===========================
// 3) LOGGER GLOBAL
// ===========================
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

// const logger = pino({ level: 'info' });
// const store = makeInMemoryStore({ logger });
// Persistência simples em arquivo local (opcional, mas ajuda no retry/getMessage)
// store.readFromFile('./baileys_store.json');
// setInterval(() => store.writeToFile('./baileys_store.json'), 10_000);
// Por que? (ganho)


// ===========================
// 3) EXPRESS APP
// ===========================
const app = express();
app.use(express.json());

// ==================================================
// 3.1) INTEGRAÇÃO COM N8N — ENDPOINTS /reply e /status
// ==================================================
let sockGlobal = null; // ponte global para envio via socket

// Endpoint usado pelo n8n para enviar respostas ao WhatsApp
app.post('/reply', async (req, res) => {
    const { to, text } = req.body;
    if (!to || !text) return res.status(400).json({ error: 'Campos obrigatórios ausentes (to, text)' });

    try {
        if (!sockGlobal) throw new Error('Socket WhatsApp não inicializado');
        await sockGlobal.sendMessage(to, { text });
        res.json({ ok: true });
    } catch (err) {
        console.error('❌ Falha ao enviar mensagem via /reply:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Endpoint usado pelo n8n para verificar o status da sessão
app.get('/status', (req, res) => {
    const conectado = !!(sockGlobal && sockGlobal.user);
    const user = sockGlobal?.user?.id || null;
    res.json({ conectado, user });
});

// ==================================================
// 3.2) CONFIG DE ANÁLISE (centralizado) [NOVO]
// ==================================================
// Ajuste aqui seus critérios: palavras-chave, thresholds e ação padrão.
const ANALISE_CONFIG = {
    palavrasChave: [
        'procurando', 'alguém que', 'conhece alguém', 'preciso de',
        'quem faz', 'recomendação', 'serviço', 'freelancer',
    ],
    thresholds: {
        alto: 0.85,   // >= 0.85 => "alto"
        medio: 0.60,  // >= 0.60 e < 0.85 => "médio"
    },
    // Presets: o que fazer por nível (padrões se a IA não sugerir)
    // Você pode usar isso depois para SLA/ativação no n8n
    actionPresets: {
        alto: { acao: 'contatar_em_10_min', sla_min: 10 },
        medio: { acao: 'responder_hoje', sla_min: 240 },
        baixo: { acao: 'revisar_semana', sla_min: 1440 },
    },
    // Conjunto de níveis aceitos (evita grafias livres)
    allowedLevels: new Set(['alto', 'medio', 'baixo']),
    acaoPadrao: 'avaliar',
};

// === RUNTIME DA ANÁLISE (por enquanto: só carregar e logar; sem alterar comportamento) ===
let ANALISE_RUNTIME = null;

async function carregarAnaliseConfigDoSheets(webAppUrl) {
    try {
        const { data } = await axios.post(webAppUrl, { action: 'getAnaliseConfig' }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 10000,
        });
        if (!data?.ok) throw new Error(data?.error || 'Resposta inválida do GAS');

        ANALISE_RUNTIME = {
            palavrasChave: Array.isArray(data.palavrasChave) ? data.palavrasChave : [],
            thresholds: data.thresholds || {},
            actionPresets: data.actionPresets || {},
            allowedLevels: new Set(data.allowedLevels || []),
            acaoPadrao: data.acaoPadrao || 'avaliar',
        };

        logger.info({
            origem: 'ConfigSheets',
            msg: 'Config de análise carregada do Sheets (somente log por enquanto)',
            palavrasChave: ANALISE_RUNTIME.palavrasChave,
            thresholds: ANALISE_RUNTIME.thresholds,
            actionPresets: ANALISE_RUNTIME.actionPresets,
            allowedLevels: Array.from(ANALISE_RUNTIME.allowedLevels || []),
            acaoPadrao: ANALISE_RUNTIME.acaoPadrao,
        });
    } catch (e) {
        logger.error({
            origem: 'ConfigSheets',
            msg: 'Falha ao carregar config de análise do Sheets (seguimos com defaults em memória, sem alterar comportamento)',
            erro: e.message,
        });
    }
}

// Retorna a config ativa (planilha se disponível; senão, defaults em memória)
function getAnaliseCfg() {
    return {
        palavrasChave: (ANALISE_RUNTIME && ANALISE_RUNTIME.palavrasChave && ANALISE_RUNTIME.palavrasChave.length)
            ? ANALISE_RUNTIME.palavrasChave
            : ANALISE_CONFIG.palavrasChave,
        thresholds: (ANALISE_RUNTIME && ANALISE_RUNTIME.thresholds) ? ANALISE_RUNTIME.thresholds : ANALISE_CONFIG.thresholds,
        actionPresets: (ANALISE_RUNTIME && ANALISE_RUNTIME.actionPresets) ? ANALISE_RUNTIME.actionPresets : ANALISE_CONFIG.actionPresets,
        allowedLevels: (ANALISE_RUNTIME && ANALISE_RUNTIME.allowedLevels) ? ANALISE_RUNTIME.allowedLevels : ANALISE_CONFIG.allowedLevels,
        acaoPadrao: (ANALISE_RUNTIME && ANALISE_RUNTIME.acaoPadrao) ? ANALISE_RUNTIME.acaoPadrao : ANALISE_CONFIG.acaoPadrao,
    };
}


// Converte score numérico (0..1) para nível qualitativo
function nivelPorScore(score, t = (getAnaliseCfg().thresholds)) {
    if (score >= t.alto) return 'alto';
    if (score >= t.medio) return 'medio';
    return 'baixo';
}

// Normaliza string de nível vinda da IA (tolerante a variações)
function coerceNivel(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim().toLowerCase();
    const allowed = getAnaliseCfg().allowedLevels; // pode ser Set ou Array
    const isAllowed = (x) => (allowed instanceof Set ? allowed.has(x) : Array.isArray(allowed) ? allowed.includes(x) : false);
    if (s.startsWith('alt')) return 'alto';
    if (s.startsWith('méd') || s.startsWith('med')) return 'medio';
    if (s.startsWith('bai')) return 'baixo';
    return isAllowed(s) ? s : null;
}

// Trunca texto grande para não estourar célula do Sheets (~50k chars)
function sanitizeForSheetsText(text, maxLen = 30000) {
    const s = String(text ?? '');
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

// Normaliza o resultado da IA para formato canônico
function normalizarResultadoIA(analise) {
    const cfg = getAnaliseCfg(); // runtime (planilha) com fallback nos defaults

    const obj = (analise && typeof analise === 'object') ? analise : { raw: analise ?? '' };

    const resultadoStr = sanitizeForSheetsText(
        typeof analise === 'string' ? analise : JSON.stringify(obj)
    );

    // Score (0..1) com clamp
    const brutoScore =
        (typeof obj?.score === 'number' && obj.score) ??
        (typeof obj?.confianca === 'number' && obj.confianca) ?? 0.5;
    const score = Math.max(0, Math.min(1, brutoScore));

    // Nível: preferência para o que veio da IA (coerção), senão thresholds da planilha
    const nivelIA = coerceNivel(obj?.nivel || obj?.nivel_alerta);
    const nivel = nivelIA || nivelPorScore(score, cfg.thresholds);

    // Ação: IA > preset por nível (planilha) > ação padrão (planilha)
    const acaoIA = obj?.acao || obj?.acao_recomendada;
    const preset = (cfg.actionPresets && cfg.actionPresets[nivel]) || {};
    const acao = sanitizeForSheetsText(acaoIA || preset.acao || cfg.acaoPadrao, 256);
    const sla_min = preset.sla_min ?? null;

    return { resultadoStr, nivel, acao, score, sla_min };
}



// ==================================================
// 4) HELPERS — Google Sheets (GAS Web App) [NOVO]
// ==================================================
// Converte timestamp (pt-BR, ISO, número epoch, Date) para ISO seguro
function toISOStringSafe(input) {
    try {
        if (input == null) return new Date().toISOString();
        if (typeof input === 'number') return new Date(input).toISOString();
        if (input instanceof Date) return input.toISOString();
        if (typeof input === 'string') {
            // tenta nativo
            const d1 = new Date(input);
            if (!Number.isNaN(d1.getTime())) return d1.toISOString();
            // dd/MM/yyyy, HH:mm[:ss] (pt-BR)
            const m = input.match(/^(\d{2})\/(\d{2})\/(\d{4}),?\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
            if (m) {
                const [, dd, mm, yyyy, HH, MM, SS = '00'] = m;
                const isoLocal = `${yyyy}-${mm}-${dd}T${HH}:${MM}:${SS}`;
                const d2 = new Date(isoLocal);
                if (!Number.isNaN(d2.getTime())) return d2.toISOString();
            }
            // epoch em string
            const n = Number(input);
            if (!Number.isNaN(n)) return new Date(n).toISOString();
        }
    } catch { }
    // fallback: agora
    return new Date().toISOString();
}


/**
 * Envia uma nova mensagem (APPEND) para a planilha no HEADER canônico.
 * [NOVO][WHY] Encapsula o payload 'append' do Code.gs (com uid, chat_id, msg_id, etc).
 * [GAIN] Reuso, menos erros de payload e preparação para updateAnalysis por uid.
 */
async function enviarMensagemParaSheets({
    webAppUrl,
    uid,
    chat_id,
    msg_id,
    timestamp_msg,
    remetente,
    mensagem,
    status = 'pendente',
}) {
    const payload = {
        action: 'append',
        uid,
        chat_id,
        msg_id,
        timestamp_msg,
        remetente,
        mensagem,
        status,
    };
    console.log('🧩 Enviando ao Sheets com URL:', webAppUrl),
        console.log('📦 Payload:', payload);
    try {
        const res = await axios.post(webAppUrl, payload, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 10000,
        });
        return res.data;
    } catch (e) {
        const status = e.response?.status;
        if (status === 404 || status === 403) {
            console.error('🔎 Dica: verifique se a URL do GAS está correta e se o deploy está publicado para Anyone with the link (termina com /exec).');
        }
        throw e;
    }

};


/**
 * Atualiza/insere análise (UPSERT) na MESMA linha via uid.
 * [NOVO][WHY] Atualiza apenas colunas enviadas; se uid não existir, insere (UPSERT).
 * [GAIN] Linha única por mensagem (idempotência + rastreabilidade).
 */
async function atualizarAnaliseNaSheets({
    webAppUrl,
    uid,
    origem_ia,
    modelo_ia,
    versao_prompt,
    resultado_ia,
    nivel_alerta,
    acao_recomendada,
    confianca,
    status = 'analisado',
    timestamp_analise = new Date().toISOString(),
    colunasExtras = {},
}) {
    const payload = {
        action: 'updateAnalysis',
        uid,
        origem_ia,
        modelo_ia,
        versao_prompt,
        resultado_ia,
        nivel_alerta,
        acao_recomendada,
        confianca,
        status,
        timestamp_analise,
        ...colunasExtras,
    };

    try {
        const res = await axios.post(webAppUrl, payload, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 10000,
        });
        return res.data;
    } catch (e) {
        const status = e.response?.status;
        if (status === 404 || status === 403) {
            console.error('🔎 Dica: verifique se a URL do GAS está correta e se o deploy está publicado para Anyone with the link (termina com /exec).');
        }
        throw e;
    }
};

// ===== HELPER MINIMAL — PARSER 4 COLUNAS (NOVO) =====

function parseIAQuatroCampos(texto) {
    const out = { 'Oportunidade real?': '', 'Tipo de serviço': '', 'Urgência': '', 'ação': '' };
    if (!texto) return out;
    const norm = (s) => String(s || '').replace(/\r/g, '').trim();
    const cleanMd = (s) => norm(s).replace(/\*\*/g, '');
    const stripParen = (s) => cleanMd(s).replace(/\s*\(.*?\)\s*$/g, '').trim();
    const full = String(texto);
    // Regex por itens numerados 1..4
    const m1 = full.match(/^\s*1\.\s*(.+)$/im);
    const m2 = full.match(/^\s*2\.\s*(.+)$/im);
    const m3 = full.match(/^\s*3\.\s*(.+)$/im);
    const m4 = full.match(/^\s*4\.\s*(.+)$/im);
    if (m1 || m2 || m3 || m4) {
        if (m1) out['Oportunidade real?'] = stripParen(m1[1]);
        if (m2) out['Tipo de serviço'] = stripParen(m2[1]);
        if (m3) out['Urgência'] = stripParen(m3[1]);
        if (m4) {
            let v4 = cleanMd(m4[1]).replace(/^(recomenda[cç][aã]o de a[cç][aã]o)\s*:\s*/i, '');
            out['ação'] = stripParen(v4);
        }
        const opp = out['Oportunidade real?'].toLowerCase();
        if (/^sim\b/.test(opp)) out['Oportunidade real?'] = 'Sim';
        else if (/^n[aã]o\b/.test(opp)) out['Oportunidade real?'] = 'Não';
        const urg = out['Urgência'].toLowerCase();
        if (/alta/.test(urg)) out['Urgência'] = 'Alta';
        else if (/m[eé]dia|medio/.test(urg)) out['Urgência'] = 'Média';
        else if (/baixa/.test(urg)) out['Urgência'] = 'Baixa';
        return out;
    }
    // Fallback antigo
    const linhas = full.split('\n').map(l => norm(l).replace(/^[-*\d.()\s]+/, ''));
    const map = new Map();
    for (const l of linhas) {
        const idx = l.indexOf(':'); if (idx > -1) map.set(norm(l.slice(0, idx)).toLowerCase(), norm(l.slice(idx + 1)));
    }
    const pick = (labels) => { for (const k of labels) if (map.has(k)) return map.get(k); return ''; };
    out['Oportunidade real?'] = pick(['oportunidade real?', 'oportunidade real']) || out['Oportunidade real?'];
    out['Tipo de serviço'] = pick(['tipo de serviço', 'tipo de servico']) || out['Tipo de serviço'];
    out['Urgência'] = pick(['urgência', 'urgencia']) || out['Urgência'];
    out['ação'] = pick(['recomendação de ação', 'recomendacao de acao', 'ação', 'acao']) || out['ação'];
    const numLinhas = full.split('\n').map(norm).filter(l => /^\d+\./.test(l));
    if (!out['Oportunidade real?'] && numLinhas[0]) out['Oportunidade real?'] = stripParen(numLinhas[0].replace(/^\d+\.\s*/, ''));
    if (!out['Tipo de serviço'] && numLinhas[1]) out['Tipo de serviço'] = stripParen(numLinhas[1].replace(/^\d+\.\s*/, ''));
    if (!out['Urgência'] && numLinhas[2]) out['Urgência'] = stripParen(numLinhas[2].replace(/^\d+\.\s*/, ''));
    if (!out['ação'] && numLinhas[3]) {
        let v4 = cleanMd(numLinhas[3].replace(/^\d+\.\s*/, '')).replace(/^(recomenda[cç][aã]o de a[cç][aã]o)\s*:\s*/i, '');
        out['ação'] = stripParen(v4);
    }
    const opp2 = out['Oportunidade real?'].toLowerCase();
    if (/^sim\b/.test(opp2)) out['Oportunidade real?'] = 'Sim';
    else if (/^n[aã]o\b/.test(opp2)) out['Oportunidade real?'] = 'Não';
    const urg2 = out['Urgência'].toLowerCase();
    if (/alta/.test(urg2)) out['Urgência'] = 'Alta';
    else if (/m[eé]dia|medio/.test(urg2)) out['Urgência'] = 'Média';
    else if (/baixa/.test(urg2)) out['Urgência'] = 'Baixa';
    return out;
}

// ===================================================
// 5) ROTA WEBHOOK — RECEBE EVENTOS DO ECOSSISTEMA
//    (gera uid, APPEND no Sheets e UPDATE/UPSERT após IA)
// ===================================================
app.post('/webhook', async (req, res) => {
    try {
        const { timestamp, nomeContato, nomeGrupo, mensagem, chat_id, msg_id } = req.body || {};

        // (1) Log local (inclui chaves do uid)
        console.log('📥 Webhook recebido:', { timestamp, nomeContato, nomeGrupo, mensagem, chat_id, msg_id });

        // (2) Validação simples (mantida)
        if (!timestamp || !nomeContato || !mensagem) {
            return res.status(400).json({ ok: false, motivo: 'Campos obrigatórios ausentes' });
        }


        // ===== EXECUÇÃO DA ANÁLISE APÓS INSERÇÃO =====
        // Verifica se a mensagem contém palavras-chave de oportunidade (mantido)
        // const contemPalavraChave = palavrasChave.some(p => mensagem.toLowerCase().includes(p));
        const listaChaves = getAnaliseCfg().palavrasChave;
        const contemPalavraChave = listaChaves.some((p) => mensagem.toLowerCase().includes(p));
        // Normaliza o retorno da IA para as quatro colunas filtráveis
        // const { resultadoStr, nivel, acao, score } = normalizarResultadoIA(analise);
        // const normalizado = normalizarResultadoIA(analise);

        if (contemPalavraChave) {
            console.log('🟢 Palavra-chave detectada. Iniciando análise IA...');
            const analise = await processarAnaliseIA(mensagem);
            console.log('📤 Resultado (IA) para acompanhamento/email:\n', analise);

        }

        // (4) Resposta (mantida)
        return res.json({ ok: true, enviadoAoSheets: true, uid });

    } catch (e) {
        console.error('❌ Erro no webhook (Sheets):', e);
        return res.status(500).json({ erro: e.message });
    }
});

// ===========================
// 5.1)  Endpoint de status para monitoramento via n8n
// ===========================
//
app.get('/status', (_, res) => {
    res.json({
        status: baileysState?.connection || 'unknown',
        user: sock?.user?.id || null,
        timestamp: new Date().toISOString()
    });
});


// ===========================
// 6) INICIAR SERVIDOR E BOT
// ===========================
const PORT = process.env.PORT || 3001;

app.listen(PORT, async () => {
    console.log(`🚀 Servidor rodando na porta ${PORT}`);
    console.log(`📡 Webhook disponível em: http://localhost:${PORT}/webhook`);

    // 1) Carrega a configuração de análise a partir da planilha (apenas log, sem mudar comportamento)
    await carregarAnaliseConfigDoSheets(GOOGLE_SHEETS_URL);

    // 2) Conecta ao WhatsApp
    await conectarWhatsApp().catch(console.error);
});


// Graceful shutdown (mantido)
process.on('SIGINT', () => {
    console.log('🛑 Bot finalizado');
    process.exit(0);
});

/// ===========================
// 7) DEDUP EM MEMÓRIA (TTL) [NOVO]
// ===========================
const SEEN_TTL_MS = Number(process.env.SEEN_TTL_MS || 120000); // 2 min padrão
const seenMessages = new Map(); // key -> expiresAt (epoch ms)
function isSeen(key) {
    const now = Date.now();
    const exp = seenMessages.get(key);
    if (!exp) return false;
    if (exp < now) { seenMessages.delete(key); return false; }
    return true;
}
function markSeen(key) {
    seenMessages.set(key, Date.now() + SEEN_TTL_MS);
}
setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of seenMessages) if (exp < now) seenMessages.delete(k);
}, Math.min(SEEN_TTL_MS, 60000)).unref(); // limpeza periódica

// ===========================
// 7) BOT WHATSAPP (mantido)
// ===========================
async function conectarWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    console.log('🔄 Iniciando conexão com WhatsApp...');

    // const sock = makeWASocket({
    //     auth: state,
    //     // printQRInTerminal: true,
    // });

    // Descobre a versão correta do WhatsApp Web
    const { version } = await fetchLatestBaileysVersion();

    // Suportes ao retry
    const msgRetryCounterCache = new Map();
    // const getMessage = async (key) => {
    //     const msg = await store.loadMessage(key.remoteJid, key.id);
    //     return msg?.message;
    // };

    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false, // você já renderiza via qrcode-terminal no handler
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        // Ajuda em migrações LID e reconstrução de histórico
        syncFullHistory: true,
        markOnlineOnConnect: false,
        // Retentativa/reencriptação
        msgRetryCounterCache,
        getMessage,
        defaultQueryTimeoutMs: 60000, // aumenta tolerância a timeouts

    });


    // Torna o socket acessível globalmente para os endpoints
    sockGlobal = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        // DEBUG: veja quais chaves estão chegando neste evento
        console.log('DEBUG update keys:', Object.keys(update));

        // >>> Renderiza o QR sempre que o Baileys enviar um novo
        if (update.qr) {
            console.log('🔑 Escaneie este QR no WhatsApp (ele expira em ~30s):');
            qrcode.generate(update.qr, { small: true });
        }

        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== 401;
            if (shouldReconnect) {
                conectarWhatsApp();
            }
        } else if (connection === 'open') {
            console.log('✅ Bot WhatsApp conectado!');
        }
    });

    // Monitorar falhas críticas de webhook e forçar reautenticação

    process.on('uncaughtException', async (err) => {
        console.error('🚨 Erro crítico detectado:', err.message)
        if (err.message.includes('webhook') || err.message.includes('Timeout') || err.message.includes('QR')) {
            console.log('🔄 Tentando reautenticar... Aguarde o novo QR Code.')
            try {
                if (sock.ws) sock.ws.close()
                await new Promise((resolve) => setTimeout(resolve, 2000))
                const newSock = await startSock(true)
                console.log('✅ Reconexão iniciada, escaneie o novo QR!')
            } catch (e) {
                console.error('❌ Falha ao reiniciar sessão:', e)
            }
        }
    })



    // ===== ÚNICO LISTENER DE MENSAGENS =====
    sock.ev.on('messages.upsert', async (m) => {
        const crypto = require('crypto');
        // 🔎 Log de diagnóstico do tipo do upsert
        const upsertType = m?.type || 'unknown';
        logger.debug({ origem: 'messages.upsert', upsertType, count: m?.messages?.length || 0 }, 'Upsert recebido');
        // 🚦 Interruptor opcional para processar só 'notify'
        const onlyNotify = String(process.env.UPSERT_ONLY_NOTIFY || 'false').toLowerCase() === 'true';
        if (onlyNotify && upsertType !== 'notify') {
            logger.info({ upsertType }, 'Ignorado (UPSERT_ONLY_NOTIFY ativo e type != notify)');
            return;
        }

        const msg = m.messages?.[0];
        if (!msg) return;

        // ignora o que for "fromMe" e mensagens sem texto relevante
        if (msg.key.fromMe) return;
        const text_body =
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            msg.message?.imageMessage?.caption ||
            msg.message?.videoMessage?.caption ||
            msg.message?.buttonsResponseMessage?.selectedButtonId ||
            msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
            '';
        if (!text_body) return;

        // Cache para retries/quoted
        try {
            const keyId = `${msg.key.remoteJid}|${msg.key.id}`;
            if (msg.message) {
                messageCache.set(keyId, msg.message);
                if (messageCache.size > 1000) {
                    const firstKey = messageCache.keys().next().value;
                    messageCache.delete(firstKey);
                }
            }
        } catch (_) { /* ignore */ }

        // Normaliza título do grupo (se aplicável)
        let nomeGrupo = msg.key.remoteJid;
        const chat_id = msg.key.remoteJid;
        const msg_id = msg.key.id;
        const seenKey = `${chat_id}|${msg_id}`;
        if (isSeen(seenKey)) {
            console.log(`⏭️ Skip duplicado (TTL ativo): ${seenKey}`);
            return;
        }
        markSeen(seenKey);
        const is_group = chat_id.endsWith('@g.us');
        const nomeContato = msg.pushName || 'Desconhecido';

        if (is_group) {
            try {
                const meta = await sock.groupMetadata(chat_id);
                if (meta?.subject) nomeGrupo = meta.subject;
            } catch (e) {
                console.warn('⚠️ Não foi possível obter o título do grupo, usando JID:', e.message);
            }
        }

        // Identificadores e metadados úteis
        const idempotency_key = crypto
            .createHash('sha1')
            .update(`${chat_id}|${msg_id}`)
            .digest('hex');
        const thread_key = chat_id;
        const timestampNum = Number(msg.messageTimestamp) || Date.now();
        const ctx = msg.message?.extendedTextMessage?.contextInfo || msg.message?.contextInfo || {};
        const quoted_stanza_id = ctx.stanzaId || null;
        const quoted_participant = ctx.participant || null;
        const quoted_remoteJid = ctx.remoteJid || null;

        // Envelopamento + logs
        const envelope = {
            idempotency_key,
            thread_key,
            channel: 'whatsapp',
            direction: 'inbound',
            tenant_id: process.env.TENANT_ID || 'default',
            capture_bot: {
                jid: sock.user?.id || 'unknown@capture.bot',
                device: sock.user?.phone?.device || 'unknown',
            },
            message: {
                chat_id,
                msg_id,
                is_group,
                from_me: !!msg.key.fromMe,
                sender_jid: msg.key.participant || msg.key.remoteJid,
                sender_name: nomeContato,
                message_type: Object.keys(msg.message || {})[0] || 'unknown',
                text_body,
                timestamp: timestampNum,
                quoted: {
                    stanza_id: quoted_stanza_id,
                    participant: quoted_participant,
                    remoteJid: quoted_remoteJid,
                },
                group: is_group ? { subject: nomeGrupo, owner: null } : null,
            },
            routing_hint: {
                target_pool: 'repliers',
                policy: 'keyword_based|round_robin',
                priority: 5,
                ttl_seconds: 300,
            },
        };

        console.log('[CAPTURE]', JSON.stringify(envelope, null, 2));
        try {
            fs.appendFileSync(CAPTURE_FILE, JSON.stringify(envelope) + '\n');
        } catch (e) {
            console.warn('⚠️ Falha ao gravar captura no log:', e.message);
        }

        // Triagem e chamada ao webhook (único ponto)
        const textoMensagem = text_body.toLowerCase();
        const temPalavraChave = palavrasChave.some((palavra) => textoMensagem.includes(palavra));
        if (temPalavraChave) {
            console.log(`🎯 Enviando para webhook: ${nomeContato}`);

            // (2.1) Normaliza timestamp para ISO seguro (corrige pt-BR dd/MM/yyyy HH:mm:ss)
            // const timestamp_iso = toISOStringSafe(msg.messageTimestamp || Date.now());

            const timestamp_iso = new Date((msg.messageTimestamp || Date.now()) * 1000).toISOString();

            // // (2.1) Gera UID determinístico por mensagem [NOVO]
            // // [WHY] Mesmo sem msg_id, garantimos chave estável usando (timestamp+mensagem) como semente.
            // // [GAIN] UPSERT confiável: o updateAnalysis achará a MESMA linha depois.
            // const safeChat = (chat_id || nomeGrupo || 'chat-desconhecido').toString();
            // const safeMsg = msg_id || Buffer.from(`${timestamp_msg}_${mensagem}`).toString('base64');

            // OBS: antes usava timestamp_msg (variável inexistente) -> bug.
            const safeChat = (chat_id || nomeGrupo || 'chat-desconhecido').toString();
            const safeMsg = String(msg_id || Buffer.from(`${timestamp_iso}|${mensagem}`).toString('base64'));
            const uid = `${safeChat}__${safeMsg}`;

            // Garante compatibilidade com a planilha
            const mensagem = text_body || textoMensagem || '';


            // (3) APPEND imediato no Sheets [NOVO]
            // [WHY] Persistimos antes da IA; se a IA falhar, o evento não se perde.
            // [GAIN] Linha já criada com status 'pendente', pronta para receber análise.
            console.log('📤 [BOT] Preparando para APPEND no Sheets...');

            const mensagemAppend = text_body.toLowerCase();
            // mantém compatibilidade com webhook e planilha


            await enviarMensagemParaSheets({
                webAppUrl: GOOGLE_SHEETS_URL,
                uid,
                chat_id: safeChat,
                msg_id: safeMsg,
                // timestamp_msg: new Date(timestamp).toISOString?.() || timestamp,
                // Usa o ISO seguro (sem RangeError)
                timestamp_msg: timestamp_iso,
                remetente: nomeContato || nomeGrupo || '',
                mensagem: mensagemAppend || '',
                status: 'pendente',
            });
            console.log('✅ [BOT] APPEND enviado.');


            try {


                // Envio protegido com retry silencioso
                await queue.add(async () => {
                    try {
                        // await axios.post(process.env.N8N_WEBHOOK_URL, {
                        //     from: nomeContato,
                        //     text: textoMensagem,
                        //     group: nomeGrupo,
                        //     timestamp: Date.now(),
                        //     chat_id,
                        //     msg_id,
                        // });
                        // await delay(500);
                        const res = await axios.post(
                            process.env.N8N_WEBHOOK_URL,
                            {
                                from: nomeContato,
                                text: textoMensagem,
                                group: nomeGrupo,
                                timestamp: Date.now(),
                                chat_id,
                                msg_id,
                            },
                            {
                                timeout: 60000, // tempo maior para garantir leitura completa
                                validateStatus: () => true, // evita que status 204/202 bloqueiem o corpo
                            }
                        );

                        // ✅ Garante que o retorno seja tratado
                        if (res?.data) {
                            const textoRetorno =
                                res.data.text ||
                                res.data.output ||
                                res.data.message ||
                                (typeof res.data === 'string' ? res.data : null);

                            if (textoRetorno) {
                                console.log('🤖 Retorno da IA via Respond to Webhook:', textoRetorno);
                                // await sockGlobal.sendMessage(chat_id, { text: textoRetorno });

                                // (5) UPDATE/UPSERT da análise na MESMA linha
                                try {
                                    // Normaliza forma do resultado
                                    // const resultadoStr = typeof analise === 'string' ? analise : JSON.stringify(analise);
                                    // const nivel = (analise && (analise.nivel || analise.nivel_alerta)) || 'baixo';
                                    // const acao = (analise && (analise.acao || analise.acao_recomendada)) || 'avaliar';
                                    // const score = (analise && (analise.score ?? analise.confianca)) ?? 0.8;
                                    // Normaliza o retorno da IA para as quatro colunas filtráveis
                                    const analise = textoRetorno || '';
                                    const normalizado = normalizarResultadoIA(analise);
                                    // const baseTexto = (typeof analise === 'string') ? analise : normalizado.resultadoStr;
                                    // const colunasExtras = parseIAQuatroCampos(baseTexto);
                                    const colunasExtras = parseIAQuatroCampos(normalizado.resultadoStr || analise);
                                    // Chama o updateAnalysis com os dados normalizados


                                    await atualizarAnaliseNaSheets({
                                        webAppUrl: GOOGLE_SHEETS_URL,
                                        uid, // mesmo uid do append
                                        // origem_ia: 'integracao_ia.original', // identifique a origem atual da análise
                                        // modelo_ia: 'desconhecido',          // ajuste se seu integrador informar o modelo
                                        origem_ia: 'integracao_ia.original',    // identifique a origem atual da análise
                                        modelo_ia: analise?.modelo || 'desconhecido',
                                        versao_prompt: 'v1.0',              // controle interno
                                        resultado_ia: normalizado.resultadoStr,
                                        nivel_alerta: normalizado.nivel,
                                        acao_recomendada: normalizado.acao,
                                        confianca: normalizado.score,
                                        sla_min: normalizado.sla_min,
                                        status: 'analisado',
                                        colunasExtras,
                                    });
                                    console.log('✅ [BOT] UPDATE (analisado) enviado ao Sheets.');

                                } catch (e) {
                                    console.error('❌ Falha ao atualizar análise no Sheets:', e?.response?.data || e.message);
                                    // Observação: mesmo se a análise cair, o evento já foi gravado (append).
                                }


                            } else {
                                console.warn('⚠️ Webhook respondeu sem texto interpretável:', res.data);
                            }
                        } else {
                            console.warn('⚠️ Nenhum corpo retornado do n8n.');
                        }

                        await delay(500);

                    } catch (err) {
                        if (err.message?.includes('timed out waiting for message')) {
                            console.warn(`[BOT] Timeout detectado - retry automático para ${nomeContato}`);
                            await delay(2000);
                            await axios.post(process.env.N8N_WEBHOOK_URL, {
                                from: nomeContato,
                                text: textoMensagem,
                                group: nomeGrupo,
                                timestamp: Date.now(),
                                chat_id,
                                msg_id,
                            });
                        } else {
                            throw err;
                        }
                    }
                });

            } catch (erro) {
                console.error('❌ Erro ao chamar webhook:', erro.message);
            }
        }
    });

    await new Promise((r) => setTimeout(r, 5000));
    return sock;
}

// ===========================
// 8) FUNÇÕES AUXILIARES (IA)
// ===========================

/**
 * Executa a análise via IA (Groq/Outros), registra logs e retorna o resultado.
 * (Mantido) — usa seu integrador ./integracao_ia.original
 */
async function processarAnaliseIA(mensagemOriginal) {
    try {
        console.log('\n🧠 Iniciando análise IA com Groq...');
        const analise = await analisarMensagem(mensagemOriginal);
        // console.log('✅ Resultado da análise IA:\n', analise);
        return analise;
    } catch (erro) {
        console.error('❌ Falha ao processar análise IA:', erro.message);
        return 'Erro ao processar análise.';
    }
}

// ===========================
// 9) REMOÇÃO LEGADA (EXPLICADA)
// ===========================
// [REMOVIDO] salvarNoGoogleSheets(dados) (5 colunas: timestamp, nomeContato, nomeGrupo, mensagem, status)
// [WHY] Era acoplada ao cabeçalho curto; não suporta uid/UPSERT/colunas de análise.
// [GAIN] Agora usamos enviarMensagemParaSheets (append no HEADER canônico) + atualizarAnaliseNaSheets (UPSERT por uid).
