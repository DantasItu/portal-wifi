require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { MercadoPagoConfig, Payment, Preference } = require("mercadopago");
const db = require("./db");
const { liberar24Horas, removerAddressList, LISTA_24H } = require("./mikrotik");

let ngrok = null;
try {
  ngrok = require("@ngrok/ngrok");
} catch {
  // Opcional caso rode o ngrok externamente
}

const app = express();
app.set("trust proxy", true);
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/pagamento", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "pagamento.html"));
});

app.get("/liberado", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "liberado.html"));
});

const mpToken = process.env.MP_ACCESS_TOKEN
  ? String(process.env.MP_ACCESS_TOKEN).trim()
  : "";
const mpClient = mpToken
  ? new MercadoPagoConfig({ accessToken: mpToken })
  : null;
const mpPayment = mpClient ? new Payment(mpClient) : null;
const mpPreference = mpClient ? new Preference(mpClient) : null;

function atualizarEnvPublicBaseUrl(novaUrl) {
  if (!novaUrl) return;
  const urlLimpa = String(novaUrl).trim().replace(/\/$/, "");
  const envPath = path.resolve(process.cwd(), ".env");
  let conteudo = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";

  const novaLinha = `PUBLIC_BASE_URL=${urlLimpa}`;
  const regex = /^PUBLIC_BASE_URL=.*$/m;
  const atual = conteudo.match(regex)?.[0];

  process.env.PUBLIC_BASE_URL = urlLimpa;

  if (atual === novaLinha) {
    return;
  }

  if (regex.test(conteudo)) {
    conteudo = conteudo.replace(regex, novaLinha);
  } else {
    conteudo = `${conteudo.trimEnd()}\n${novaLinha}\n`;
  }

  fs.writeFileSync(envPath, conteudo, "utf8");
  console.log("Arquivo .env atualizado com:", novaLinha);
}

function normalizarDominioNgrok(valor) {
  if (!valor) return "";
  return String(valor)
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
}

function obterBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) {
    return String(process.env.PUBLIC_BASE_URL).trim().replace(/\/$/, "");
  }
  const dominio = normalizarDominioNgrok(process.env.NGROK_DOMAIN);
  if (dominio) {
    return `https://${dominio}`;
  }
  return `${req.protocol}://${req.get("host")}`.replace(/\/$/, "");
}

function normalizarIp(valor) {
  if (!valor) return "";
  let ip = String(valor).trim();
  if (ip.startsWith("::ffff:")) {
    ip = ip.replace("::ffff:", "");
  }
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) {
    ip = ip.split(":")[0];
  }
  return ip;
}

function ipValido(ip) {
  const ipv4Regex =
    /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  const ipv6Regex = /^[0-9a-fA-F:]+$/;
  return ipv4Regex.test(ip) || (ip.includes(":") && ipv6Regex.test(ip));
}

function obterIpCliente(req) {
  const candidatos = [
    req.headers["cf-connecting-ip"],
    req.headers["x-real-ip"],
    req.headers["x-forwarded-for"]
      ? String(req.headers["x-forwarded-for"]).split(",")[0]
      : "",
    req.socket?.remoteAddress,
  ];

  for (const bruto of candidatos) {
    const limpo = normalizarIp(bruto);
    if (ipValido(limpo)) {
      return limpo === "::1" ? "127.0.0.1" : limpo;
    }
  }

  return "0.0.0.0";
}

function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivado = crypto.scryptSync(senha, salt, 64).toString("hex");
  return `${salt}:${derivado}`;
}

