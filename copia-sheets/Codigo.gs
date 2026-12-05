/**
 * Patas CR · copia diaria de Firestore a Google Sheets
 * ----------------------------------------------------
 * Copia de SOLO LECTURA: lee Firestore a nombre de la cuenta de servicio
 * copia-sheets, que solo tiene el rol "Cloud Datastore Viewer", y escribe en la
 * hoja "Patas CR – Datos (no editar)". Nada de lo que pase en la hoja vuelve a Firebase.
 * No usa llaves: la cuenta de Patas tiene el rol "Service Account Token Creator"
 * solo sobre copia-sheets.
 *
 * Instalación (una vez, con la cuenta de Patas):
 *   1. Ejecutar  instalar()    → crea la carpeta, la hoja y el activador de las 23:00.
 *   2. Ejecutar  copiaDiaria() una vez a mano para la primera copia.
 */

/* ===================== configuración ===================== */
const PROYECTO   = "patascr-tienda";
const BASE_DATOS = "default";       // así se llama la base en Firestore (no es "(default)")
const TIENDA     = "patascr";       // tiendas/patascr/...
const ZONA       = "America/Costa_Rica";
const CARPETA    = "Patas CR – Datos";
const ARCHIVO    = "Patas CR – Datos (no editar)";
const ASUNTO_ERR = "Error copia diaria Patas";
const CUENTA_LECTURA = "copia-sheets@patascr-tienda.iam.gserviceaccount.com";

/* ===================== columnas por pestaña =====================
   Cada pestaña lleva el id del documento en la primera columna.
   "estado" y "editada" los calcula esta copia: el app borra en vez de anular y
   no marca las ediciones, así que se detectan comparando con la corrida anterior. */
const COLS = {
  ventas: ["id", "fecha", "fecha_hora", "detalle", "lineas", "monto", "descuento", "cliente_id", "cliente_nombre",
           "pago", "canal", "puntos_asignados", "puntos_estado", "registrado_por", "estado", "editada", "_huella"],
  salidas: ["id", "fecha", "fecha_hora", "detalle", "categoria", "monto", "pago", "proveedor", "numero_factura",
            "contra_pedido", "credito", "pagado", "fecha_pago", "vence", "tarifa_iva", "sobre_tope",
            "registrado_por", "estado", "editada", "_huella"],
  clientes: ["id", "nombre", "mascota", "especie", "celular", "correo", "fecha_registro", "puntos_actuales",
             "estado_passkit", "opt_out", "ultimo_agradecimiento", "proxima_compra_estimada", "actualizado"],
  movimientos_puntos: ["id", "fecha", "cliente_id", "tipo", "puntos", "venta_id", "estado"],
  movimientos_banco: ["id", "fecha", "fecha_hora", "tipo", "metodo", "monto", "nota", "registrado_por", "estado", "editada", "_huella"],
  inventario: ["fecha_conteo", "valor_contado", "valor_esperado_app", "diferencia", "desde", "nota"],
  caja: ["id", "fecha", "apertura", "esperado", "efectivo_contado_cierre", "diferencia", "billetes", "monedas",
         "retiro_billetes", "responsable", "nota"],
  _log: ["fecha_hora_ejecucion", "filas_por_pestaña", "estado", "mensaje_error", "segundos"],
};
/* pestañas que se actualizan por id y guardan rastro de lo borrado */
const POR_ID = ["ventas", "salidas", "movimientos_banco", "movimientos_puntos"];

/* ===================== instalación ===================== */
function instalar() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty("HOJA_ID");
  if (!id) {
    const it = DriveApp.getFoldersByName(CARPETA);
    const carpeta = it.hasNext() ? it.next() : DriveApp.createFolder(CARPETA);
    const ss = SpreadsheetApp.create(ARCHIVO);
    ss.setSpreadsheetTimeZone(ZONA);
    DriveApp.getFileById(ss.getId()).moveTo(carpeta);
    id = ss.getId();
    props.setProperty("HOJA_ID", id);
  }
  const ss = SpreadsheetApp.openById(id);
  Object.keys(COLS).forEach((n) => pestana_(ss, n));
  const sobra = ss.getSheetByName("Hoja 1") || ss.getSheetByName("Sheet1");
  if (sobra && ss.getSheets().length > 1) ss.deleteSheet(sobra);
  proteger_(ss);

  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === "copiaDiaria")
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("copiaDiaria").timeBased().everyDays(1).atHour(23).nearMinute(0).inTimezone(ZONA).create();
  Logger.log("Listo. Hoja: " + ss.getUrl());
}

