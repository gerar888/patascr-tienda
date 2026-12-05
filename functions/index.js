/* Patas CR · puente entre la app de la tienda y el Club Patas en PassKit.
 *
 * - actualizarClientes: la app lo llama con el botón "Actualizar Club".
 * - clientesNocturno:   lo mismo, solo, todas las noches a las 2 a. m.
 * - asignarPuntos:      cuando se guarda una venta con cliente del Club,
 *                       le suma los puntos en PassKit (se actualiza el pase)
 *                       y, si la venta trae canje, le rebaja los canjeados.
 * - quitarPuntos:       si se borra la venta, deshace las dos cosas.
 *
 * Las credenciales van como secretos de Firebase, nunca en el código:
 *   firebase functions:secrets:set PASSKIT_KEY
 *   firebase functions:secrets:set PASSKIT_SECRET
 */
const crypto = require("crypto");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated, onDocumentDeleted } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

/* ---------- ajustes ---------- */
const PASSKIT_API = "https://api.pub2.passkit.io";   // región Estados Unidos
const PROGRAMA = "7zCUTMU3YlnfWfq4wWn1BC";           // Settings → General → Program id
const TIENDA = "patascr";
const BASE_DATOS = "default";                        // el mismo nombre que usa index.html
const TASA_GRANEL = 0.05;                            // por kilo (granel)
const TASA_EMPAQUE = 0.02;                           // sacos, empaques, unidades y líneas libres
const REGION = "us-central1";

const PASSKIT_KEY = defineSecret("PASSKIT_KEY");
const PASSKIT_SECRET = defineSecret("PASSKIT_SECRET");
const SECRETOS = [PASSKIT_KEY, PASSKIT_SECRET];

initializeApp();
const db = getFirestore(BASE_DATOS);
const col = (c) => db.collection("tiendas").doc(TIENDA).collection(c);

/* ---------- PassKit ---------- */
const b64url = (x) => Buffer.from(x).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/* Las credenciales REST son un par key + secret. Si quedaron guardadas al revés,
   PassKit responde "could not find a user record": en ese caso se prueba el otro orden. */
let invertidas = false;
function credenciales() {
  const k = PASSKIT_KEY.value().trim(), s = PASSKIT_SECRET.value().trim();
  return invertidas ? [s, k] : [k, s];
}

