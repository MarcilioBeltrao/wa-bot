<!-- ARQUIVO: docs/GOOGLE_CLOUD_SETUP.md -->
# Google Cloud — Credenciais para Google Sheets (Service Account)

> **Importante:** Nosso projeto centraliza credenciais no arquivo `.env`.  
> Alternativamente, você pode exportar as variáveis no ambiente do Windows (PowerShell) com os comandos 1-linha abaixo.

---

## 0) Você está no lugar certo?
Se você está vendo **“Advanced Google Services”** (lista com *Gmail API, Drive API, People API…*), você está no **Google Apps Script**, não no **Google Cloud Console**.  
Abra o **Google Cloud Console** em:  
https://console.cloud.google.com/

---

## 1) Criar/Selecionar Projeto no Google Cloud
- Acesse: https://console.cloud.google.com/
- No topo à esquerda, clique no seletor de projeto e **crie ou selecione** seu projeto (ex.: `n8n-whatsapp-bot`).

---

## 2) Ativar a Google Sheets API
- Menu hambúrguer (☰) → **APIs e serviços** → **Biblioteca**  
  URL direta: https://console.cloud.google.com/apis/library
- Busque **Google Sheets API** → **Ativar**.

---

## 3) Criar a Service Account + Chave JSON
- Menu hambúrguer (☰) → **IAM e administrador** → **Contas de serviço**  
  URL direta: https://console.cloud.google.com/iam-admin/serviceaccounts
- **Criar conta de serviço** → Nome (ex.: `n8n-whatsapp-bot-sa`) → **Concluir** (papel *básico/sem privilégios extras* é suficiente, pois o escopo de planilha é concedido na API).
- Na lista, clique na conta criada → **Chaves** → **Adicionar chave** → **Criar nova chave** → Tipo **JSON** → **Criar**.  
  Um arquivo como `n8n-whatsapp-bot-sa.json` será baixado.

> Você usará:  
> - `client_email` → `GOOGLE_SERVICE_EMAIL`  
> - `private_key` → `GOOGLE_SERVICE_KEY` (ou em base64 via `GOOGLE_SERVICE_KEY_BASE64`)

---

## 4) Compartilhar a Planilha com a Service Account
- Abra a planilha do Google Sheets que o bot deve usar.  
- Clique em **Compartilhar** e adicione o **client_email** (ex.: `bot-sa@seu-proj.iam.gserviceaccount.com`) como **Editor**.

---

## 5) Definir variáveis no `.env` (recomendado)
Exemplo de `.env`:
GOOGLE_SHEETS_ID=1AbCdEfG... # ID da planilha Oportunidades_Whatspp
GOOGLE_SERVICE_EMAIL=bot-sa@seu-proj.iam.gserviceaccount.com

GOOGLE_SERVICE_KEY="-----BEGIN PRIVATE KEY-----\nMIIE...==\n-----END PRIVATE KEY-----\n"
CONFIG_TAB_NAME=Configuracao

> Observação: No Windows, as quebras `\n` podem ser literais. Nosso código converte `\\n` em quebras reais automaticamente.

---

## 6) Alternativa: carregar variáveis no Windows (PowerShell) em 1 linha
> Substitua `C:\caminho\chave.json` pelo caminho do seu arquivo baixado.

### 6.1 Carregar como texto (GOOGLE_SERVICE_KEY)
```powershell
powershell -NoProfile -Command "$j=Get-Content 'C:\caminho\chave.json' -Raw | ConvertFrom-Json; $k=$j.private_key -replace \"`r`n\",\"`n\"; [Environment]::SetEnvironmentVariable('GOOGLE_SERVICE_EMAIL',$j.client_email,'User'); [Environment]::SetEnvironmentVariable('GOOGLE_SERVICE_KEY',$k,'User'); [Environment]::SetEnvironmentVariable('GOOGLE_SHEETS_ID','SEU_SHEET_ID','User'); [Environment]::SetEnvironmentVariable('CONFIG_TAB_NAME','Configuracao','User'); Write-Host 'Variáveis definidas (escopo User). Abra um novo terminal para herdar.'"
