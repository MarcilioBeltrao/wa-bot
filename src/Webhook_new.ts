/** CONFIG **/
const NOME_ABA = 'Dados'; // nome da aba na planilha (troque se precisar)

/**
 * HEADER canônico (padrão único) para suportar UPSERT por uid + análise de IA.
 * Mantemos todas as colunas aqui para evitar desalinhamento quando a planilha
 * for editada manualmente ou crescer com novos campos.
 */
const HEADER = [
    'uid', 'chat_id', 'msg_id', 'timestamp_msg', 'remetente', 'mensagem', 'status',
    'origem_ia', 'modelo_ia', 'versao_prompt', 'resultado_ia', 'nivel_alerta',
    'acao_recomendada', 'confianca', 'timestamp_analise'
];
// Lê o ID da planilha a partir das Script Properties (evita depender do "arquivo ativo")
const SHEET_ID = PropertiesService.getScriptProperties().getProperty('SHEET_ID');


/**
 * doPost — endpoint Web App do Apps Script.
 * - Compatível com payloads legados:
 *   • values: [[timestamp, nomeContato, nomeGrupo, mensagem, status]]
 *   • acao: "inserir"
 * - Novo fluxo com action:
 *   • action: "append"          → insere nova linha (mapeada p/ HEADER canônico)
 *   • action: "updateAnalysis"  → UPSERT por uid (atualiza na mesma linha; insere se não existir)
 */
function doPost(e) {
    // Trava de concorrência (mutex) para evitar condições de corrida
    // quando chegam vários POSTs simultaneamente. Evita sobreposição de escrita.
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);

    try {
        if (!e || !e.postData || !e.postData.contents) {
            return _out({ sucesso: false, erro: 'Sem corpo JSON' }, 400);
        }

        const payload = JSON.parse(e.postData.contents);
        Logger.log('payload recebido: %s', JSON.stringify(payload));

        // Garante aba + cabeçalho canônico (cria/auto-repara se necessário).
        // Centraliza essa responsabilidade para reduzir código repetido e erros.
        const { sheet } = ensureSheetAndHeader_();

        // Define a ação (compat com legado e habilita novo fluxo)
        const action = inferLegacyAction_(payload);

        // === GET CONFIG (critérios de triagem/análise) ===
        if (action === 'getAnaliseConfig') {
            return getAnaliseConfig_();
        }


        // === APPEND === (inserção nova + compatibilidade legado)
        if (action === 'append') {
            // Converte qualquer payload (novo/legado) para uma linha no formato HEADER canônico.
            const row = buildAppendRow_(payload);
            sheet.appendRow(row);
            return _out({ sucesso: true, mensagem: 'Dados inseridos', row }, 200);
        }

        // === UPDATE (UPSERT por uid) ===
        if (action === 'updateAnalysis') {
            const uid = payload.uid;
            if (!uid) return _out({ sucesso: false, erro: 'uid ausente para updateAnalysis' }, 400);

            // lista de chaves que NÃO serão atualizadas via setAllPayloadFields_
            const EXCLUDE = ['action', 'uid'];

            // Procura o uid entre as linhas de dados (da 2 em diante)
            const last = sheet.getLastRow();
            const values = last > 1 ? sheet.getRange(2, 1, last - 1, HEADER.length).getValues() : [];
            const uidIdx = 0; // 'uid' é a primeira coluna do HEADER
            const idx = values.findIndex(r => r[uidIdx] === uid);

            if (idx === -1) {
                // UPSERT: se não encontrou a linha pelo uid, insere uma nova linha já preenchida.
                // Isso garante idempotência: reenviar a mesma análise não quebra nem duplica indevidamente.
                const upsertRow = [
                    uid,
                    payload.chat_id || '',
                    payload.msg_id || '',
                    payload.timestamp_msg || '',
                    payload.remetente || '',
                    payload.mensagem || '',
                    payload.status || 'analisado',
                    payload.origem_ia || '',
                    payload.modelo_ia || '',
                    payload.versao_prompt || '',
                    payload.resultado_ia || '',
                    payload.nivel_alerta || '',
                    payload.acao_recomendada || '',
                    payload.confianca ?? '',
                    payload.timestamp_analise || new Date().toISOString()
                ];
                sheet.appendRow(upsertRow);
                return _out({ sucesso: true, mensagem: 'UPSERT inserido', uid }, 200);
                sheet.appendRow(upsertRow);
                // Preenche também quaisquer outros campos vindos no payload (ex.: sla_min)
                const newRow = sheet.getLastRow();
                setAllPayloadFields_(sheet, newRow, payload, EXCLUDE.concat(HEADER));
                return _out({ sucesso: true, mensagem: 'UPSERT inserido', uid }, 200);

            }

            // Atualiza SOMENTE os campos que vierem no payload (protege dados já gravados)
            const sheetRow = idx + 2; // +2: converte índice 0-based da lista de dados para linha real da planilha
            // const setIfHas = (field, value) => {
            //     if (value !== undefined && value !== null && value !== '') {
            //         const col = HEADER.indexOf(field) + 1; // coluna 1-based
            //         sheet.getRange(sheetRow, col).setValue(value);
            //     }
            // };

            // Agora usando modo "flexível": cria a coluna se não existir
            const setIfHas = (field, value) => setFlexibleField_(sheet, sheetRow, field, value);


            // Campos de análise/estado comuns no retorno da IA
            setIfHas('status', payload.status || 'analisado');
            setIfHas('origem_ia', payload.origem_ia);
            setIfHas('modelo_ia', payload.modelo_ia);
            setIfHas('versao_prompt', payload.versao_prompt);
            setIfHas('resultado_ia', payload.resultado_ia);
            setIfHas('nivel_alerta', payload.nivel_alerta);
            setIfHas('acao_recomendada', payload.acao_recomendada);
            setIfHas('confianca', payload.confianca);
            setIfHas('timestamp_analise', payload.timestamp_analise || new Date().toISOString());
            // Atualiza quaisquer outros campos do payload (ex.: sla_min), criando colunas se preciso
            setAllPayloadFields_(sheet, sheetRow, payload, EXCLUDE.concat(HEADER));

            return _out({ sucesso: true, mensagem: 'UPSERT atualizado', uid }, 200);
        }

        // Formato/ação desconhecido(a) → erro explícito
        return _out({ sucesso: false, erro: 'Formato/ação não reconhecido' }, 400);

    } catch (err) {
        Logger.log('Erro doPost: %s', err && err.stack ? err.stack : err);
        return _out({ sucesso: false, erro: String(err) }, 500);

    } finally {
        // Libera o mutex sempre (sucesso ou erro) para não bloquear requisições futuras
        lock.releaseLock();
    }
}

