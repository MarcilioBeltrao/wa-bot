// ===========================
// 1) IMPORTS
// ===========================
require('dotenv').config();

const fs = require('fs');
const path = require('path')

const express = require('express');
const axios = require('axios');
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

// ===== Runtime toggles (fallback seguro) =====
// Evita ReferenceError caso /config/refresh ou outras rotas usem RUNTIME antes de carregamento dinâmico
globalThis.RUNTIME = globalThis.RUNTIME || {
    responderAutomatico: false,
};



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
// 3.1) CONFIG DE ANÁLISE (centralizado) [NOVO]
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


// Converte score numérico (0..1) para nível qualitativo
function nivelPorScore(score, t = ANALISE_CONFIG.thresholds) {
    if (score >= t.alto) return 'alto';
    if (score >= t.medio) return 'medio';
    return 'baixo';
}

// Normaliza string de nível vinda da IA (tolerante a variações)
function coerceNivel(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim().toLowerCase();
    if (s.startsWith('alt')) return 'alto';
    if (s.startsWith('méd') || s.startsWith('med')) return 'medio';
    if (s.startsWith('bai')) return 'baixo';
    return ANALISE_CONFIG.allowedLevels.has(s) ? s : null;
}

// Trunca texto grande para não estourar célula do Sheets (~50k chars)
function sanitizeForSheetsText(text, maxLen = 30000) {
    const s = String(text ?? '');
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

// Normaliza qualquer retorno da IA 

// Garante objeto seguro (se vier string/undefined)
function normalizarResultadoIA(analise) {
    const obj = (analise && typeof analise === 'object') ? analise : { raw: analise ?? '' };
    // Texto bruto/sanitizado para a planilha
    const resultadoStr = sanitizeForSheetsText(
        typeof analise === 'string' ? analise : JSON.stringify(obj)
    );

    // Score numérico (0..1), com clamp
    const brutoScore =
        (typeof obj?.score === 'number' && obj.score) ??
        (typeof obj?.confianca === 'number' && obj.confianca) ?? 0.5;
    const score = Math.max(0, Math.min(1, brutoScore));

    // Nível: respeita IA (com coerção), senão deriva por threshold
    const nivelIA = coerceNivel(obj?.nivel || obj?.nivel_alerta);
    const nivel = nivelIA || nivelPorScore(score);

    // Ação: IA > preset por nível > padrão
    const acaoIA = obj?.acao || obj?.acao_recomendada;
    const preset = ANALISE_CONFIG.actionPresets[nivel] || {};
    const acao = sanitizeForSheetsText(acaoIA || preset.acao || ANALISE_CONFIG.acaoPadrao, 256);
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

// ==================================================
// 4.1) NOVO — Carregar Config via MESMO GAS (/exec)
// ==================================================
async function carregarConfigDoSheetsViaGAS(webAppUrl) {
    try {
        const payload = { action: 'getConfig' };
        const res = await axios.post(webAppUrl, payload, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 10000,
        });
        const data = res.data || {};
        const rows = data.config || data.values || data.rows || data.Config || [];
        const dict = {};
        for (const r of rows) {
            if (!Array.isArray(r) || r.length < 2) continue;
            const nome = String(r[0] ?? '').trim();
            const valor = String(r[1] ?? '').trim();
            if (nome) dict[nome] = valor;
        }
        if (Object.keys(dict).length === 0) {
            console.warn('⚠️ Nenhuma configuração retornada pelo GAS (action=getConfig).');
        } else {
            console.log('⚙️ Config (GAS) carregada:', dict);
        }
        return dict;
    } catch (e) {
        const status = e.response?.status;
        if (status === 404 || status === 403) {
            console.warn('⚠️ Seu GAS pode não suportar action=getConfig ainda. Bot segue com defaults.');
        } else {
            console.warn('⚠️ Falha ao carregar Config do GAS:', e.message);
        }
        return {};
    }
}

// ==================================================
// 4.2) NOVO — Aplicar Config na memória
// ==================================================
function aplicarConfig(cfg = {}) {
    if (cfg.PALAVRAS_CHAVE) {
        const list = cfg.PALAVRAS_CHAVE.split(',').map(s => s.trim()).filter(Boolean);
        if (list.length) ANALISE_CONFIG.palavrasChave = list;
    }
    if (cfg.THRESHOLD_ALTO && !Number.isNaN(Number(cfg.THRESHOLD_ALTO))) {
        ANALISE_CONFIG.thresholds.alto = Math.max(0, Math.min(1, Number(cfg.THRESHOLD_ALTO)));
    }
    if (cfg.THRESHOLD_MEDIO && !Number.isNaN(Number(cfg.THRESHOLD_MEDIO))) {
        ANALISE_CONFIG.thresholds.medio = Math.max(0, Math.min(1, Number(cfg.THRESHOLD_MEDIO)));
    }
    if (cfg.ACAO_PADRAO) ANALISE_CONFIG.acaoPadrao = String(cfg.ACAO_PADRAO).trim();
    if (cfg.ACAO_ALTO) ANALISE_CONFIG.actionPresets.alto.acao = String(cfg.ACAO_ALTO).trim();
    if (cfg.ACAO_MEDIO) ANALISE_CONFIG.actionPresets.medio.acao = String(cfg.ACAO_MEDIO).trim();
    if (cfg.ACAO_BAIXO) ANALISE_CONFIG.actionPresets.baixo.acao = String(cfg.ACAO_BAIXO).trim();
    if (!Number.isNaN(Number(cfg.SLA_ALTO))) ANALISE_CONFIG.actionPresets.alto.sla_min = Number(cfg.SLA_ALTO);
    if (!Number.isNaN(Number(cfg.SLA_MEDIO))) ANALISE_CONFIG.actionPresets.medio.sla_min = Number(cfg.SLA_MEDIO);
    if (!Number.isNaN(Number(cfg.SLA_BAIXO))) ANALISE_CONFIG.actionPresets.baixo.sla_min = Number(cfg.SLA_BAIXO);
    if (typeof cfg.RESPONDER_AUTOMATICO === 'string') {
        const v = cfg.RESPONDER_AUTOMATICO.trim().toLowerCase();
        RUNTIME.responderAutomatico = (v === 'true' || v === '1' || v === 'yes' || v === 'sim');
    }
    console.log('✅ Config aplicada. ANALISE_CONFIG:', {
        palavrasChave: ANALISE_CONFIG.palavrasChave,
        thresholds: ANALISE_CONFIG.thresholds,
        actionPresets: ANALISE_CONFIG.actionPresets,
        acaoPadrao: ANALISE_CONFIG.acaoPadrao
    });
    console.log('✅ Runtime:', RUNTIME);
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
        // (2.1) Normaliza timestamp para ISO seguro (corrige pt-BR dd/MM/yyyy HH:mm:ss)
        const timestamp_iso = toISOStringSafe(timestamp);

        // // (2.1) Gera UID determinístico por mensagem [NOVO]
        // // [WHY] Mesmo sem msg_id, garantimos chave estável usando (timestamp+mensagem) como semente.
        // // [GAIN] UPSERT confiável: o updateAnalysis achará a MESMA linha depois.
        // const safeChat = (chat_id || nomeGrupo || 'chat-desconhecido').toString();
        // const safeMsg = msg_id || Buffer.from(`${timestamp_msg}_${mensagem}`).toString('base64');

        // OBS: antes usava timestamp_msg (variável inexistente) -> bug.
        const safeChat = (chat_id || nomeGrupo || 'chat-desconhecido').toString();
        const safeMsg = String(msg_id || Buffer.from(`${timestamp_iso}|${mensagem}`).toString('base64'));
        const uid = `${safeChat}__${safeMsg}`;

        // (3) APPEND imediato no Sheets [NOVO]
        // [WHY] Persistimos antes da IA; se a IA falhar, o evento não se perde.
        // [GAIN] Linha já criada com status 'pendente', pronta para receber análise.
        await enviarMensagemParaSheets({
            webAppUrl: GOOGLE_SHEETS_URL,
            uid,
            chat_id: safeChat,
            msg_id: safeMsg,
            // timestamp_msg: new Date(timestamp).toISOString?.() || timestamp,
            // Usa o ISO seguro (sem RangeError)
            timestamp_msg: timestamp_iso,
            remetente: nomeContato || nomeGrupo || '',
            mensagem,
            status: 'pendente',
        });

        // ===== EXECUÇÃO DA ANÁLISE APÓS INSERÇÃO =====
        // Verifica se a mensagem contém palavras-chave de oportunidade (mantido)
        // const contemPalavraChave = palavrasChave.some(p => mensagem.toLowerCase().includes(p));
        const contemPalavraChave = ANALISE_CONFIG.palavrasChave.some(p => mensagem.toLowerCase().includes(p));
        // Normaliza o retorno da IA para as quatro colunas filtráveis
        // const { resultadoStr, nivel, acao, score } = normalizarResultadoIA(analise);
        // const normalizado = normalizarResultadoIA(analise);

        if (contemPalavraChave) {
            console.log('🟢 Palavra-chave detectada. Iniciando análise IA...');
            const analise = await processarAnaliseIA(mensagem);
            console.log('📤 Resultado (IA) para acompanhamento/email:\n', analise);

            // (5) UPDATE/UPSERT da análise na MESMA linha
            try {
                // Normaliza forma do resultado
                // const resultadoStr = typeof analise === 'string' ? analise : JSON.stringify(analise);
                // const nivel = (analise && (analise.nivel || analise.nivel_alerta)) || 'baixo';
                // const acao = (analise && (analise.acao || analise.acao_recomendada)) || 'avaliar';
                // const score = (analise && (analise.score ?? analise.confianca)) ?? 0.8;
                // Normaliza o retorno da IA para as quatro colunas filtráveis
                const normalizado = normalizarResultadoIA(analise);
                const baseTexto = (typeof analise === 'string') ? analise : normalizado.resultadoStr;
                const colunasExtras = parseIAQuatroCampos(baseTexto);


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
            } catch (e) {
                console.error('❌ Falha ao atualizar análise no Sheets:', e?.response?.data || e.message);
                // Observação: mesmo se a análise cair, o evento já foi gravado (append).
            }
        }

        // (4) Resposta (mantida)
        return res.json({ ok: true, enviadoAoSheets: true, uid });

    } catch (e) {
        console.error('❌ Erro no webhook (Sheets):', e);
        return res.status(500).json({ erro: e.message });
    }
});