function verificarSenha(senha, hashSalvo) {
  if (!senha || !hashSalvo || !hashSalvo.includes(":")) return false;
  const [salt, originalHex] = hashSalvo.split(":");
  const derivadoBuf = crypto.scryptSync(senha, salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (derivadoBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivadoBuf, originalBuf);
}

function parseSqliteUtcMs(dataStr) {
  if (!dataStr) return NaN;
  const iso = String(dataStr).trim().replace(" ", "T");
  return new Date(iso.endsWith("Z") ? iso : `${iso}Z`).getTime();
}

async function gerarPedidoPagamentoParaCliente(cliente, ip, req) {
  const valor = Number(process.env.VALOR_PASSE_24H || 15.0);

  db.raw
    .prepare(
      `
      DELETE FROM pagamentos
      WHERE cliente_id = ? AND status = 'pendente'
    `,
    )
    .run(cliente.id);

  const referencia = `PED-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

  const infoPag = db.raw
    .prepare(
      `
      INSERT INTO pagamentos (cliente_id, ip_cliente, valor, status, referencia_externa)
      VALUES (?, ?, ?, 'pendente', ?)
    `,
    )
    .run(cliente.id, ip, valor, referencia);

  let pixData = null;
  let erroMpPix = null;
  const baseUrl = obterBaseUrl(req);
  const webhookUrl = `${baseUrl}/api/webhook/mercadopago`;

  if (mpPayment) {
    try {
      const nomeLimpo = String(cliente.nome || "Cliente Campismo").trim();
      const partesNome = nomeLimpo.split(" ");
      const firstName = partesNome[0] || "Cliente";
      const lastName = partesNome.slice(1).join(" ") || "Campismo";

      const bodyPix = {
        transaction_amount: valor,
        description: `Passe Wi-Fi 24h - ${referencia}`,
        payment_method_id: "pix",
        external_reference: referencia,
        payer: {
          email: cliente.email,
          first_name: firstName,
          last_name: lastName,
        },
      };

      if (webhookUrl.startsWith("https://")) {
        bodyPix.notification_url = webhookUrl;
      }

      const criado = await mpPayment.create({
        body: bodyPix,
        requestOptions: { idempotencyKey: referencia },
      });

      const tx = criado?.point_of_interaction?.transaction_data;
      if (tx) {
        pixData = {
          mp_payment_id: criado.id,
          qr_code: tx.qr_code || "",
          qr_code_base64: tx.qr_code_base64 || "",
          ticket_url: tx.ticket_url || "",
        };
      }
    } catch (mpErr) {
      erroMpPix = mpErr?.message || "Falha ao gerar Pix no Mercado Pago.";
      console.error("Erro SDK Pix Mercado Pago:", mpErr);
    }
  }

  return {
    ok: true,
    ja_ativo: false,
    pedido_id: infoPag.lastInsertRowid,
    referencia,
    ip,
    valor,
    nome: cliente.nome,
    email: cliente.email,
    status: "pendente",
    pix: pixData,
    aviso_mp: erroMpPix,
  };
}

async function confirmarPagamentoELiberar(referencia) {
  const pedido = db.raw
    .prepare("SELECT * FROM pagamentos WHERE referencia_externa = ?")
    .get(referencia);

  if (!pedido) {
    return { ok: false, statusHttp: 404, erro: "Pedido não encontrado." };
  }

  if (pedido.status === "pago") {
    return {
      ok: true,
      jaProcessado: true,
      ip: pedido.ip_cliente,
      expira_em: pedido.expira_em,
      mensagem: "Pedido já havia sido processado.",
    };
  }

  await liberar24Horas(pedido.ip_cliente, "1d");

  db.raw
    .prepare(
      `
      UPDATE pagamentos
      SET status = 'pago',
          ip_ativo = ?,
          ativo_em = CURRENT_TIMESTAMP,
          pago_em = CURRENT_TIMESTAMP,
          expira_em = DATETIME('now', '+24 hours')
      WHERE id = ?
    `,
    )
    .run(pedido.ip_cliente, pedido.id);

  const atualizado = db.raw
    .prepare("SELECT * FROM pagamentos WHERE id = ?")
    .get(pedido.id);

  return {
    ok: true,
    ip: atualizado.ip_cliente,
    expira_em: atualizado.expira_em,
    mensagem: `IP ${atualizado.ip_cliente} liberado por 24h!`,
  };
}

// 1. Criar pedido (com filtro de passe 24h ativo e confirmação de senha) + gerar Pix
app.post("/api/criar-pedido", async (req, res) => {
  const {
    nome,
    email,
    telefone,
    senha,
    confirmar_senha,
    origem_login,
    aceite_marketing,
  } = req.body;
  const ip = obterIpCliente(req);

  if (!nome || !email || !senha || String(senha).length < 4) {
    return res.status(400).json({
      erro: "Nome, e-mail e senha (mínimo 4 caracteres) são obrigatórios.",
    });
  }

  if (confirmar_senha !== undefined && String(senha) !== String(confirmar_senha)) {
    return res.status(400).json({
      erro: "As senhas não coincidem. Verifique e tente novamente.",
    });
  }

  const nomeLimpo = String(nome).trim();
  const emailLimpo = String(email).trim().toLowerCase();
  const telefoneLimpo = telefone ? String(telefone).trim() : null;
  const senhaHash = hashSenha(String(senha));

  try {
    const existente = db.raw
      .prepare("SELECT * FROM clientes WHERE email = ?")
      .get(emailLimpo);
    let cliente;

    if (existente) {
      const passeAtivo = db.raw
        .prepare(
          `
          SELECT * FROM pagamentos
          WHERE cliente_id = ?
            AND status = 'pago'
            AND expira_em IS NOT NULL
            AND DATETIME(expira_em) > DATETIME('now')
          ORDER BY id DESC
          LIMIT 1
        `,
        )
        .get(existente.id);

      if (passeAtivo) {
        const expiraMs = parseSqliteUtcMs(passeAtivo.expira_em);
        const segundosRestantes = Math.floor((expiraMs - Date.now()) / 1000);

        if (!Number.isNaN(expiraMs) && segundosRestantes > 0) {
          db.raw
            .prepare(
              `
              UPDATE clientes
              SET nome = ?, telefone = COALESCE(?, telefone), aceite_marketing = ?
              WHERE id = ?
            `,
            )
            .run(
              nomeLimpo,
              telefoneLimpo,
              aceite_marketing ? 1 : 0,
              existente.id,
            );

          const ipAntigo = passeAtivo.ip_ativo;
          let removeuIpAntigo = false;

          if (ipAntigo && ipAntigo !== ip) {
            await removerAddressList(ipAntigo, LISTA_24H);
            removeuIpAntigo = true;
          }

          await liberar24Horas(ip, `${segundosRestantes}s`);

          db.raw
            .prepare(
              `
              UPDATE pagamentos
              SET ip_ativo = ?, ativo_em = CURRENT_TIMESTAMP
              WHERE id = ?
            `,
            )
            .run(ip, passeAtivo.id);

          const horasRestantes = Number((segundosRestantes / 3600).toFixed(2));

          return res.json({
            ok: true,
            ja_ativo: true,
            status: "pago",
            referencia: passeAtivo.referencia_externa,
            ip,
            ip_removido: removeuIpAntigo ? ipAntigo : null,
            valor: passeAtivo.valor,
            nome: nomeLimpo,
            email: emailLimpo,
            expira_em: passeAtivo.expira_em,
            segundos_restantes: segundosRestantes,
            horas_restantes: horasRestantes,
            timeout_mikrotik: `${segundosRestantes}s`,
            mensagem: `Você já possui um passe ativo (~${horasRestantes}h restantes). Acesso liberado sem gerar nova cobrança.`,
          });
        }
      }

      db.raw
        .prepare(
          `
        UPDATE clientes
        SET nome = ?, telefone = COALESCE(?, telefone), senha_hash = ?, aceite_marketing = ?
        WHERE id = ?
      `,
        )
        .run(
          nomeLimpo,
          telefoneLimpo,
          senhaHash,
          aceite_marketing ? 1 : 0,
          existente.id,
        );

      cliente = db.raw
        .prepare("SELECT * FROM clientes WHERE id = ?")
        .get(existente.id);
    } else {
      const info = db.raw
        .prepare(
          `
        INSERT INTO clientes (nome, email, telefone, senha_hash, origem_login, aceite_marketing)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          nomeLimpo,
          emailLimpo,
          telefoneLimpo,
          senhaHash,
          origem_login || "formulario",
          aceite_marketing ? 1 : 0,
        );
      cliente = db.raw
        .prepare("SELECT * FROM clientes WHERE id = ?")
        .get(info.lastInsertRowid);
    }

    const pedidoGerado = await gerarPedidoPagamentoParaCliente(cliente, ip, req);
    return res.json(pedidoGerado);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: "Erro ao criar pedido." });
  }
});

