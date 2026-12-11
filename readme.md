# Portal Cativo Wi-Fi 24h — Campismo

Sistema de portal cativo para venda e controle de acesso Wi-Fi por **24 horas** em campismo, integrando **Node.js (Express)**, **SQLite (`better-sqlite3`)**, **Mercado Pago (Pix e Checkout)**, **ngrok** e **MikroTik RouterOS** (via API e *Address Lists*).

## Sumário

1. [Visão Geral do Funcionamento](#visão-geral-do-funcionamento)
2. [Arquitetura de Rede](#arquitetura-de-rede)
3. [Estrutura do Projeto](#estrutura-do-projeto)
4. [Como Criar e Configurar o `.env`](#como-criar-e-configurar-o-env)
5. [Instalação e Execução](#instalação-e-execução)
6. [Operação Contínua com PM2](#operação-contínua-com-pm2)
7. [Configuração do MikroTik (Hotspot + Address Lists + API)](#configuração-do-mikrotik-hotspot--address-lists--api)
8. [Segurança e Boas Práticas Operacionais](#segurança-e-boas-práticas-operacionais)

## Visão Geral do Funcionamento

1. **Interceptação e Redirecionamento:** o hóspede conecta à rede Wi-Fi dos visitantes (`10.20.0.0/22`) e o MikroTik Hotspot intercepta o primeiro acesso, abrindo a janela do portal cativo e redirecionando para a aplicação (`http://IP_DO_SERVIDOR:3000`).
2. **Cadastro ou Login:**
   * **Novo usuário:** informa nome completo, e-mail, WhatsApp/telefone, senha e confirmação de senha (`POST /api/criar-pedido`).
   * **Usuário já cadastrado:** entra com e-mail e senha (`POST /api/login-cadastro`) para verificar se há passe de 24h ativo. Se não houver passe ativo ou estiver vencido, é exibido o botão **Gerar novo pagamento (24h)** (`POST /api/renovar-passe`).
3. **Pagamento via Mercado Pago:**
   * Gera cobrança **Pix** (QR Code e código copia e cola) e permite gerar link de pagamento para **cartão ou carteira digital** (*Preference*).
   * A aprovação é acompanhada em tempo real pela tela de pagamento e também recebida via **Webhook** (`POST /api/webhook/mercadopago`).
4. **Liberação de 24h no MikroTik:**
   * Quando o pagamento é confirmado, o IP do dispositivo é incluído na *Address List* `liberado-24h` no MikroTik com `timeout` de `1d` (`24h`).
   * Ao término das 24 horas, o próprio MikroTik remove o IP da lista automaticamente.
   * Se o cliente acessar de outro IP dentro da validade do passe, o sistema libera o novo IP pelo tempo restante.

## Arquitetura de Rede

* **Rede dos hóspedes (Hotspot / VLAN):** `10.20.0.0/22`
* **Rede administrativa / servidor do portal:** `10.30.0.0/24` (ex.: servidor com IP fixo `10.30.0.10`, porta `3000`)
* **Roteamento:** o MikroTik deve rotear o tráfego entre `10.20.0.0/22` e `10.30.0.0/24` sem aplicar *masquerade* no tráfego interno de forma a mascarar o IP real do hóspede.

## Estrutura do Projeto

```text
portal-wifi/
├── .env.example
├── .gitignore
├── campismo.db          # Banco SQLite criado automaticamente na execução
├── nodemon.json
├── package.json
└── src/
    ├── app.js           # Servidor Express, rotas da API, Mercado Pago e ngrok
    ├── db.js            # Conexão e criação/migração das tabelas SQLite
    ├── mikrotik.js      # Integração via API RouterOS (Address Lists)
    └── public/
        ├── index.html     # Tela de cadastro, login e renovação de passe
        ├── pagamento.html # Tela de Pix (QR Code / copia e cola) e checkout
        ├── liberado.html  # Tela de confirmação de acesso liberado
        └── styles.css     # Estilos da interface
```

## Como Criar e Configurar o `.env`

O arquivo `.env` guarda as credenciais e parâmetros do ambiente e **não deve ser versionado no Git nem compartilhado**.

### Passo 1: Criar o arquivo a partir do `.env.example`

No terminal, dentro da pasta raiz do projeto:

* **Windows (PowerShell ou Prompt de Comando):**
  ```bat
  copy .env.example .env
  ```
* **Linux / macOS / Raspberry Pi:**
  ```bash
  cp .env.example .env
  ```

*(Caso não exista um `.env.example` na pasta, crie manualmente um arquivo chamado `.env` na raiz do projeto).*

### Passo 2: Preencher as variáveis do `.env`

Abra o arquivo `.env` em um editor de texto e configure conforme o seu ambiente:

```env
# Porta HTTP local da aplicação
PORT=3000

# Valor do passe de 24 horas em reais
VALOR_PASSE_24H=15.00

# Mercado Pago
MP_ACCESS_TOKEN=APP_USR-seu-token-do-mercado-pago
MP_SANDBOX=false

# Túnel público (ngrok) para receber o webhook do Mercado Pago
NGROK_AUTHTOKEN=seu_authtoken_do_ngrok
NGROK_DOMAIN=seu-dominio-estatico.ngrok-free.app
PUBLIC_BASE_URL=

# MikroTik RouterOS
MIKROTIK_MOCK=false
MIKROTIK_HOST=10.30.0.1
MIKROTIK_PORT=8728
MIKROTIK_USER=admin
MIKROTIK_PASSWORD=sua_senha_do_mikrotik
LISTA_LOGIN_TEMP=login-temp
LISTA_LIBERADO_24H=liberado-24h
```

### Detalhes importantes sobre cada variável

* `PORT`: porta em que o Express escuta localmente (padrão `3000`).
* `VALOR_PASSE_24H`: valor numérico cobrado por passe (ex.: `15.00`).
* `MP_ACCESS_TOKEN`: token de acesso da aplicação no Mercado Pago. Use `false` em `MP_SANDBOX` para cobranças reais em produção.
* `NGROK_AUTHTOKEN` e `NGROK_DOMAIN`: necessários para expor o webhook HTTPS (`https://.../api/webhook/mercadopago`) ao Mercado Pago. A aplicação pode atualizar `PUBLIC_BASE_URL` no `.env` quando o túnel subir. Evite manter o mesmo `NGROK_DOMAIN` ativo em duas máquinas simultaneamente.
* `MIKROTIK_MOCK`: use `true` apenas em testes sem o roteador; em operação real, deixe `false`.
* `MIKROTIK_HOST`: IP do MikroTik acessível pelo servidor (ex.: `10.30.0.1`).
* `LISTA_LIBERADO_24H`: nome da *Address List* usada para liberar os clientes (padrão `liberado-24h`).

## Instalação e Execução

1. **Instalar as dependências:**
   ```bash
   npm install
   ```
2. **Rodar em modo de desenvolvimento (reinicia ao alterar código):**
   ```bash
   npm run dev
   ```
3. **Rodar em modo de produção simples:**
   ```bash
   npm start
   ```

## Operação Contínua com PM2

Para manter o portal rodando em segundo plano e reiniciar automaticamente em caso de falha:

```bash
pm2 start src/app.js --name portal-wifi
pm2 status
pm2 logs portal-wifi
```

Para salvar a lista de processos e configurar inicialização automática no boot:

```bash
pm2 save
pm2 startup
```

*(No Windows, caso utilize inicialização no boot do sistema, configure o serviço/tarefa correspondente para que o processo suba automaticamente).*

## Configuração do MikroTik (Hotspot + Address Lists + API)

1. **Hotspot na rede dos hóspedes (`10.20.0.0/22`):**
   * Configure o Hotspot na interface/VLAN dos clientes (`10.20.0.1/22`) com `Select Certificate: none` para evitar bloqueios de certificado no pop-up do celular.
   * Configure o `login.html` da pasta `hotspot` em **Files** para redirecionar o hóspede para o portal (`http://10.30.0.10:3000/?ip=$(ip)&mac=$(mac)`).
2. **Walled Garden (antes do pagamento):**
   * Adicione o IP do servidor do portal (ex.: `10.30.0.10`) em **IP → Hotspot → Walled Garden IP List** (`Action: accept`).
   * Libere em **IP → Hotspot → Walled Garden** os domínios necessários para o Mercado Pago e o túnel (`*mercadopago.com*`, `*mercadolibre.com*`, `*mlstatic.com*` e o domínio do ngrok).
3. **Liberação por Address List (`liberado-24h`):**
   * Garanta no firewall (`IP → Firewall → Filter`, no `forward`, antes das regras de bloqueio do Hotspot) que IPs na *Address List* `liberado-24h` tenham passagem liberada.
4. **API do RouterOS (`8728`):**
   * Em **IP → Services**, habilite `api` na porta `8728` e restrinja `Available From` ao IP do servidor (ex.: `10.30.0.10`).

## Segurança e Boas Práticas Operacionais

* **Proteção do `.env` e do `campismo.db`:** mantenha o arquivo `.env` com credenciais reais protegido e faça backups periódicos do `campismo.db` fora da máquina de operação.
* **Ambiente isolado:** o servidor fica na rede `10.30.0.0/24` separado da rede de hóspedes (`10.20.0.0/22`). Em um computador compartilhado na recepção, evite atalhos expostos para os arquivos sensíveis e bloqueie a tela ao se ausentar — ou utilize um **Raspberry Pi** dedicado ligado na rede cabeada para maior isolamento e disponibilidade 24/7.
* **Validação de pagamentos:** as senhas são armazenadas com `scrypt` + *salt* aleatório, e a confirmação de pagamento valida diretamente na API do Mercado Pago.