/**
 * ensureSheetAndHeader_()
 * - Cria/obtém a aba NOME_ABA
 * - Valida o cabeçalho: se diferente do HEADER canônico, limpa e reescreve
 * Benefícios:
 * - “Fonte única de verdade” para a estrutura da planilha
 * - Auto-reparo contra edições manuais ou cabeçalho antigo (curto)
 * - Reduz repetição e risco de divergência
 */
function ensureSheetAndHeader_() {

    if (!SHEET_ID) {
        throw new Error('SHEET_ID ausente nas Script Properties. Defina o ID da planilha antes de usar o Web App.');
    }

    const ss = SpreadsheetApp.openById(SHEET_ID);
    let sheet = ss.getSheetByName(NOME_ABA);
    if (!sheet) sheet = ss.insertSheet(NOME_ABA);

    // Lê a primeira linha com o tamanho exato do HEADER canônico
    // const firstRow = sheet.getRange(1, 1, 1, HEADER.length).getValues()[0];
    // Lê a primeira linha com o tamanho real da planilha (preserva colunas extras)
    const firstRow = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), HEADER.length)).getValues()[0];



    // Validação objetiva: mesmo comprimento e mesma primeira coluna
    // const ok = firstRow && firstRow.length === HEADER.length && firstRow[0] === HEADER[0];
    // Validação mais flexível: só exige que a primeira coluna seja 'uid'
    const ok = firstRow && firstRow[0] === HEADER[0];

    if (!ok) {
        // Reescreve SOMENTE a linha 1 com o cabeçalho canônico (sem apagar dados)
        sheet.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
        // Se houver colunas excedentes à direita, limpa só o conteúdo dessas células da linha 1
        const lastCol = sheet.getLastColumn();
        if (lastCol > HEADER.length) {
            sheet.getRange(1, HEADER.length + 1, 1, lastCol - HEADER.length).clearContent();
        }
        // Importante: não limpamos colunas extras; isso permite criação dinâmica (ex.: sla_min)

    }

    return { sheet };
}