// 1B. Renovar passe diretamente pela conta autenticada
app.post("/api/renovar-passe", async (req, res) => {
  const { email, senha } = req.body;
  const ip = obterIpCliente(req);

  if (!email || !senha) {
    return res
      .status(400)
      .json({ erro: "Informe e-mail e senha para gerar o pagamento." });
  }

  const loginInformado = String(email).trim().toLowerCase();
  const senhaInformada = String(senha);

  try {
    const cliente = db.raw
      .prepare("SELECT * FROM clientes WHERE email = ?")
      .get(loginInformado);

    if (!cliente || !verificarSenha(senhaInformada, cliente.senha_hash)) {
      return res.status(401).json({ erro: "E-mail ou senha inválidos." });
    }

    const passeAtivo = db.raw
      .prepare(
        `
        SELECT * FROM pagamentos
        WHERE cliente_id = ?
          AND status = 'pago'
          AND expira_em IS NOT NULL
          AND DATETIME(expira_em) > DATETIME('now')
        ORDER BY id DESC
        LIMIT 1
      `,
      )
      .get(cliente.id);

    if (passeAtivo) {
      const expiraMs = parseSqliteUtcMs(passeAtivo.expira_em);
      const segundosRestantes = Math.floor((expiraMs - Date.now()) / 1000);

      if (!Number.isNaN(expiraMs) && segundosRestantes > 0) {
        const ipAntigo = passeAtivo.ip_ativo;
        if (ipAntigo && ipAntigo !== ip) {
          await removerAddressList(ipAntigo, LISTA_24H);
        }
        await liberar24Horas(ip, `${segundosRestantes}s`);
        db.raw
          .prepare(
            "UPDATE pagamentos SET ip_ativo = ?, ativo_em = CURRENT_TIMESTAMP WHERE id = ?",
          )
          .run(ip, passeAtivo.id);

        const horasRestantes = Number((segundosRestantes / 3600).toFixed(2));
        return res.json({
          ok: true,
          ja_ativo: true,
          ip,
          expira_em: passeAtivo.expira_em,
          horas_restantes: horasRestantes,
          mensagem: `Você já possui um passe ativo (~${horasRestantes}h restantes). Acesso liberado!`,
        });
      }
    }

    const pedidoGerado = await gerarPedidoPagamentoParaCliente(cliente, ip, req);
    return res.json(pedidoGerado);
  } catch (err) {
    console.error("Erro ao renovar passe:", err);
    return res.status(500).json({ erro: "Erro ao gerar novo pagamento." });
  }
});

