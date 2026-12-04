/* Patas CR · agentes de la tienda (fase 1).
 *
 * Tres agentes que trabajan en cadena sobre los datos del app, con una meta común:
 * vender más en la tienda física y en la web.
 *
 *   1. Compras  → qué pedir, cuánto y cuándo, según lo que se vende de cada producto.
 *   2. Club     → a qué clientes del Club Patas escribirles hoy y con qué mensaje.
 *                 Lee lo que dijo Compras, para no empujar algo que se está acabando.
 *   3. Gerente  → lee a los dos, resuelve choques, pone la meta de la semana y revisa
 *                 si lo recomendado en días anteriores funcionó.
 *
 * Los números se calculan aquí en el código (exactos). Claude solo los interpreta.
 * Todo queda en tiendas/patascr/agentes/{AAAA-MM-DD}: esa es la "pizarra" compartida.
 * Los agentes proponen; nada se envía a clientes ni a proveedores sin que Gerardo lo apruebe.
 *
 * La API key va como secreto de Firebase, nunca en el código:
 *   firebase functions:secrets:set ANTHROPIC_API_KEY
 */
const Anthropic = require("@anthropic-ai/sdk");
const logger = require("firebase-functions/logger");

const MODELO = "claude-opus-5-5";
const DIA = 86400000;

/* ---------- utilidades ---------- */
const num = (x) => { const n = Number(String(x ?? "").replace(/[^\d.-]/g, "")); return Number.isFinite(n) ? n : 0; };
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const r1 = (x) => Math.round(x * 10) / 10;
/* fecha local de Costa Rica (UTC-6, sin horario de verano) */
const hoyCR = (ms = Date.now()) => new Date(ms - 6 * 3600000).toISOString().slice(0, 10);
const msDe = (fechaISO) => Date.parse(fechaISO + "T12:00:00-06:00");

/* ---------- lectura ---------- */
async function leerDatos(col) {
  const desde = hoyCR(Date.now() - 180 * DIA);
  const [ventas, precios, clientes, gastos, cfg, previos] = await Promise.all([
    col("ventas").where("fecha", ">=", desde).get(),
    col("precios").get(),
    col("clientes").get(),
    col("gastos").where("fecha", ">=", desde).get(),
    col("config").doc("general").get(),
    col("agentes").orderBy("fecha", "desc").limit(7).get(),
  ]);
  const datos = (s) => s.docs.map((d) => ({ ...d.data(), id: d.id }));
  return {
    ventas: datos(ventas),
    precios: datos(precios),
    clientes: datos(clientes),
    gastos: datos(gastos),
    cfg: cfg.exists ? cfg.data() : {},
    previos: datos(previos),
  };
}