/**
+ * Cria a coluna no cabeçalho se ainda não existir.
+ * Retorna o índice 1-based da coluna.
+ */
function ensureColumnExists_(sheet, columnName) {
    const lastCol = sheet.getLastColumn();
    const header = sheet.getRange(1, 1, 1, Math.max(1, lastCol)).getValues()[0];
    const idx = header.indexOf(columnName);
    if (idx !== -1) return idx + 1; // 1-based
    const nextCol = (lastCol || HEADER.length) + 1;
    sheet.getRange(1, nextCol).setValue(columnName);
    return nextCol;
}

/**
 * Define um campo de forma "flexível":
 * - se o valor vier vazio/undefined/null -> não faz nada
 * - se a coluna não existir -> cria automaticamente à direita
 * - escreve o valor na linha indicada
 */
function setFlexibleField_(sheet, sheetRow, field, value) {
    if (value === undefined || value === null || value === '') return;
    const col = ensureColumnExists_(sheet, field);
    sheet.getRange(sheetRow, col).setValue(value);
}

/**
 * Atualiza todos os campos do payload (exceto chaves de controle),
 * criando colunas automaticamente quando necessário.
 */
function setAllPayloadFields_(sheet, sheetRow, payload, excludeKeys) {
    const skip = new Set(excludeKeys || []);
    Object.keys(payload || {}).forEach(function (k) {
        if (skip.has(k)) return;
        const v = payload[k];
        if (v === undefined || v === null || v === '') return;
        setFlexibleField_(sheet, sheetRow, k, v);
    });
}


/**
 * inferLegacyAction_(payload)
 * - Decide a ação a partir do payload, mantendo compatibilidade com formatos legados:
 *   • payload.values → trata como "append"
 *   • payload.acao === 'inserir' → trata como "append"
 *   • payload.action → usa o que vier (append/updateAnalysis)
 *   • fallback padrão → "append"
 */
function inferLegacyAction_(p) {
    if (Array.isArray(p.values) && Array.isArray(p.values[0])) return 'append';
    if (p.acao === 'inserir') return 'append';
    return p.action || 'append';
}

/**
 * buildAppendRow_(payload)
 * - Converte qualquer payload (novo/legado) em uma linha alinhada ao HEADER canônico
 * - Deixa colunas de análise vazias para posterior "updateAnalysis" (UPSERT por uid)
 */
function buildAppendRow_(p) {
    // --- Novo formato preferencial (com uid/chat_id/msg_id/mensagem...) ---
    if (p.uid || p.chat_id || p.msg_id || p.mensagem) {
        return [
            p.uid || '',
            p.chat_id || '',
            p.msg_id || '',
            p.timestamp_msg || '',
            p.remetente || '',
            p.mensagem || '',
            p.status || 'pendente',
            '', '', '', '', '', '', '', '' // colunas de análise ficam vazias (preenchidas no updateAnalysis)
        ];
    }

    // --- Legado A: values[[timestamp, nomeContato, nomeGrupo, mensagem, status]] ---
    if (Array.isArray(p.values) && Array.isArray(p.values[0])) {
        const r = p.values[0].slice();           // cópia defensiva
        while (r.length < 5) r.push('');         // garante pelo menos 5 campos
        const mensagem = r[3] || '';
        const status = r[4] || 'Processado';
        return [
            '', '', '',                             // uid, chat_id, msg_id inexistentes no legado
            r[0] || '',                             // timestamp_msg
            r[1] || '',                             // remetente (nomeContato)
            mensagem,                               // mensagem
            status,                                 // status
            '', '', '', '', '', '', '', ''          // colunas de análise vazias
        ];
    }

    // --- Legado B: acao='inserir' com campos soltos ---
    if (p.acao === 'inserir') {
        const ts = p.timestamp || new Date().toLocaleString('pt-BR');
        const remetente = p.nomeContato || p.nomeGrupo || '';
        return [
            '', '', '',                             // uid, chat_id, msg_id ausentes
            ts,                                     // timestamp_msg
            remetente,                              // remetente
            p.mensagem || '',                       // mensagem
            'Processado',                           // status compatível com legado
            '', '', '', '', '', '', '', ''          // colunas de análise vazias
        ];
    }

    // --- Fallback seguro: registra linha mínima "pendente" para observabilidade ---
    return ['', '', '', '', '', '', 'pendente', '', '', '', '', '', '', '', ''];
}