// 2. Gerar link de pagamento via SDK Preference (Cartão / Carteira Digital)
app.post("/api/criar-link-pagamento", async (req, res) => {
  const { referencia } = req.body;
  if (!referencia) {
    return res.status(400).json({ erro: "Referência é obrigatória." });
  }

  const pedido = db.raw
    .prepare(
      `
      SELECT p.*, c.nome, c.email
      FROM pagamentos p
      JOIN clientes c ON c.id = p.cliente_id
      WHERE p.referencia_externa = ?
    `,
    )
    .get(referencia);

  if (!pedido) {
    return res.status(404).json({ erro: "Pedido não encontrado." });
  }

  if (!mpPreference) {
    return res
      .status(500)
      .json({ erro: "Configuração de pagamento indisponível." });
  }

  try {
    const baseUrl = obterBaseUrl(req);
    const webhookUrl = `${baseUrl}/api/webhook/mercadopago`;

    const prefBody = {
      items: [
        {
          id: referencia,
          title: "Passe Wi-Fi Campismo - 24 horas",
          quantity: 1,
          currency_id: "BRL",
          unit_price: Number(pedido.valor),
        },
      ],
      payer: {
        name: pedido.nome,
        email: pedido.email,
      },
      external_reference: referencia,
      back_urls: {
        success: `${baseUrl}/liberado.html`,
        pending: `${baseUrl}/pagamento.html`,
        failure: `${baseUrl}/pagamento.html`,
      },
    };

    if (webhookUrl.startsWith("https://")) {
      prefBody.notification_url = webhookUrl;
      prefBody.auto_return = "approved";
    }

    const pref = await mpPreference.create({ body: prefBody });
    const usarSandbox = String(process.env.MP_SANDBOX || "").trim() === "true";
    const urlFinal = usarSandbox
      ? pref.sandbox_init_point || pref.init_point
      : pref.init_point || pref.sandbox_init_point;

    return res.json({
      ok: true,
      url: urlFinal,
    });
  } catch (err) {
    console.error("Erro SDK Preference Mercado Pago:", err);
    return res
      .status(500)
      .json({ erro: "Erro ao gerar link de pagamento no Mercado Pago." });
  }
});