// ========= NOVO =========
// Rota para recarregar a Config sob demanda
app.get('/config/refresh', async (_req, res) => {
    try {
        const cfg = await carregarConfigDoSheetsViaGAS(GOOGLE_SHEETS_URL);
        aplicarConfig(cfg);
        res.json({ ok: true, applied: true, cfgKeys: Object.keys(cfg) });
    } catch (e) {
        res.status(500).json({ ok: false, erro: e.message });
    }
});

// ========= NOVO (stub) =========
// Rota mínima para teste de saúde do /config/refresh (sem GAS por enquanto)
app.get('/config/refresh', (_req, res) => {
    res.json({ ok: true, applied: false, note: 'stub' });
});

// ===========================
// 6) INICIAR SERVIDOR E BOT
// ===========================
const PORT = process.env.PORT || 3001;

app.listen(PORT, async () => {
    console.log(`🚀 Servidor rodando na porta ${PORT}`);
    console.log(`📡 Webhook disponível em: http://localhost:${PORT}/webhook`);
    // 1) Carrega e aplica Config da aba Config (se disponível)
    try {
        const cfg = await carregarConfigDoSheetsViaGAS(GOOGLE_SHEETS_URL);
        aplicarConfig(cfg);
    } catch (e) {
        console.warn('⚠️ Falha no carregamento inicial da Config. Seguindo com defaults. Motivo:', e.message);
    }
    // Conecta ao WhatsApp
    await conectarWhatsApp().catch(console.error);
});

