# WA Bot — Automação WhatsApp

Ambiente de produção (VPS) com pipeline para desenvolvimento (local).

## Estrutura
- src/ — código-fonte
- uth/, sessions/ — sessões WA **(ignoradas pelo Git)**
- .env, *.key — segredos **(ignorados pelo Git)**

## Fluxo Git recomendado
1. Desenvolver localmente → commit/push → branch dev ou main
2. VPS atualiza via git pull (deploy simples)

## Comandos úteis
- Reset sessão WA: 
ode bot.js --reset-auth
- Teste webhook (PowerShell):
  iwr -Method Post -Uri " http://localhost:3001/webhook\ -ContentType \application/json\ -Body " -encodedCommand XABcAFwAIgBtAGUAbgBzAGEAZwBlAG0AXABcAFwAIgA6AFwAXABcACIAdABlAHMAdABlAFwAXABcACIA \

> Nunca commitar .env, chaves privadas, uth/ e sessions/.
