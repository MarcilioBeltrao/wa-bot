/**
 * Carregador inteligente de variáveis de ambiente
 * ----------------------------------------------------
 * - Detecta automaticamente o ambiente (dev/prod)
 * - Carrega o arquivo correto (.env_dev ou .env)
 * - Exporta todas as variáveis de forma global (process.env)
 * - Evita precisar reimportar variáveis em cada arquivo
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

function loadEnvironment() {
    const nodeEnv = process.env.NODE_ENV || 'development';

    // Escolhe o arquivo certo baseado no ambiente
    const envFile =
        nodeEnv === 'production'
            ? path.join(__dirname, '../.env')
            : path.join(__dirname, '../.env_dev');

    if (fs.existsSync(envFile)) {
        dotenv.config({ path: envFile });
        console.log(`✅ [envLoader] Variáveis carregadas de ${envFile}`);
    } else {
        console.warn(`⚠️ [envLoader] Arquivo não encontrado: ${envFile}`);
    }
}

// Carrega o ambiente automaticamente
loadEnvironment();

// Exporta todas as variáveis do .env (já disponíveis globalmente)
module.exports = { ...process.env };