/* ---------- métricas: Compras ---------- */
function metricasCompras({ ventas, precios, gastos, cfg }, hoy) {
  const ahora = msDe(hoy);
  const porId = new Map(precios.map((p) => [p.id, p]));
  const prod = new Map();
  let lineasSinProducto = 0, ventasSinLineas = 0;

  for (const v of ventas) {
    const dias = (ahora - msDe(v.fecha)) / DIA;
    if (!Array.isArray(v.items) || !v.items.length) { ventasSinLineas++; continue; }
    for (const it of v.items) {
      const p = it.productoId ? porId.get(it.productoId) : null;
      if (!p) { lineasSinProducto++; continue; }
      let m = prod.get(p.id);
      if (!m) {
        m = { id: p.id, nombre: p.nombre, unidad: p.unidad === "u" ? "unidades" : "kg",
              empaque: num(p.peso) || null, costoEmpaque: num(p.costo) || null,
              existencias: p.existencias ?? null,
              cant7: 0, cant30: 0, cant90: 0, venta30: 0, ganancia30: 0, ultimaVenta: null,
              granel30: 0, empaque30: 0 };
        prod.set(p.id, m);
      }
      /* cantidad en kg o unidades, sin importar si se vendió suelto o en saco */
      const cant = num(it.kg) || num(it.cantidad);
      if (dias <= 90) m.cant90 += cant;
      if (dias <= 30) {
        m.cant30 += cant; m.venta30 += num(it.total);
        if (it.costo != null) m.ganancia30 += num(it.total) - num(it.costo);
        if (it.modo === "kg") m.granel30 += cant; else m.empaque30 += cant;
      }
      if (dias <= 7) m.cant7 += cant;
      if (!m.ultimaVenta || v.fecha > m.ultimaVenta) m.ultimaVenta = v.fecha;
    }
  }

  const productos = [...prod.values()].map((m) => {
    const semanal90 = m.cant90 / (90 / 7), semanal30 = m.cant30 / (30 / 7);
    return {
      nombre: m.nombre, unidad: m.unidad, empaqueDe: m.empaque,
      porSemana_ult7: r1(m.cant7), porSemana_prom30: r1(semanal30), porSemana_prom90: r1(semanal90),
      empaquesPorSemana_prom30: m.empaque ? r1(semanal30 / m.empaque) : null,
      tendencia: semanal90 > 0 ? (semanal30 / semanal90 >= 1.2 ? "subiendo" : semanal30 / semanal90 <= 0.8 ? "bajando" : "estable") : "nuevo",
      ventaColones30: Math.round(m.venta30), gananciaColones30: Math.round(m.ganancia30),
      pctGranel30: m.cant30 ? Math.round((m.granel30 / m.cant30) * 100) : null,
      ultimaVenta: m.ultimaVenta,
      existencias: m.existencias,
    };
  }).sort((a, b) => b.ventaColones30 - a.ventaColones30);

  /* productos de la lista de precios que no se vendieron en 90 días */
  const sinMovimiento = precios.filter((p) => !prod.has(p.id) && num(p.costo) > 0).map((p) => p.nombre).slice(0, 40);

  /* compras de mercadería por proveedor (el app guarda el monto, no las líneas) */
  const prov = new Map();
  for (const g of gastos) {
    if (g.categoria !== "Mercadería" && g.categoria !== "Empaque") continue;
    const k = (g.detalle || "Sin proveedor").split(/[,·]/)[0].trim();
    const x = prov.get(norm(k)) || { proveedor: k, compras: 0, monto90: 0, ultima: null, fechas: [] };
    if ((ahora - msDe(g.fecha)) / DIA <= 90) { x.compras++; x.monto90 += num(g.monto); }
    x.fechas.push(g.fecha);
    if (!x.ultima || g.fecha > x.ultima) x.ultima = g.fecha;
    prov.set(norm(k), x);
  }
  const proveedores = [...prov.values()].map((x) => {
    const f = [...new Set(x.fechas)].sort();
    const brechas = f.slice(1).map((d, i) => (msDe(d) - msDe(f[i])) / DIA);
    return { proveedor: x.proveedor, comprasUlt90: x.compras, montoUlt90: Math.round(x.monto90), ultimaCompra: x.ultima,
             cadaCuantosDias: brechas.length ? Math.round(brechas.reduce((a, b) => a + b, 0) / brechas.length) : null };
  }).sort((a, b) => b.montoUlt90 - a.montoUlt90).slice(0, 15);

  return {
    hoy,
    semanasColchon: cfg.semanasColchon ?? 4,
    productos: productos.slice(0, 60),
    sinMovimiento90dias: sinMovimiento,
    proveedores,
    calidadDatos: { ventasSoloMonto: ventasSinLineas, lineasSinProducto,
      nota: "El app no lleva existencias por producto salvo que el campo 'existencias' venga lleno. Sin existencias, recomendar por ritmo de venta y frecuencia de compra." },
  };
}