// Graceful shutdown (mantido)
process.on('SIGINT', () => {
    console.log('🛑 Bot finalizado');
    process.exit(0);
});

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
    });

    // Liga o store ao socket (necessário para getMessage/flush)
    // store.bind(sock.ev);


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

    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0];

        if (msg.key.fromMe) return;
        if (!msg.message?.conversation && !msg.message?.extendedTextMessage) return;

        const textoMensagem = (
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            ''
        ).toLowerCase();

        let nomeGrupo = msg.key.remoteJid;
        const nomeContato = msg.pushName || 'Desconhecido';
        const timestamp = new Date().toLocaleString('pt-BR');

        if (nomeGrupo && nomeGrupo.endsWith('@g.us')) {
            try {
                const meta = await sock.groupMetadata(nomeGrupo);
                if (meta?.subject) {
                    nomeGrupo = meta.subject; // usa o título do grupo
                }
            } catch (e) {
                console.warn('⚠️ Não foi possível obter o título do grupo, usando JID:', e.message);
                // fallback: mantém o JID em nomeGrupo
            }
        }


        const crypto = require('crypto');

        sock.ev.on('messages.upsert', async ({ messages }) => {
            const msg = messages?.[0];
            if (!msg) return;
            // Salva no cache para o Baileys poder recuperar em retries/citações
            try {
                const keyId = `${msg.key.remoteJid}|${msg.key.id}`;
                if (msg.message) {
                    messageCache.set(keyId, msg.message);
                    // Limpeza simples: mantém o cache em ~1000 msgs
                    if (messageCache.size > 1000) {
                        const firstKey = messageCache.keys().next().value;
                        messageCache.delete(firstKey);
                    }
                }
            } catch (_) { /* ignora erro de cache */ }

            // ===== IDENTIFICADORES BÁSICOS ===== 
            // Identidade da conversa e da mensagem
            const chat_id = msg.key.remoteJid;
            const msg_id = msg.key.id;
            const is_group = chat_id.endsWith('@g.us');
            // Quem enviou
            const sender_jid = msg.key.participant || msg.key.remoteJid;
            const sender_name = msg.pushName || '';
            const from_me = !!msg.key.fromMe;

            // Quem capturou (seu número atual)
            // Quem somos (para roteamento multi-número)
            const capture_bot_jid = sock.user?.id || 'unknown@capture.bot';
            const capture_bot_device = sock.user?.phone?.device || 'unknown';

            // ===== TIPO + CONTEÚDO =====
            // Texto pode vir em diferentes campos dependendo do tipo
            const text_body =
                msg.message?.conversation ||
                msg.message?.extendedTextMessage?.text ||
                msg.message?.imageMessage?.caption ||
                msg.message?.videoMessage?.caption ||
                msg.message?.buttonsResponseMessage?.selectedButtonId ||
                msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
                '';

            // roteamento natural no WhatsApp
            const message_type = Object.keys(msg.message || {})[0] || 'unknown';
            const timestamp = Number(msg.messageTimestamp) || Date.now();


            // ===== CONTEXTO DE RESPOSTA (QUOTE) =====
            // Contexto para “responder citando” (reply)
            const ctx = msg.message?.extendedTextMessage?.contextInfo || msg.message?.contextInfo || {};
            const quoted_stanza_id = ctx.stanzaId || null;
            const quoted_participant = ctx.participant || null;
            const quoted_remoteJid = ctx.remoteJid || null;

            // ===== IDEMPOTÊNCIA ===== Idempotência e rastreabilidade
            // evita processar mensagem duas vezes
            const idempotency_key = crypto
                .createHash('sha1')
                .update(`${chat_id}|${msg_id}`)
                .digest('hex');

            // ===== THREAD KEY (opcional, mas recomendado) =====
            // Usado para agrupar todas as mensagens do mesmo chat/conversa.
            // Ideal para filas, clusters e orquestração multi-bot.
            const thread_key = chat_id; // <- chave natural de conversa

            // ===== METADADOS DE GRUPO (OPCIONAL: só se for grupo) =====
            let group_subject = null;
            let group_owner = null;
            if (is_group) {
                try {
                    const meta = await sock.groupMetadata(chat_id);
                    group_subject = meta?.subject || null;
                    group_owner = meta?.owner || null;
                    // -> você pode cachear meta por chat_id para não chamar sempre
                } catch (e) {
                    console.warn('Falha ao obter metadata do grupo:', e?.message);
                }
            }

            // ===== ENVELOPE PADRONIZADO (para webhook/queue) =====
            const envelope = {
                idempotency_key,
                thread_key,
                channel: 'whatsapp',
                direction: 'inbound',
                tenant_id: process.env.TENANT_ID || 'default',
                capture_bot: {
                    jid: capture_bot_jid,
                    device: capture_bot_device,
                },
                message: {
                    chat_id,
                    msg_id,
                    is_group,
                    from_me,
                    sender_jid,
                    sender_name,
                    message_type,
                    text_body,
                    timestamp,
                    quoted: {
                        stanza_id: quoted_stanza_id,
                        participant: quoted_participant,
                        remoteJid: quoted_remoteJid,
                    },
                    // Metadados de grupo (para o bot responder do outro número de forma “contextual”)
                    group: is_group ? { subject: group_subject, owner: group_owner } : null,
                },
                // Espaço para regras de roteamento/enxame:
                routing_hint: {
                    // Ex.: “para leads de seguro, mande o bot 02 responder”
                    target_pool: 'repliers',              // nome do pool (opcional)
                    policy: 'keyword_based|round_robin',  // sua política
                    priority: 5,                          // 1 alto, 9 baixo
                    ttl_seconds: 300,                     // evita resposta tardia
                },
            }

            // Agora você pode enviar o envelope para:
            // - seu Webhook (n8n/Make)
            // - uma fila (RabbitMQ, SQS, Redis Stream)
            // - Google Sheets (via seu conector)
            // log em desenvolvimento
            console.log('[CAPTURE]', JSON.stringify(envelope, null, 2));


            // log em produção
            // console.log(`[${new Date().toISOString()}] Mensagem capturada de ${sender_name} (${chat_id})`);

            // log em arquivo
            try {
                fs.appendFileSync(CAPTURE_FILE, JSON.stringify(envelope) + '\n');
            } catch (e) {
                console.warn('⚠️ Falha ao gravar captura no log:', e.message);
            }

        });

        const temPalavraChave = palavrasChave.some((palavra) =>
            textoMensagem.includes(palavra)
        );

        if (temPalavraChave) {
            console.log(`🎯 Enviando para webhook: ${nomeContato}`);

            // Envia para o webhook (mantido)
            try {
                await axios.post(WEBHOOK_URL, {
                    timestamp,
                    nomeContato,
                    nomeGrupo,
                    mensagem: textoMensagem,
                    // [OPCIONAL][NOVO] Para uid ainda mais robusto, descomente:
                    chat_id: msg.key.remoteJid,
                    msg_id: msg.key.id,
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
        console.log('✅ Resultado da análise IA:\n', analise);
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
