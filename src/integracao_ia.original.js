const axios = require('axios');

// ===== CONFIGURAR QUAL MÉTODO USAR =====
// Opções: 'ollama', 'huggingface', 'groq'
const METODO_ANALISE = process.env.METODO_ANALISE || 'groq';

// ===== OPÇÃO 1: OLLAMA (Melhor - Local, Sem Custo) =====
// Requer: Ollama instalado localmente
// Download: https://ollama.ai
// Comando: ollama pull mistral (ou outro modelo)

async function analisarComOllama(mensagem) {
    try {
        console.log('🤖 Analisando com Ollama (Local)...');

        const prompt = `Você é um analista de oportunidades de negócio. Analise a seguinte mensagem e indique:
1. Se é uma oportunidade real de negócio (Sim/Não)
2. O tipo de serviço procurado
3. Urgência (Alta/Média/Baixa)
4. Recomendação de ação

Mensagem: "${mensagem}"

Responda de forma concisa e estruturada.`;

        const resposta = await axios.post(
            'http://localhost:11434/api/generate',
            {
                model: 'mistral', // ou 'neural-chat', 'orca-mini'
                prompt: prompt,
                stream: false,
            },
            {
                timeout: 30000,
            }
        );

        const analise = resposta.data.response;
        console.log('✅ Análise Ollama concluída');
        return analise;
    } catch (erro) {
        console.error('❌ Erro Ollama:', erro.message);
        console.log('💡 Dica: Certifique-se que Ollama está rodando (ollama serve)');
        throw erro;
    }
}

// ===== OPÇÃO 2: HUGGING FACE (Gratuito, Online) =====
// Requer: Token gratuito do Hugging Face
// Link: https://huggingface.co/settings/tokens
// Modelos recomendados: mistral-7b, zephyr-7b

async function analisarComHuggingFace(mensagem) {
    try {
        console.log('🤗 Analisando com Hugging Face...');

        const prompt = `Analise esta oportunidade de negócio:
"${mensagem}"

Responda com:
1. Oportunidade real? (Sim/Não)
2. Tipo de serviço
3. Urgência (Alta/Média/Baixa)
4. Ação recomendada`;

        const resposta = await axios.post(
            'https://api-inference.huggingface.co/models/mistralai/Mistral-7B-Instruct-v0.1',
            {
                inputs: prompt,
                parameters: {
                    max_length: 512,
                    temperature: 0.7,
                },
            },
            {
                headers: {
                    Authorization: `Bearer ${process.env.HUGGINGFACE_API_KEY}`,
                },
                timeout: 30000,
            }
        );

        const analise = resposta.data[0]?.generated_text || 'Análise indisponível';
        console.log('✅ Análise Hugging Face concluída');
        return analise;
    } catch (erro) {
        console.error('❌ Erro Hugging Face:', erro.message);
        throw erro;
    }
}

// ===== OPÇÃO 3: GROQ (Muito Rápido, Gratuito) =====
// Requer: API Key gratuita (sem limite ainda em beta)
// Link: https://console.groq.com
// Velocidade: Extremamente rápido (melhor que OpenAI)

async function analisarComGroq(mensagem) {
    try {
        console.log('⚡ Analisando com Groq ...');

        const resposta = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                model: 'llama-3.1-8b-instant', // 🚀 MODELO ATUALIZADO (estável e leve)
                //  model: 'llama-3.1-8b-instant',

                messages: [
                    {
                        role: 'system',
                        content: `Você é um analista de oportunidades de negócio. Analise a seguinte mensagem e indique:
1. Se é uma oportunidade real de negócio (Sim/Não)
2. O tipo de serviço procurado
3. Urgência (Alta/Média/Baixa)
4. Recomendação de ação

Seja conciso e direto.`,
                    },
                    {
                        role: 'user',
                        content: mensagem,
                    },
                ],
                temperature: 0.2,
                max_tokens: 400,
                stream: false
            },
            {
                headers: {
                    Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
                    'Content-Type': 'application/json',
                },
                // ⏱️ Timeout um pouco maior para redes mais lentas
                timeout: 20000,
            }
        );

        const analise = resposta.data.choices[0].message.content;
        console.log('✅ Análise Groq concluída (⚡ Ultra rápido!)');
        return analise;

    } catch (erro) {

        // ===== DEBUG GROQ 400 =====
        const status = erro?.response?.status;
        const data = erro?.response?.data;

        console.error('❌ Erro Groq:', status || erro.message);
        if (data) {
            console.error('🧾 Corpo do erro Groq:', JSON.stringify(data, null, 2));
        }
        throw erro;
    }

}

// ===== OPÇÃO 4: LM STUDIO (Como Ollama, mas com UI) =====
// Download: https://lmstudio.ai/
// Mais fácil de usar que Ollama

async function analisarComLMStudio(mensagem) {
    try {
        console.log('🎓 Analisando com LM Studio...');

        const prompt = `Analise se esta mensagem representa uma oportunidade de negócio:
"${mensagem}"

Indique:
1. Oportunidade real? (Sim/Não)
2. Tipo de serviço
3. Urgência (Alta/Média/Baixa)
4. Recomendação de ação`;

        const resposta = await axios.post(
            'http://localhost:1234/v1/chat/completions',
            {
                messages: [
                    {
                        role: 'user',
                        content: prompt,
                    },
                ],
                temperature: 0.7,
                max_tokens: 500,
            },
            {
                timeout: 30000,
            }
        );

        const analise = resposta.data.choices[0].message.content;
        console.log('✅ Análise LM Studio concluída');
        return analise;
    } catch (erro) {
        console.error('❌ Erro LM Studio:', erro.message);
        throw erro;
    }
}

// ===== FUNÇÃO PRINCIPAL (ROTEADOR) =====
async function analisarMensagem(mensagem) {
    switch (METODO_ANALISE.toLowerCase()) {
        case 'ollama':
            return await analisarComOllama(mensagem);
        case 'huggingface':
            return await analisarComHuggingFace(mensagem);
        case 'groq':
            return await analisarComGroq(mensagem);
        case 'lmstudio':
            return await analisarComLMStudio(mensagem);
        default:
            throw new Error(
                `Método desconhecido: ${METODO_ANALISE}. Use: ollama, huggingface, groq ou lmstudio`
            );
    }
}

// ===== USAR ASSIM NO SEU CÓDIGO PRINCIPAL =====
// Substitua a função analisarComChatGPT por:
// const analiseGPT = await analisarMensagem(mensagem);

module.exports = {
    analisarMensagem,
    analisarComOllama,
    analisarComHuggingFace,
    analisarComGroq,
    analisarComLMStudio,
};