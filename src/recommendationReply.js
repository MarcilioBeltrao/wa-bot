// recommendationReply.js
const DEFAULT_CALL_TO_ACTION = 'Pode falar com ele agora para orçamento rápido.';

function formatRecommendation({ groupName = '', requesterSummary = '', serviceType = 'serviço', operatorDisplay = '@Profissional', operatorPhone = '', reason = 'Recomendação baseada na demanda apresentada.', callToAction = DEFAULT_CALL_TO_ACTION, analyzerSignature = 'Assistente', }) {
    const lines = [
        `Recomendação para ${groupName || 'o grupo'}:`,
        requesterSummary ? `• Pedido: ${requesterSummary}` : null,
        `• Serviço: ${serviceType}`,
        `• Contato indicado: ${operatorDisplay} (${formatPhoneHuman(operatorPhone)})`,
        `• Motivo: ${reason}`,
        `• Ação: ${callToAction}`,
        `— ${analyzerSignature}`,
    ].filter(Boolean);
    return lines.join('\n');
}

async function sendRecommendation({ sock, chatId, mentionJid, text, quoted, dryRun = false }) {
    if (!text || !chatId || !mentionJid) throw new Error('Parâmetros obrigatórios ausentes: text, chatId, mentionJid.');
    const content = { text, mentions: [mentionJid] };
    if (dryRun) { console.log('[recommendationReply][DRYRUN] payload:', JSON.stringify({ chatId, content }, null, 2)); return { ok: true, dryRun: true }; }
    if (!sock || typeof sock.sendMessage !== 'function') throw new Error('Sock inválido: espere o Baileys conectar antes de enviar.');
    const options = {}; if (quoted) options.quoted = quoted;
    const res = await sock.sendMessage(chatId, content, options);
    return { ok: true, id: res?.key?.id || null };
}

function formatPhoneHuman(e164NoPlus = '') {
    if (!e164NoPlus) return '';
    if (e164NoPlus.length >= 11 && e164NoPlus.startsWith('1')) {
        const cc = e164NoPlus.slice(0, 1);
        const ddd = e164NoPlus.slice(1, 4);
        const p1 = e164NoPlus.slice(4, 7);
        const p2 = e164NoPlus.slice(7);
        return `+${cc} (${ddd}) ${p1}-${p2}`;
    }
    return `+${e164NoPlus}`;
}

module.exports = { formatRecommendation, sendRecommendation };