/**
 * getAnaliseConfig_()
 * Lê a aba 'Config' (A:B) e retorna JSON com os critérios de triagem/análise.
 * Espera chaves:
 *   PALAVRAS_CHAVE   -> "procurando;alguém que;..."
 *   THRESHOLD_ALTO   -> "0.85"
 *   THRESHOLD_MEDIO  -> "0.60"
 *   PRESET_ALTO      -> "contatar_em_10_min|10"
 *   PRESET_MEDIO     -> "responder_hoje|240"
 *   PRESET_BAIXO     -> "revisar_semana|1440"
 *   ACAO_PADRAO      -> "avaliar"
 *   ALLOWED_LEVELS   -> "alto;medio;baixo"
 */
function getAnaliseConfig_() {
    if (!SHEET_ID) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'SHEET_ID ausente nas Script Properties' }))
            .setMimeType(ContentService.MimeType.JSON);
    }

    var ss = SpreadsheetApp.openById(SHEET_ID);
    var sh = ss.getSheetByName('Config');
    if (!sh) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Aba 'Config' não encontrada" }))
            .setMimeType(ContentService.MimeType.JSON);
    }

    // Lê A:B (chave/valor) até a última linha preenchida
    var rng = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
    var conf = {};
    rng.forEach(function (row) {
        var k = (row[0] || '').toString().trim();
        var v = (row[1] || '').toString().trim();
        if (k) conf[k] = v;
    });

    // Helpers locais de parsing
    function parseFloatSafe(s, d) { var n = parseFloat(s); return isNaN(n) ? d : n; }
    function splitSemi(s) { return (s || '').split(';').map(function (x) { return x.trim(); }).filter(String); }
    function splitPreset(s) {
        // formato "acao|minutos"
        var p = (s || '').split('|');
        var ac = (p[0] || '').trim() || 'avaliar';
        var sla = parseInt((p[1] || '').trim(), 10);
        if (isNaN(sla)) sla = null;
        return { acao: ac, sla_min: sla };
    }

    var palavras = splitSemi(conf['PALAVRAS_CHAVE']);
    var allowedLevels = splitSemi(conf['ALLOWED_LEVELS']);
    var thAlto = parseFloatSafe(conf['THRESHOLD_ALTO'], 0.85);
    var thMedio = parseFloatSafe(conf['THRESHOLD_MEDIO'], 0.60);
    var presetAlto = splitPreset(conf['PRESET_ALTO']);
    var presetMedio = splitPreset(conf['PRESET_MEDIO']);
    var presetBaixo = splitPreset(conf['PRESET_BAIXO']);
    var acaoPadrao = (conf['ACAO_PADRAO'] || 'avaliar').trim();

    var payload = {
        ok: true,
        palavrasChave: palavras,
        thresholds: { alto: thAlto, medio: thMedio },
        actionPresets: { alto: presetAlto, medio: presetMedio, baixo: presetBaixo },
        allowedLevels: allowedLevels.length ? allowedLevels : ['alto', 'medio', 'baixo'],
        acaoPadrao: acaoPadrao
    };

    return ContentService.createTextOutput(JSON.stringify(payload))
        .setMimeType(ContentService.MimeType.JSON);
}


/**
 * _out helper — resposta JSON.
 * (Código HTTP não é aplicado diretamente no Apps Script; incluímos só por semântica)
 */
function _out(obj, _code) {
    return ContentService
        .createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
}