/* ===================== corrida diaria ===================== */
function copiaDiaria() {
  const t0 = Date.now();
  const ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty("HOJA_ID"));
  const log = pestana_(ss, "_log");
  const ahora = Utilities.formatDate(new Date(), ZONA, "yyyy-MM-dd HH:mm");
  try {
    /* 1. leer todo primero: si algo falla aquí, la hoja no se toca */
    const token = token_();
    const leer = (col) => listar_(token, col);
    const ventas = leer("ventas"), gastos = leer("gastos"), clientes = leer("clientes"),
          movs = leer("movimientos"), cierres = leer("cierres"), config = leer("config");
    const cfg = config.find((c) => c.id === "general") || config[0] || {};
    const hoy = Utilities.formatDate(new Date(), ZONA, "yyyy-MM-dd");

    /* 2. armar filas */
    const filas = {
      ventas: ventas.map(filaVenta_),
      salidas: gastos.map(filaSalida_),
      clientes: clientes.map(filaCliente_),
      movimientos_puntos: ventas.filter((v) => v.clienteId && Number(v.puntos) > 0).map((v) => ({
        id: v.id + "-suma", fecha: v.fecha || "", cliente_id: v.clienteId, tipo: "Suma",
        puntos: Number(v.puntos) || 0, venta_id: v.id })),
      movimientos_banco: movs.map((m) => ({
        id: m.id, fecha: m.fecha || "", fecha_hora: fh_(m.creado, m.fecha), tipo: m.tipo || "",
        metodo: m.metodo || m.destino || "", monto: num_(m.monto), nota: m.nota || "", registrado_por: m.usuario || "" })),
      inventario: cfg.ultimoConteo ? [{
        fecha_conteo: cfg.ultimoConteo.fecha || "", valor_contado: num_(cfg.ultimoConteo.real),
        valor_esperado_app: num_(cfg.ultimoConteo.teorico), diferencia: num_(cfg.ultimoConteo.diferencia),
        desde: cfg.ultimoConteo.desde || "",
        nota: "El app guarda solo el último conteo, en colones a costo, no por producto." }] : [],
      caja: cierres.map((c) => ({
        id: c.id, fecha: c.fecha || "", apertura: num_(c.fondo) + num_(c.monedasPrev), esperado: num_(c.esperado),
        efectivo_contado_cierre: num_(c.contado), diferencia: num_(c.diferencia), billetes: num_(c.billetes),
        monedas: num_(c.monedas), retiro_billetes: num_(c.retiro), responsable: c.usuario || "", nota: c.nota || "" })),
    };

    /* 3. escribir */
    const conteo = {};
    Object.keys(filas).forEach((n) => {
      const sh = pestana_(ss, n);
      const datos = POR_ID.indexOf(n) >= 0 ? fusionar_(sh, n, filas[n], hoy) : filas[n];
      escribir_(sh, n, datos);
      conteo[n] = datos.length;
    });
    /* 4. resúmenes livianos en CSV aparte, para que Claude los pueda bajar enteros */
    const res = resumenes_(ventas, clientes, hoy);
    Object.keys(res).forEach((nombre) => { guardarCsv_(ss, nombre, res[nombre]); conteo[nombre] = res[nombre].length - 1; });
    log.appendRow([ahora, JSON.stringify(conteo), "OK", "", Math.round((Date.now() - t0) / 1000)]);
  } catch (e) {
    log.appendRow([ahora, "", "error", String(e && e.message || e).slice(0, 500), Math.round((Date.now() - t0) / 1000)]);
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), ASUNTO_ERR,
      "La copia de Firebase a Sheets falló a las " + ahora + ".\n\n" + (e && e.stack || e) +
      "\n\nLos datos de la corrida anterior siguen en la hoja.");
    throw e;
  }
}