/* ---------- métricas: Club ---------- */
function metricasClub({ ventas, clientes }, hoy) {
  const ahora = msDe(hoy);
  const porCliente = new Map();
  for (const v of ventas) {
    if (!v.clienteId) continue;
    const x = porCliente.get(v.clienteId) || { fechas: [], gasto: 0, productos: new Map() };
    x.fechas.push(v.fecha); x.gasto += num(v.monto);
    (v.items || []).forEach((i) => x.productos.set(i.nombre, (x.productos.get(i.nombre) || 0) + 1));
    if (!v.items && v.producto) x.productos.set(v.producto, (x.productos.get(v.producto) || 0) + 1);
    porCliente.set(v.clienteId, x);
  }

  const filas = clientes.filter((c) => c.estado !== "DELETED").map((c) => {
    const x = porCliente.get(c.id);
    /* solo nombre de pila: el celular y el correo no salen de Firebase */
    const base = { clienteId: c.id, nombre: (c.nombre || "").split(" ")[0], mascota: c.mascota || "", puntos: num(c.puntos) };
    if (!x) return { ...base, compras: 0 };
    const f = [...new Set(x.fechas)].sort();
    const brechas = f.slice(1).map((d, i) => (msDe(d) - msDe(f[i])) / DIA).filter((b) => b > 0);
    const ciclo = brechas.length ? Math.round(brechas.reduce((a, b) => a + b, 0) / brechas.length) : null;
    const desde = Math.round((ahora - msDe(f[f.length - 1])) / DIA);
    return {
      ...base,
      compras: f.length, gastoTotal: Math.round(x.gasto), ultimaCompra: f[f.length - 1], diasDesdeUltima: desde,
      cicloDias: ciclo, atrasoDias: ciclo ? desde - ciclo : null,
      habitual: [...x.productos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map((e) => e[0]),
    };
  });

  const conCompras = filas.filter((f) => f.compras > 0);
  return {
    hoy,
    reglaPuntos: "5 % del monto en granel (por kilo), 2 % en sacos y empaques. 1 punto = 1 colón.",
    totalMiembros: filas.length,
    miembrosQueCompraron: conCompras.length,
    /* atrasados según su propio ritmo, primero los que más gastan */
    atrasados: conCompras.filter((f) => f.atrasoDias != null && f.atrasoDias >= 3)
      .sort((a, b) => b.gastoTotal - a.gastoTotal).slice(0, 25),
    porTocarles: conCompras.filter((f) => f.atrasoDias != null && f.atrasoDias >= -3 && f.atrasoDias < 3).slice(0, 15),
    unaSolaCompra: conCompras.filter((f) => f.compras === 1 && f.diasDesdeUltima >= 20).slice(0, 15),
    nuncaCompraron: filas.filter((f) => f.compras === 0).slice(0, 15),
    masPuntos: [...filas].sort((a, b) => b.puntos - a.puntos).slice(0, 10),
  };
}

/* ---------- métricas: resultados recientes (para el Gerente) ---------- */
function metricasVentas({ ventas, cfg }, hoy) {
  const ahora = msDe(hoy);
  const suma = (d0, d1) => ventas.filter((v) => { const d = (ahora - msDe(v.fecha)) / DIA; return d >= d0 && d < d1; })
    .reduce((a, v) => a + num(v.monto), 0);
  const porDia = {};
  ventas.filter((v) => (ahora - msDe(v.fecha)) / DIA < 14).forEach((v) => { porDia[v.fecha] = (porDia[v.fecha] || 0) + num(v.monto); });
  const club7 = ventas.filter((v) => v.clienteId && (ahora - msDe(v.fecha)) / DIA < 7).length;
  const total7 = ventas.filter((v) => (ahora - msDe(v.fecha)) / DIA < 7).length;
  return {
    metaDiariaConfigurada: cfg.meta ?? null,
    ventasUlt7: Math.round(suma(0, 7)), ventas7Anteriores: Math.round(suma(7, 14)),
    ventasUlt30: Math.round(suma(0, 30)), ventas30Anteriores: Math.round(suma(30, 60)),
    porDiaUlt14: porDia,
    pctVentasConClub7: total7 ? Math.round((club7 / total7) * 100) : 0,
    nota: "Las ventas de la página web todavía no entran al app; estas cifras son de la tienda física.",
  };
}

/* ---------- esquemas de salida (JSON Schema escrito a mano) ---------- */
const texto = (description) => (description ? { type: "string", description } : { type: "string" });
const lista = (items, description) => (description ? { type: "array", items, description } : { type: "array", items });
const objeto = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const PRIORIDAD = { type: "string", enum: ["alta", "media", "baja"] };

const SalidaCompras = objeto({
  resumen: texto("Dos o tres frases para Gerardo."),
  pedidos: lista(objeto({
    producto: texto(),
    proveedor: texto("Vacío si no se sabe."),
    cantidad: texto("Ej.: '3 sacos de 15 kg'."),
    cuando: texto("Ej.: 'esta semana', 'antes del viernes'."),
    motivo: texto(),
    urgencia: PRIORIDAD,
  })),
  noPedir: lista(objeto({ producto: texto(), motivo: texto() }), "Productos que conviene no reponer o mover con promoción."),
  paraLosDemas: lista(texto(), "Avisos para Club y Gerente: qué empujar, qué no prometer."),
});

const SalidaClub = objeto({
  resumen: texto(),
  contactos: lista(objeto({
    clienteId: texto(),
    nombre: texto(),
    motivo: texto(),
    mensaje: texto("Mensaje de WhatsApp listo para enviar, cálido y corto, en español de Costa Rica."),
    prioridad: PRIORIDAD,
  })),
  ideas: lista(texto(), "Ideas para el Club Patas que aumenten visitas o ticket."),
  paraLosDemas: lista(texto()),
});

const SalidaGerente = objeto({
  titular: texto("Una frase: lo más importante de hoy."),
  metaSemana: objeto({ monto: { type: "number" }, razon: texto() }),
  prioridades: lista(objeto({
    accion: texto(),
    porque: texto(),
    area: { type: "string", enum: ["compras", "club", "tienda", "web"] },
    impacto: PRIORIDAD,
  }), "Máximo cinco, en orden."),
  conflictos: lista(texto(), "Choques entre agentes y cómo se resolvieron."),
  revision: texto("Qué pasó con lo recomendado en días anteriores y qué se aprende."),
});

/* ---------- Claude ---------- */
const CONTEXTO = `Patas CR es una tienda de alimento y artículos para mascotas en San Blas, Cartago, Costa Rica.
Vende alimento a granel (por kilo) y en sacos o empaques cerrados, más accesorios. Tiene página web y un programa
de lealtad, el Club Patas, con pase digital en PassKit. El dueño es Gerardo. Moneda: colones (₡).
Sos parte de un equipo de agentes con una sola meta: aumentar las ventas de la tienda física y de la página web.
Trabajás con los números que te pasamos; no inventés datos que no están. Si un dato falta, decilo.
Escribí en español de Costa Rica, con voseo, claro y directo. Todo lo que propongás lo aprueba Gerardo antes de hacerse.`;

async function preguntar(cliente, { rol, datos, esquema, effort = "medium" }) {
  if (!esquema) throw new Error("Falta el esquema de salida del agente");
  const r = await cliente.beta.messages.create({
    model: MODELO,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort, format: { type: "json_schema", schema: esquema } },
    system: CONTEXTO + "\n\n" + rol,
    messages: [{ role: "user", content: "Datos de hoy (JSON):\n" + JSON.stringify(datos) }],
  });
  if (r.stop_reason === "refusal") throw new Error("Claude no respondió (refusal)");
  const textoRespuesta = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let salida;
  try { salida = JSON.parse(textoRespuesta); }
  catch (e) { throw new Error("Respuesta sin JSON válido (stop: " + r.stop_reason + ")"); }
  return { salida, uso: { entrada: r.usage.input_tokens, salida: r.usage.output_tokens } };
}

