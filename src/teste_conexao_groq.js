//teste_conexao_groq.js
const https = require('https');

https.get('https://api.groq.com', res => {
    console.log('✅ Status:', res.statusCode);
}).on('error', err => {
    console.error('❌ Erro de rede:', err.message);
});