/* ===================== filas ===================== */
function filaVenta_(v) {
  const items = Array.isArray(v.items) ? v.items : [];
  const lista = items.reduce((a, i) => a + (num_(i.precioUnit) > 0 && num_(i.cantidad) > 0 ? num_(i.precioUnit) * num_(i.cantidad) : num_(i.total)), 0);
  const desc = items.length && lista > num_(v.monto) + 1 ? Math.round(lista - num_(v.monto)) : "";
  return {
    id: v.id, fecha: v.fecha || "", fecha_hora: fh_(v.creado, v.fecha),
    detalle: v.producto || "",
    lineas: items.map((i) => [i.nombre, i.modo, num_(i.cantidad), Math.round(num_(i.total))].join(" | ")).join(" ;; "),
    monto: num_(v.monto), descuento: desc,
    cliente_id: v.clienteId || "", cliente_nombre: v.cliente || "",
    pago: v.pago || "", canal: v.pago === "Otro" ? "Web" : "Tienda",
    puntos_asignados: v.puntos != null ? num_(v.puntos) : "", puntos_estado: v.puntosEstado || "",
    registrado_por: v.usuario || "",
  };
}
function filaSalida_(g) {
  return {
    id: g.id, fecha: g.fecha || "", fecha_hora: fh_(g.creado, g.fecha), detalle: g.detalle || "",
    categoria: g.categoria || "", monto: Math.abs(num_(g.monto)), pago: g.pago || "",
    proveedor: g.proveedor || "", numero_factura: g.factura || g.numeroFactura || "",
    contra_pedido: g.contraPedido ? "Sí" : "No", credito: g.credito ? "Sí" : "No",
    pagado: g.credito ? (g.pagado ? "Sí" : "No") : "", fecha_pago: g.fechaPago || "", vence: g.vence || "",
    tarifa_iva: g.tarifa != null ? String(g.tarifa) : "", sobre_tope: g.sobreTope != null ? num_(g.sobreTope) : "",
    registrado_por: g.usuario || "",
  };
}
function filaCliente_(c) {
  return {
    id: c.id, nombre: c.nombre || "", mascota: c.mascota || "", especie: c.especie || "",
    celular: c.celular || "", correo: c.correo || "", fecha_registro: c.creado ? fh_(c.creado) : (c.fechaRegistro || ""),
    puntos_actuales: num_(c.puntos), estado_passkit: c.estado || "", opt_out: c.optOut ? "Sí" : "No",
    ultimo_agradecimiento: c.ultimoAgradecimiento || "", proxima_compra_estimada: c.proximaCompraEstimada || "",
    actualizado: c.actualizado ? fh_(c.actualizado) : "",
  };
}

/* ===================== resúmenes para Claude =====================
   La hoja completa es muy grande para que el conector de Drive la baje entera.
   Estos tres CSV viven en la misma carpeta, se reescriben cada noche y traen solo
   lo necesario para el reporte diario: ventas de 90 días, totales por día y clientes. */