const ROL_COMPRAS = `Sos el agente de COMPRAS E INVENTARIO.
Con el ritmo de venta de cada producto, la tendencia y cada cuánto se le compra a cada proveedor, decí qué pedir,
cuánto y cuándo, para no quedarse sin lo que más se vende ni parquear plata en lo que no rota.
Cubrí aproximadamente las semanas de colchón configuradas. Redondeá a empaques completos cuando el producto tenga empaque.
Si un producto viene con 'existencias', usalo; si no, avisá que el cálculo es por ritmo de venta.
En 'paraLosDemas' avisá qué conviene empujar (mucho stock o sin movimiento) y qué no prometer (se puede acabar).`;

const ROL_CLUB = `Sos el agente del CLUB PATAS Y CLIENTES.
Elegí a quién escribirle hoy (máximo 10), priorizando: clientes atrasados según su propio ritmo de compra
(probablemente se les está acabando el alimento), los que les toca comprar estos días, y los de una sola compra.
Para cada uno escribí un mensaje de WhatsApp corto y personal: nombre, mascota si se sabe, lo que suele llevar,
y sus puntos si ayudan. Nada de presión ni descuentos inventados. Respetá los avisos de Compras: no ofrezcás algo
que se está acabando y aprovechá lo que conviene mover. Usá exactamente el clienteId que viene en los datos.`;

