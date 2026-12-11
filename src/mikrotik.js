const { RouterOSAPI } = require("node-routeros");

const MOCK = String(process.env.MIKROTIK_MOCK || "").trim() === "true";
const LISTA_TEMP = String(process.env.LISTA_LOGIN_TEMP || "login-temp").trim();
const LISTA_24H = String(process.env.LISTA_LIBERADO_24H || "liberado-24h").trim();

async function executarComandoRouterOS(fn) {
  if (MOCK) return null;

  const conn = new RouterOSAPI({
    host: String(process.env.MIKROTIK_HOST || "").trim(),
    user: String(process.env.MIKROTIK_USER || "").trim(),
    password: String(process.env.MIKROTIK_PASSWORD || ""),
    port: Number(process.env.MIKROTIK_PORT || 8728),
    timeout: 5,
  });

  await conn.connect();
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}

async function adicionarAddressList(ip, listName, timeout) {
  if (MOCK) {
    console.log(
      `[SIMULAÇÃO MIKROTIK] + Add IP ${ip} na lista "${listName}" com timeout="${timeout}"`,
    );
    return { simulated: true, ip, listName, timeout };
  }

  return executarComandoRouterOS(async (conn) => {
    return conn.write("/ip/firewall/address-list/add", [
      `=address=${ip}`,
      `=list=${listName}`,
      `=timeout=${timeout}`,
      `=comment=portal-campismo`,
    ]);
  });
}

async function removerAddressList(ip, listName) {
  if (MOCK) {
    console.log(
      `[SIMULAÇÃO MIKROTIK] - Remover IP ${ip} da lista "${listName}"`,
    );
    return { simulated: true, ip, listName };
  }

  return executarComandoRouterOS(async (conn) => {
    const items = await conn.write("/ip/firewall/address-list/print", [
      `?address=${ip}`,
      `?list=${listName}`,
    ]);

    for (const item of items) {
      if (item[".id"]) {
        await conn.write("/ip/firewall/address-list/remove", [
          `=.id=${item[".id"]}`,
        ]);
      }
    }
    return { removed: items.length };
  });
}

async function liberarTemporario1Min(ip) {
  return adicionarAddressList(ip, LISTA_TEMP, "00:01:00");
}

async function liberar24Horas(ip, timeout = "1d") {
  await removerAddressList(ip, LISTA_TEMP);
  return adicionarAddressList(ip, LISTA_24H, timeout);
}

module.exports = {
  liberarTemporario1Min,
  liberar24Horas,
  removerAddressList,
  LISTA_TEMP,
  LISTA_24H,
};
