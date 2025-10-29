// listar_modelos_groq.js
require('dotenv').config();
const axios = require('axios');

(async () => {
    const url = 'https://api.groq.com/openai/v1/models';
    const headers = {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
    };
    const { data } = await axios.get(url, { headers });
    console.log(JSON.stringify(data, null, 2));
})();