function resumenes_(ventas, clientes, hoy) {
  const ms = (f) => new Date(f + "T12:00:00-06:00").getTime();
  const DIA = 86400000, desde = ms(hoy) - 90 * DIA;
  const v90 = ventas.filter((v) => v.fecha && ms(v.fecha) >= desde)
    .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || num_(a.creado) - num_(b.creado));

  const ventasCsv = [["fecha", "hora", "monto", "pago", "canal", "cliente_id", "productos", "kg", "puntos"]];
  v90.forEach((v) => {
    const items = Array.isArray(v.items) ? v.items : [];
    const prods = (items.length ? items.map((i) => i.nombre) : [v.producto]).filter(Boolean).join(" + ").slice(0, 70);
    ventasCsv.push([v.fecha, v.creado ? Utilities.formatDate(new Date(Number(v.creado)), ZONA, "HH:mm") : "",
      Math.round(num_(v.monto)), v.pago || "", v.pago === "Otro" ? "Web" : "Tienda", v.clienteId || "", prods,
      Math.round(items.reduce((a, i) => a + num_(i.kg), 0) * 10) / 10, v.puntos != null ? num_(v.puntos) : ""]);
  });

  const dias = {};
  v90.forEach((v) => {
    const d = dias[v.fecha] || (dias[v.fecha] = { ventas: 0, n: 0, club: 0, web: 0 });
    d.ventas += num_(v.monto); d.n++; if (v.clienteId) d.club++; if (v.pago === "Otro") d.web += num_(v.monto);
  });
  const diasCsv = [["fecha", "ventas", "transacciones", "con_club", "ventas_web"]];
  Object.keys(dias).sort().forEach((f) => diasCsv.push([f, Math.round(dias[f].ventas), dias[f].n, dias[f].club, Math.round(dias[f].web)]));

  /* ritmo de compra con todas las ventas, no solo 90 días */
  const fechas = {};
  ventas.forEach((v) => { if (v.clienteId && v.fecha) (fechas[v.clienteId] = fechas[v.clienteId] || []).push(v.fecha); });
  const mediana = (a) => { if (!a.length) return ""; const s = a.slice().sort((x, y) => x - y), m = Math.floor(s.length / 2); return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2); };
  const clientesCsv = [["id", "nombre", "celular", "puntos", "compras_90d", "monto_90d", "ultima_compra", "dias_desde_ultima", "ciclo_dias", "atraso_dias"]];
  clientes.filter((c) => c.estado !== "DELETED").forEach((c) => {
    const f = Array.from(new Set(fechas[c.id] || [])).sort();
    const brechas = f.slice(1).map((d, i) => (ms(d) - ms(f[i])) / DIA).filter((b) => b > 0);
    const ult = f[f.length - 1] || "", desdeUlt = ult ? Math.round((ms(hoy) - ms(ult)) / DIA) : "";
    const ciclo = mediana(brechas);
    const de90 = v90.filter((v) => v.clienteId === c.id);
    clientesCsv.push([c.id, c.nombre || "", c.celular || "", num_(c.puntos), de90.length,
      Math.round(de90.reduce((a, v) => a + num_(v.monto), 0)), ult, desdeUlt, ciclo,
      ciclo !== "" && desdeUlt !== "" ? desdeUlt - ciclo : ""]);
  });
  clientesCsv.splice(1, clientesCsv.length, ...clientesCsv.slice(1).sort((a, b) => b[3] - a[3]));

  return { "resumen_ventas_90d.csv": ventasCsv, "resumen_dias_90d.csv": diasCsv, "resumen_clientes.csv": clientesCsv };
}
function guardarCsv_(ss, nombre, filas) {
  const campo = (x) => { const s = String(x == null ? "" : x); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const texto = filas.map((r) => r.map(campo).join(",")).join("\n");
  const carpeta = DriveApp.getFileById(ss.getId()).getParents().next();
  const it = carpeta.getFilesByName(nombre);
  if (it.hasNext()) it.next().setContent(texto);
  else carpeta.createFile(nombre, texto, MimeType.CSV);
}

/* ===================== actualizar por id =====================
   Se parte de lo que ya está en la hoja. Lo que sigue en Firebase se actualiza;
   si cambió, "editada" anota el día en que se vio el cambio. Lo que ya no está en
   Firebase se queda en la hoja con estado "borrada en el app", para el control. */
function fusionar_(sh, n, nuevas, hoy) {
  const cols = COLS[n];
  const previas = {};
  const ult = sh.getLastRow();
  if (ult > 1) {
    sh.getRange(2, 1, ult - 1, cols.length).getValues().forEach((r) => {
      const o = {}; cols.forEach((c, i) => (o[c] = r[i])); if (o.id) previas[o.id] = o;
    });
  }
  const tieneHuella = cols.indexOf("_huella") >= 0;
  const vistos = {};
  const out = nuevas.map((f) => {
    vistos[f.id] = true;
    const p = previas[f.id];
    if (tieneHuella) {
      f._huella = huella_(f);
      f.editada = p && p._huella && p._huella !== f._huella ? hoy : (p ? p.editada : "");
    }
    f.estado = "activa";
    return f;
  });
  Object.keys(previas).forEach((id) => {
    if (vistos[id]) return;
    const p = previas[id];
    if (String(p.estado).indexOf("borrada") !== 0) p.estado = "borrada en el app · vista " + hoy;
    out.push(p);
  });
  return out.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || String(a.id).localeCompare(String(b.id)));
}
function huella_(f) {
  const copia = {}; Object.keys(f).sort().forEach((k) => { if (k !== "editada" && k !== "estado" && k !== "_huella") copia[k] = f[k]; });
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(copia)));
}