function jwt(metodo, url, cuerpoTexto) {
  const [uid, secreto] = credenciales();
  const ahora = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  /* PassKit firma también la petición: url, método y, si hay cuerpo, su SHA-256 en hex */
  const claims = { uid, iat: ahora, exp: ahora + 600, url, method: metodo };
  if (cuerpoTexto) claims.signature = crypto.createHash("sha256").update(cuerpoTexto).digest("hex");
  const c = b64url(JSON.stringify(claims));
  const firma = crypto.createHmac("sha256", secreto).update(h + "." + c).digest("base64")
    .replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${h}.${c}.${firma}`;
}

async function pk(metodo, ruta, cuerpo, reintento) {
  const url = PASSKIT_API + ruta;
  const cuerpoTexto = cuerpo ? JSON.stringify(cuerpo) : "";
  const r = await fetch(url, {
    method: metodo,
    headers: { Authorization: jwt(metodo, url, cuerpoTexto), "Content-Type": "application/json" },
    body: cuerpoTexto || undefined,
  });
  const texto = await r.text();
  if (r.status === 401 && /user record/i.test(texto) && !reintento) {
    const [uid, secreto] = credenciales();
    logger.warn(`PassKit no reconoce el key (largo ${uid.length}; el secret mide ${secreto.length}). Pruebo invertidos.`);
    invertidas = !invertidas;
    return pk(metodo, ruta, cuerpo, true);
  }
  if (!r.ok) throw new Error(`PassKit ${metodo} ${ruta} → ${r.status}: ${texto.slice(0, 300)}`);
  return texto;
}

/* La lista llega como un objeto JSON por línea: {"result":{...miembro}} */
function leerLineas(texto) {
  return texto.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    try { const o = JSON.parse(l); return o.result || o; } catch (e) { return null; }
  }).filter((m) => m && m.id);
}

function aCliente(m) {
  const p = m.person || {};
  const meta = m.metaData || {};
  const nombre = (p.displayName || [p.forename, p.surname].filter(Boolean).join(" ") || p.emailAddress || "Sin nombre").trim();
  /* la mascota puede venir en cualquier campo extra del formulario */
  const llaveMascota = Object.keys(meta).find((k) => /mascota|pet/i.test(k));
  return {
    id: m.id,
    externalId: m.externalId || "",
    nombre,
    correo: p.emailAddress || "",
    celular: p.mobileNumber || "",
    mascota: llaveMascota ? String(meta[llaveMascota]) : "",
    puntos: Number(m.points || 0),
    estado: m.status || "",
    actualizado: Date.now(),
  };
}

async function sincronizar() {
  const TANDA = 500;
  let offset = 0, total = 0;
  for (;;) {
    const texto = await pk("POST", `/members/member/list/${PROGRAMA}`, {
      filters: { limit: TANDA, offset, orderBy: "created", orderAsc: true },
    });
    const miembros = leerLineas(texto);
    if (!miembros.length) break;
    const lote = db.batch();
    miembros.forEach((m) => lote.set(col("clientes").doc(m.id), aCliente(m), { merge: true }));
    await lote.commit();
    total += miembros.length;
    if (miembros.length < TANDA) break;
    offset += TANDA;
  }
  logger.info(`Club Patas: ${total} clientes sincronizados`);
  return total;
}

/* Misma regla que index.html: cada línea suma según cómo se vendió.
   Una venta sin líneas (solo monto) no se sabe qué llevó, así que va al 2 %. */
function calcularPuntos(v) {
  const items = Array.isArray(v.items) ? v.items : [];
  if (!items.length) return Math.floor((Number(v.monto) || 0) * TASA_EMPAQUE);
  const suma = items.reduce((a, i) =>
    a + (Number(i.total) || 0) * (i.modo === "kg" ? TASA_GRANEL : TASA_EMPAQUE), 0);
  return Math.floor(suma);
}

/* ---------- funciones ---------- */
exports.actualizarClientes = onCall({ region: REGION, secrets: SECRETOS }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Hay que entrar a la app primero.");
  try {
    return { total: await sincronizar() };
  } catch (e) {
    logger.error(e);
    throw new HttpsError("internal", String(e.message || e));
  }
});

exports.clientesNocturno = onSchedule(
  { region: REGION, secrets: SECRETOS, schedule: "0 2 * * *", timeZone: "America/Costa_Rica" },
  async () => { await sincronizar(); }
);

exports.asignarPuntos = onDocumentCreated(
  { region: REGION, secrets: SECRETOS, database: BASE_DATOS, document: `tiendas/${TIENDA}/ventas/{ventaId}` },
  async (evento) => {
    const snap = evento.data;
    if (!snap) return;
    const v = snap.data();
    /* solo ventas registradas en el mostrador con cliente del Club.
       Las importaciones viejas no traen clienteId y no suman nada. */
    if (!v.clienteId) return;

    /* Canje: la venta trae los puntos que el cliente usó para pagar. Se rebajan
       en PassKit antes de sumar los nuevos. 1 punto = ₡1. */
    const canje = Math.floor(Number(v.canje) || 0);
    if (canje > 0 && !v.canjeEstado) {
      try {
        await pk("PUT", "/members/member/points/burn", { id: v.clienteId, programId: PROGRAMA, points: canje });
        await snap.ref.update({ canjeEstado: "ok" });
        await col("clientes").doc(v.clienteId).set(
          { puntos: FieldValue.increment(-canje), actualizado: Date.now() }, { merge: true }
        );
        logger.info(`Venta ${v.id}: se canjearon ${canje} pts de ${v.clienteId}`);
      } catch (e) {
        logger.error("No se pudo rebajar el canje", v.id, e);
        await snap.ref.update({ canjeEstado: "error", canjeError: String(e.message || e).slice(0, 300) });
      }
    }
    if (v.puntosEstado) return;

    const puntos = calcularPuntos(v);
    if (puntos <= 0) return snap.ref.update({ puntos: 0, puntosEstado: "ok" });

    try {
      await pk("PUT", "/members/member/points/earn", { id: v.clienteId, programId: PROGRAMA, points: puntos });
      await snap.ref.update({ puntos, puntosEstado: "ok" });
      await col("clientes").doc(v.clienteId).set(
        { puntos: FieldValue.increment(puntos), actualizado: Date.now() }, { merge: true }
      );
    } catch (e) {
      logger.error("No se pudieron asignar puntos", v.id, e);
      await snap.ref.update({ puntos, puntosEstado: "error", puntosError: String(e.message || e).slice(0, 300) });
    }
  }
);

/* ---------- agentes (ver agentes.js) ---------- */
const { correrAgentes } = require("./agentes");
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const OPC_AGENTES = { region: REGION, secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 540, memory: "512MiB" };

/* todas las mañanas a las 6, antes de abrir */
exports.agentesDiario = onSchedule(
  { ...OPC_AGENTES, schedule: "0 6 * * *", timeZone: "America/Costa_Rica" },
  async () => { await correrAgentes({ col, apiKey: ANTHROPIC_API_KEY.value().trim(), origen: "diario" }); }
);

/* botón "Pedir informe ahora" en la pantalla Agentes */
exports.agentesAhora = onCall(OPC_AGENTES, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Hay que entrar a la app primero.");
  try {
    return await correrAgentes({ col, apiKey: ANTHROPIC_API_KEY.value().trim(), origen: req.auth.token.email || "app" });
  } catch (e) {
    throw new HttpsError("internal", String(e.message || e));
  }
});

/* Si se borra una venta que ya había sumado puntos, se le rebajan en PassKit. */
exports.quitarPuntos = onDocumentDeleted(
  { region: REGION, secrets: SECRETOS, database: BASE_DATOS, document: `tiendas/${TIENDA}/ventas/{ventaId}` },
  async (evento) => {
    const snap = evento.data;
    if (!snap) return;
    const v = snap.data();
    if (!v.clienteId) return;
    /* si la venta traía canje, se le devuelven los puntos que había usado */
    const canje = Math.floor(Number(v.canje) || 0);
    if (canje > 0 && v.canjeEstado === "ok") {
      try {
        await pk("PUT", "/members/member/points/earn", { id: v.clienteId, programId: PROGRAMA, points: canje });
        await col("clientes").doc(v.clienteId).set(
          { puntos: FieldValue.increment(canje), actualizado: Date.now() }, { merge: true }
        );
        logger.info(`Venta ${v.id} borrada: se devolvieron ${canje} pts canjeados a ${v.clienteId}`);
      } catch (e) {
        logger.error("No se pudo devolver el canje de la venta borrada", v.id, e);
      }
    }
    const puntos = Number(v.puntos) || 0;
    if (v.puntosEstado !== "ok" || puntos <= 0) return;
    try {
      await pk("PUT", "/members/member/points/burn", { id: v.clienteId, programId: PROGRAMA, points: puntos });
      await col("clientes").doc(v.clienteId).set(
        { puntos: FieldValue.increment(-puntos), actualizado: Date.now() }, { merge: true }
      );
      logger.info(`Venta ${v.id} borrada: se rebajaron ${puntos} pts a ${v.clienteId}`);
    } catch (e) {
      logger.error("No se pudieron rebajar los puntos de la venta borrada", v.id, e);
    }
  }
);