const ROL_GERENTE = `Sos el GERENTE del equipo de agentes.
Leés lo que propusieron Compras y Club, las ventas recientes y los informes de días anteriores con lo que Gerardo
marcó como hecho o descartado. Tu trabajo: resolver choques entre agentes, elegir las cinco acciones de hoy que más
ventas pueden traer, proponer una meta de ventas realista para la semana (en colones) y revisar si lo recomendado
antes funcionó. Pensá también en la página web aunque todavía no tengamos sus datos.`;

/* ---------- corrida completa ---------- */
async function correrAgentes({ col, apiKey, origen }) {
  const hoy = hoyCR();
  const ref = col("agentes").doc(hoy);
  const cliente = new Anthropic({ apiKey });
  await ref.set({ fecha: hoy, estado: "trabajando", origen, inicio: Date.now() }, { merge: true });

  try {
    const d = await leerDatos(col);
    const previos = d.previos.filter((p) => p.fecha !== hoy).map((p) => ({
      fecha: p.fecha, titular: p.gerente?.titular, prioridades: p.gerente?.prioridades, decisiones: p.decisiones || {},
    }));

    const compras = await preguntar(cliente, { rol: ROL_COMPRAS, esquema: SalidaCompras, datos: metricasCompras(d, hoy) });
    await ref.set({ compras: compras.salida }, { merge: true });

    const club = await preguntar(cliente, {
      rol: ROL_CLUB, esquema: SalidaClub, datos: { club: metricasClub(d, hoy), avisosDeCompras: compras.salida.paraLosDemas },
    });
    /* el celular se une aquí, en Firebase: nunca se le manda a Claude */
    const porId = new Map(d.clientes.map((c) => [c.id, c]));
    club.salida.contactos = club.salida.contactos
      .filter((c) => porId.has(c.clienteId))
      .map((c) => ({ ...c, celular: porId.get(c.clienteId).celular || "" }));
    await ref.set({ club: club.salida }, { merge: true });

    const gerente = await preguntar(cliente, {
      rol: ROL_GERENTE, esquema: SalidaGerente, effort: "high",
      datos: { ventas: metricasVentas(d, hoy), compras: compras.salida, club: { ...club.salida, contactos: club.salida.contactos.map(({ celular, ...c }) => c) }, diasAnteriores: previos },
    });

    const uso = [compras, club, gerente].reduce((a, x) => ({ entrada: a.entrada + x.uso.entrada, salida: a.salida + x.uso.salida }), { entrada: 0, salida: 0 });
    await ref.set({ gerente: gerente.salida, estado: "listo", fin: Date.now(), uso, error: null }, { merge: true });
    logger.info(`Agentes ${hoy}: listo`, uso);
    return { fecha: hoy, estado: "listo" };
  } catch (e) {
    logger.error("Agentes: falló la corrida", e);
    await ref.set({ estado: "error", error: String(e.message || e).slice(0, 400), fin: Date.now() }, { merge: true });
    throw e;
  }
}

module.exports = { correrAgentes, metricasCompras, metricasClub, metricasVentas, hoyCR };