/* ===================== hoja ===================== */
function pestana_(ss, n) {
  let sh = ss.getSheetByName(n);
  if (!sh) {
    sh = ss.insertSheet(n);
    sh.getRange(1, 1, 1, COLS[n].length).setValues([COLS[n]]).setFontWeight("bold");
    sh.setFrozenRows(1);
    const h = COLS[n].indexOf("_huella");
    if (h >= 0) sh.hideColumns(h + 1);
  }
  return sh;
}
function escribir_(sh, n, datos) {
  const cols = COLS[n];
  const vals = datos.map((o) => cols.map((c) => (o[c] === undefined || o[c] === null ? "" : o[c])));
  const ult = sh.getLastRow();
  /* las fechas van como texto AAAA-MM-DD: el formato se pone ANTES de escribir,
     si no Sheets las convierte en fecha a su manera */
  ["id", "fecha", "fecha_hora", "fecha_pago", "vence", "fecha_conteo", "desde", "fecha_registro", "celular",
   "ultimo_agradecimiento", "proxima_compra_estimada", "actualizado", "editada", "cliente_id", "venta_id"].forEach((c) => {
    const i = cols.indexOf(c);
    if (i >= 0) sh.getRange(2, i + 1, Math.max(vals.length, 1), 1).setNumberFormat("@");
  });
  if (vals.length) sh.getRange(2, 1, vals.length, cols.length).setValues(vals);
  if (ult > vals.length + 1) sh.getRange(vals.length + 2, 1, ult - vals.length - 1, cols.length).clearContent();
}
function proteger_(ss) {
  const yo = Session.getEffectiveUser();
  ss.getSheets().forEach((sh) => {
    const p = sh.getProtections(SpreadsheetApp.ProtectionType.SHEET)[0] || sh.protect();
    p.setDescription("Solo la copia diaria escribe aquí");
    p.addEditor(yo);
    p.removeEditors(p.getEditors().filter((u) => u.getEmail() !== yo.getEmail()));
    if (p.canDomainEdit()) p.setDomainEdit(false);
  });
}

/* ===================== Firestore (solo lectura) ===================== */
/* Sin llave: la cuenta de Patas pide un permiso temporal (1 hora) a nombre de la
   cuenta de servicio copia-sheets, que solo tiene "Cloud Datastore Viewer". Las
   lecturas de Firestore van con ese permiso, así que no pueden escribir nada.
   No existe ninguna llave guardada que se pueda filtrar. */
function token_() {
  const url = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + CUENTA_LECTURA + ":generateAccessToken";
  const r = UrlFetchApp.fetch(url, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken(), "x-goog-user-project": PROYECTO },
    payload: JSON.stringify({ scope: ["https://www.googleapis.com/auth/datastore"], lifetime: "3600s" }) });
  if (r.getResponseCode() !== 200) throw new Error("No se pudo obtener el permiso de lectura (" + r.getResponseCode() + "): " + r.getContentText().slice(0, 300));
  return JSON.parse(r.getContentText()).accessToken;
}
function listar_(token, col) {
  const base = "https://firestore.googleapis.com/v1/projects/" + PROYECTO + "/databases/" + BASE_DATOS +
               "/documents/tiendas/" + TIENDA + "/" + col + "?pageSize=300";
  const out = [];
  let pagina = "";
  do {
    const r = UrlFetchApp.fetch(base + (pagina ? "&pageToken=" + encodeURIComponent(pagina) : ""), {
      headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) throw new Error("Firestore " + col + " (" + r.getResponseCode() + "): " + r.getContentText().slice(0, 300));
    const j = JSON.parse(r.getContentText());
    (j.documents || []).forEach((d) => {
      const o = valorMapa_(d.fields || {});
      o.id = o.id || d.name.split("/").pop();
      out.push(o);
    });
    pagina = j.nextPageToken || "";
  } while (pagina);
  return out;
}
function valorMapa_(f) { const o = {}; Object.keys(f).forEach((k) => (o[k] = valor_(f[k]))); return o; }
function valor_(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return new Date(v.timestampValue).getTime();
  if ("nullValue" in v) return null;
  if ("mapValue" in v) return valorMapa_(v.mapValue.fields || {});
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(valor_);
  return null;
}

/* ===================== utilidades ===================== */
function num_(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function fh_(ms, respaldo) {
  if (ms && isFinite(Number(ms))) return Utilities.formatDate(new Date(Number(ms)), ZONA, "yyyy-MM-dd HH:mm");
  return respaldo || "";
}