// 3. Webhook oficial do Mercado Pago via SDK Payment
app.post("/api/webhook/mercadopago", async (req, res) => {
  try {
    const topic =
      req.query.topic || req.query.type || req.body?.type || req.body?.topic;
    const paymentId =
      req.query["data.id"] ||
      req.query.id ||
      req.body?.data?.id ||
      req.body?.id;

    if (topic !== "payment" || !paymentId || !mpPayment) {
      return res.sendStatus(200);
    }

    const pagamentoMp = await mpPayment.get({ id: String(paymentId) });

    if (
      pagamentoMp &&
      pagamentoMp.status === "approved" &&
      pagamentoMp.external_reference
    ) {
      await confirmarPagamentoELiberar(pagamentoMp.external_reference);
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error("Erro no webhook Mercado Pago:", err);
    if (!res.headersSent) {
      return res.sendStatus(500);
    }
  }
});

// 4. Consulta status do pedido via SDK Payment.search
app.get("/api/pedidos/:referencia/status", async (req, res) => {
  const { referencia } = req.params;
  const pedido = db.raw
    .prepare("SELECT * FROM pagamentos WHERE referencia_externa = ?")
    .get(referencia);

  if (!pedido) {
    return res.status(404).json({ erro: "Pedido não encontrado." });
  }

  if (pedido.status !== "pago" && mpPayment) {
    try {
      const busca = await mpPayment.search({
        options: {
          external_reference: referencia,
          status: "approved",
        },
      });
      const resultados = busca?.results || [];
      if (resultados.length > 0) {
        const lib = await confirmarPagamentoELiberar(referencia);
        if (lib.ok) {
          return res.json({
            ok: true,
            status: "pago",
            ip_liberado: lib.ip,
            expira_em: lib.expira_em,
            mensagem: lib.mensagem,
          });
        }
      }
    } catch (err) {
      console.error("Erro ao consultar status via SDK:", err?.message || err);
    }
  }

  return res.json({
    ok: true,
    status: pedido.status,
    ip_liberado: pedido.ip_cliente,
    expira_em: pedido.expira_em,
  });
});

// 5. "Já tenho cadastro" — valida passe ativo e migra IP se necessário
app.post("/api/login-cadastro", async (req, res) => {
  const { email, senha } = req.body;
  const ipNovo = obterIpCliente(req);

  if (!email || !senha) {
    return res.status(400).json({ erro: "Informe e-mail e senha." });
  }

  const loginInformado = String(email).trim().toLowerCase();
  const senhaInformada = String(senha);

  const cliente = db.raw
    .prepare("SELECT * FROM clientes WHERE email = ?")
    .get(loginInformado);

  if (!cliente || !verificarSenha(senhaInformada, cliente.senha_hash)) {
    return res.status(401).json({ erro: "E-mail ou senha inválidos." });
  }

  const pagamentoValido = db.raw
    .prepare(
      `
    SELECT * FROM pagamentos
    WHERE cliente_id = ?
      AND status = 'pago'
      AND expira_em IS NOT NULL
      AND DATETIME(expira_em) > DATETIME('now')
    ORDER BY id DESC
    LIMIT 1
  `,
    )
    .get(cliente.id);

  if (!pagamentoValido) {
    return res.status(403).json({
      ok: false,
      pagamento_valido: false,
      pode_renovar: true,
      nome: cliente.nome,
      email: cliente.email,
      mensagem:
        "Você não possui um passe de 24h ativo no momento. Gere um novo pagamento para liberar.",
    });
  }

  const expiraMs = parseSqliteUtcMs(pagamentoValido.expira_em);
  const segundosRestantes = Math.floor((expiraMs - Date.now()) / 1000);

  if (Number.isNaN(expiraMs) || segundosRestantes <= 0) {
    return res.status(403).json({
      ok: false,
      pagamento_valido: false,
      pode_renovar: true,
      nome: cliente.nome,
      email: cliente.email,
      mensagem:
        "Seu passe de 24h expirou. Gere um novo pagamento para liberar.",
    });
  }

  const timeoutRestante = `${segundosRestantes}s`;
  const horasRestantes = Number((segundosRestantes / 3600).toFixed(2));

  try {
    const ipAntigo = pagamentoValido.ip_ativo;
    let removeuIpAntigo = false;

    if (ipAntigo && ipAntigo !== ipNovo) {
      await removerAddressList(ipAntigo, LISTA_24H);
      removeuIpAntigo = true;
    }

    await liberar24Horas(ipNovo, timeoutRestante);

    db.raw
      .prepare(
        `
      UPDATE pagamentos
      SET ip_ativo = ?, ativo_em = CURRENT_TIMESTAMP
      WHERE id = ?
    `,
      )
      .run(ipNovo, pagamentoValido.id);

    return res.json({
      ok: true,
      pagamento_valido: true,
      ip_removido: removeuIpAntigo ? ipAntigo : null,
      ip_liberado: ipNovo,
      timeout_mikrotik: timeoutRestante,
      horas_restantes: horasRestantes,
      expira_em: pagamentoValido.expira_em,
      mensagem: `Acesso confirmado! Restam aproximadamente ${horasRestantes}h no seu passe.`,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: "Erro ao liberar acesso na rede." });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(
    `Servidor rodando em http://localhost:${PORT} | MOCK=${process.env.MIKROTIK_MOCK}`,
  );

  const authtoken = process.env.NGROK_AUTHTOKEN
    ? String(process.env.NGROK_AUTHTOKEN).trim()
    : "";
  const dominioCustom = normalizarDominioNgrok(process.env.NGROK_DOMAIN);

  if (ngrok && authtoken) {
    try {
      const opcoesForward = {
        addr: PORT,
        authtoken,
      };
      if (dominioCustom) {
        opcoesForward.domain = dominioCustom;
      }

      const listener = await ngrok.forward(opcoesForward);
      const urlTunel = listener.url();
      atualizarEnvPublicBaseUrl(urlTunel);
      console.log("ngrok ativo em:", urlTunel);
      console.log("Webhook Mercado Pago:", `${urlTunel}/api/webhook/mercadopago`);
    } catch (err) {
      console.error("Erro ao iniciar túnel ngrok:", err?.message || err);
    }
  }
});
