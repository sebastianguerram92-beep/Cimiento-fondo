import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import nodemailer from "nodemailer";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { acuse, confirmacion, enviar, recordatorio, reporte, conUsuraPublica, correoListo, type Fondo } from "../lib/correos.mts";

/*
  API de Cimiento. Los datos viven en Netlify Blobs (store "cimiento"), un blob JSON por colección.
  Ningún dato real vive en el repositorio: se cargan con /api/importar usando SETUP_KEY.

  Variables de entorno:
    INVITE_CODE      código del grupo para crear la primera contraseña (obligatoria)
    SESSION_SECRET   opcional: si falta, se genera una y se guarda en Blobs
    SETUP_KEY        opcional: sin ella, /api/importar solo funciona con el fondo vacío
    AUTOMATION_KEY   clave para /api/usura-auto (tarea mensual de la tasa de usura)
    GMAIL_USER       opcional: cuenta de Gmail que envía los avisos de pagos por validar
    GMAIL_APP_PASSWORD  opcional: contraseña de aplicación de esa cuenta de Gmail
    DRIVE_WEBHOOK_URL  opcional: URL de la app web de Apps Script que guarda los comprobantes en Drive (ver drive/guardar-comprobantes.gs)
    SITE_URL         opcional: link del sitio para los correos (por defecto URL de Netlify)
*/

const COLS = ["config", "miembros", "obligaciones", "pagos", "usura"] as const;
type Col = (typeof COLS)[number];
type Doc = Record<string, any>;
type Data = Record<string, Doc>;

const store = () => getStore({ name: "cimiento", consistency: "strong" });
const comprobantes = () => getStore({ name: "cimiento-comprobantes", consistency: "strong" });
const MAX_COMPROBANTE = 3 * 1024 * 1024;
const env = (k: string) => Netlify.env.get(k) || "";

async function leer(col: Col): Promise<Data> {
  return ((await store().get(col, { type: "json" })) as Data) || {};
}
async function escribir(col: Col, data: Data) {
  await store().setJSON(col, data);
}
/* Lee, cambia y guarda un blob JSON sin pisar cambios simultáneos: si otra persona guardó entre la
   lectura y la escritura (por ejemplo, dos integrantes registrando su pago a la vez, o un pago nuevo
   mientras se valida otro), se vuelve a leer y a aplicar el cambio. `fn` devuelve un mensaje de error
   para no guardar nada; debe poder repetirse sin efectos por fuera del objeto que recibe. */
async function actualizarBlob<T extends Doc>(st: ReturnType<typeof store>, key: string, fn: (data: T) => Promise<string | null> | string | null): Promise<string | null> {
  for (let i = 0; i < 12; i++) {
    const r = await st.getWithMetadata(key, { type: "json" });
    const data = ((r?.data as T) || ({} as T));
    const msg = await fn(data);
    if (msg) return msg;
    const w = r?.etag ? await st.setJSON(key, data, { onlyIfMatch: r.etag }) : r ? await st.setJSON(key, data) : await st.setJSON(key, data, { onlyIfNew: true });
    if (w.modified !== false) return null;
    await new Promise((ok) => setTimeout(ok, 40 + Math.random() * 120 * (i + 1)));
  }
  throw new Error("Hay muchos cambios al mismo tiempo. Vuelve a intentarlo en un momento.");
}
const actualizar = (col: Col, fn: (data: Data) => Promise<string | null> | string | null) => actualizarBlob<Data>(store(), col, fn);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const error = (msg: string, status = 400) => json({ error: msg }, status);

/* ---------- Criptografía ---------- */
const enc = new TextEncoder();
const b64u = (buf: ArrayBuffer | Uint8Array) =>
  Buffer.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).toString("base64url");

async function hashPass(pass: string, saltB64?: string) {
  const salt = saltB64 ? Buffer.from(saltB64, "base64url") : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 210000 }, key, 256);
  return `pbkdf2$${b64u(salt)}$${b64u(bits)}`;
}
async function verificarPass(pass: string, guardado: string) {
  const [, salt] = String(guardado || "").split("$");
  if (!salt) return false;
  const nuevo = await hashPass(pass, salt);
  return igual(nuevo, guardado);
}
function igual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
let secretoCache = "";
async function secretoSesion() {
  if (env("SESSION_SECRET")) return env("SESSION_SECRET");
  if (secretoCache) return secretoCache;
  // Sin variable de entorno: se genera una vez y se guarda en Blobs (nunca sale del servidor).
  const st = getStore({ name: "cimiento-sistema", consistency: "strong" });
  let s = (await st.get("session-secret")) as string | null;
  if (!s) {
    s = b64u(crypto.getRandomValues(new Uint8Array(48)));
    await st.set("session-secret", s, { onlyIfNew: true });
    s = ((await st.get("session-secret")) as string) || s;
  }
  return (secretoCache = s);
}
async function hmac(data: string) {
  const secret = await secretoSesion();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
const DIAS_SESION = 30;
async function crearToken(id: string, v: number) {
  const payload = b64u(enc.encode(JSON.stringify({ id, v, exp: Date.now() + DIAS_SESION * 86400000 })));
  return `${payload}.${await hmac(payload)}`;
}
async function leerToken(req: Request): Promise<{ id: string; v: number } | null> {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [payload, firma] = t.split(".");
  if (!payload || !firma || !igual(await hmac(payload), firma)) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, "base64url").toString());
    return d.exp > Date.now() ? { id: d.id, v: d.v || 0 } : null;
  } catch {
    return null;
  }
}

/* ---------- Face ID / huella (passkeys WebAuthn) ----------
  Cada dispositivo registra una llave (passkey) ligada al integrante. El reto que firma el
  dispositivo va firmado por el servidor (HMAC) y se marca como usado, así no hace falta guardar sesión.
  Las llaves viven en Blobs "cimiento-sistema/passkeys": { [credId]: { miembro, publicKey, counter, ... } }. */
const sistema = () => getStore({ name: "cimiento-sistema", consistency: "strong" });
type Llave = { miembro: string; publicKey: string; counter: number; transports?: any[]; creada: string; usada?: string; equipo?: string };
async function leerLlaves(): Promise<Record<string, Llave>> {
  return ((await sistema().get("passkeys", { type: "json" })) as Record<string, Llave>) || {};
}
const actualizarLlaves = (fn: (l: Record<string, Llave>) => string | null) => actualizarBlob<Record<string, Llave>>(sistema(), "passkeys", fn);
const RETO_MIN = 5;
async function firmarReto(reto: string, tipo: string, miembro = "") {
  const exp = Date.now() + RETO_MIN * 60000;
  return { reto, exp, firma: await hmac(`reto:${tipo}:${reto}:${exp}:${miembro}`) };
}
async function validarReto(b: Doc, tipo: string, miembro = "") {
  const { reto, exp, firma } = b || {};
  if (!reto || !firma || !(Number(exp) > Date.now())) return false;
  if (!igual(await hmac(`reto:${tipo}:${reto}:${exp}:${miembro}`), String(firma))) return false;
  // Un reto solo sirve una vez.
  const r = await sistema().set(`reto-usado/${String(reto).slice(0, 128)}`, String(exp), { onlyIfNew: true });
  return r.modified !== false;
}
const rp = (url: URL) => ({ rpID: url.hostname, origin: url.origin });

/* ---------- Utilidades ---------- */
const publicoMiembro = (m: Doc) => {
  const { passHash, sesionV, ...resto } = m;
  return { ...resto, tienePass: !!passHash };
};
const tieneRol = (m: Doc | undefined, r: string) => !!m && ((m.roles || []).includes("admin") || (m.roles || []).includes(r));
const idValido = (s: string) => /^[A-Za-z0-9_-]{1,64}$/.test(s);
const esClave = (req: Request, nombre: string, valor: string) => !!valor && igual(req.headers.get(nombre) || "", valor);

async function usuarioActual(req: Request) {
  const tok = await leerToken(req);
  if (!tok) return null;
  const miembros = await leer("miembros");
  const m = miembros[tok.id];
  if (!m || !m.passHash || (m.sesionV || 0) !== tok.v) return null;
  return { id: tok.id, m, miembros };
}

async function estadoCompleto() {
  const out: Record<string, Data> = {};
  for (const c of COLS) out[c] = await leer(c);
  out.miembros = Object.fromEntries(Object.entries(out.miembros).map(([id, m]) => [id, publicoMiembro(m)]));
  return out;
}

/* ---------- Reglas de escritura ---------- */
const CAMPOS_SALDO = ["saldo", "saldoFecha", "saldoIncluye", "invertidoAlternativas", "posiciones"];

type Aviso = () => Promise<boolean>;
// El acuse a quien pagó no cuenta para el mensaje "le llegó un correo a quien valida".
const enviarAcuse = async (miembros: Data, pago: Doc, detalle = "", reenvio = false, copiaA = "") => {
  const c = acuse({ miembros } as Fondo, pago, detalle, reenvio);
  if (c && copiaA && !c.para.includes(copiaA)) c.para.push(copiaA);
  if (c) await enviar(c).catch((e) => console.error("Acuse de pago", e));
  return false;
};
const cop = (n: number) => "$" + Math.round(n).toLocaleString("es-CO");
const MESES = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];
const mesNombre = (p: string) => { const [y, m] = p.split("-").map(Number); return `${MESES[m - 1] || p} ${y}`; };

// Correo a quienes validan pagos (gestor o administrador con email registrado).
async function avisarPago(miembros: Data, id: string, pago: Doc, comprobante: { bytes: Uint8Array; tipo: string } | null, detalle = "") {
  const user = env("GMAIL_USER"), pass = env("GMAIL_APP_PASSWORD").replace(/\s+/g, "");
  if (!user || !pass) return false;
  const destinos = Object.values(miembros).filter((m) => m.email && ((m.roles || []).includes("validador") || (m.roles || []).includes("gestor"))).map((m) => m.email);
  if (!destinos.length) return false;
  const quien = miembros[pago.miembro]?.nombre || pago.miembro;
  const sitio = env("SITE_URL") || env("URL") || "https://cimiento-fondo.netlify.app";
  const tipo = pago.tipo === "interes" ? "intereses de mora" : "aporte";
  const t = nodemailer.createTransport({ service: "gmail", auth: { user, pass } });
  await t.sendMail({
    from: `Cimiento <${user}>`,
    to: destinos.join(", "),
    subject: `Pago por validar: ${quien}, ${cop(pago.monto)}${detalle ? " (ponerse al día)" : ` (${mesNombre(pago.periodo)})`}`,
    text: `${detalle ? `${quien} registró un pago para ponerse al día por ${cop(pago.monto)}, transferido el ${pago.fecha}:\n${detalle}\n\nEn Gestión aparece como un pago por cada concepto; valídalos todos si el total entró.` : `${quien} registró un pago de ${tipo} de ${mesNombre(pago.periodo)} por ${cop(pago.monto)}, transferido el ${pago.fecha}${pago.referencia ? " (ref. " + pago.referencia + ")" : ""}.`}\n\nRevisa que el dinero haya entrado a la cuenta y valídalo o recházalo en ${sitio}/#gestion\n\n${comprobante ? "El pantallazo de la consignación va adjunto." : "No adjuntó pantallazo."}`,
    attachments: comprobante ? [{ filename: `comprobante-${id}.${comprobante.tipo.split("/")[1]}`, content: Buffer.from(comprobante.bytes), contentType: comprobante.tipo }] : [],
  });
  return true;
}

// Llama a la app web de Apps Script (drive/guardar-comprobantes.gs) y guarda el enlace a la carpeta de la persona.
async function llamarDrive(miembros: Data, miembroId: string, extra: Doc): Promise<Doc> {
  const url = env("DRIVE_WEBHOOK_URL");
  if (!url) throw new Error("Drive aún no está conectado");
  const m = miembros[miembroId] || {};
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ integrante: m.nombre || miembroId, email: m.email || "", ...extra }),
    redirect: "follow",
  });
  if (!res.ok) throw new Error("Drive respondió " + res.status);
  const out = await res.json().catch(() => ({}));
  if (!out.ok) throw new Error("Drive: " + (out.error || "sin respuesta"));
  const carpeta = String(out.carpetaUrl || "");
  if (/^https:\/\/drive\.google\.com\//.test(carpeta) && m.driveCarpeta !== carpeta)
    await actualizar("miembros", (data) => (data[miembroId] ? ((data[miembroId].driveCarpeta = carpeta), null) : "no existe"));
  return { ...out, carpetaUrl: carpeta };
}

// Copia del comprobante en Drive: <carpeta del fondo>/<carpeta del integrante>/<AAAA-MM Mes>.ext
async function guardarEnDrive(miembros: Data, id: string, pago: Doc, comprobante: { bytes: Uint8Array; tipo: string }) {
  if (!env("DRIVE_WEBHOOK_URL")) return;
  const ext = comprobante.tipo.split("/")[1] === "jpeg" ? "jpg" : comprobante.tipo.split("/")[1];
  const mes = mesNombre(pago.periodo).split(" ")[0];
  const nombreArchivo = `${pago.periodo} ${mes.charAt(0).toUpperCase()}${mes.slice(1)}${pago.tipo === "interes" ? " - intereses" : ""}`;
  await llamarDrive(miembros, pago.miembro, { nombreArchivo, extension: ext, mime: comprobante.tipo, archivo: Buffer.from(comprobante.bytes).toString("base64") });
  await actualizar("pagos", (pagos) => (pagos[id] ? ((pagos[id].enDrive = true), null) : "no existe"));
}

async function guardarDoc(yo: { id: string; m: Doc; miembros: Data }, col: Col, id: string, body: Doc, avisos: Aviso[]): Promise<string | null> {
  const admin = tieneRol(yo.m, "admin");
  const gestor = tieneRol(yo.m, "gestor");

  if (col === "pagos") {
    const existe = !!(await leer("pagos"))[id];
    if (!existe) {
      if (body.miembro !== yo.id && !gestor) return "Solo puedes registrar tus propios pagos";
      const monto = Number(body.monto);
      if (!(monto > 0) && !Array.isArray(body.partes)) return "Monto inválido";
      let comprobante: { bytes: Uint8Array; tipo: string } | null = null;
      if (body.comprobante) {
        const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.comprobante));
        if (!m) return "El comprobante debe ser una imagen";
        const bytes = new Uint8Array(Buffer.from(m[2], "base64"));
        if (bytes.length > MAX_COMPROBANTE) return "La imagen del comprobante es muy grande";
        comprobante = { bytes, tipo: m[1] };
      }
      // El pantallazo se guarda antes que el registro; onlyIfNew evita reemplazar el de otro pago.
      const subir = async (pid: string) => {
        const r = await comprobantes().set(pid, comprobante!.bytes, { onlyIfNew: true, metadata: { tipo: comprobante!.tipo, miembro: body.miembro } });
        return r.modified !== false;
      };
      // Ponerse al día: un solo pantallazo para varias cuotas vencidas más los intereses (un registro por concepto).
      if (Array.isArray(body.partes) && body.partes.length) {
        const partes = body.partes.slice(0, 24).map((x: Doc) => ({ tipo: x.tipo === "interes" ? "interes" : "aporte", periodo: String(x.periodo || "").slice(0, 7), monto: Math.round(Number(x.monto)) })).filter((x: Doc) => x.monto > 0 && /^\d{4}-\d{2}$/.test(x.periodo));
        if (!partes.length) return "Monto inválido";
        if (!comprobante) return "Sube el pantallazo de la consignación";
        const grupo = id, fecha = String(body.fecha || "").slice(0, 10), creado = new Date().toISOString();
        const ids = partes.map((_: Doc, i: number) => (i === 0 ? id : `${id}-${i + 1}`));
        for (const pid of ids) if (!(await subir(pid))) return "Pago duplicado";
        const nuevos: Data = {};
        const msg = await actualizar("pagos", (data) => {
          if (ids.some((pid: string) => data[pid])) return "Pago duplicado";
          partes.forEach((x: Doc, i: number) => { data[ids[i]] = nuevos[ids[i]] = { miembro: body.miembro, ...x, fecha, referencia: "", estado: "pendiente", creado, creadoPor: yo.id, comprobante: true, grupo }; });
          return null;
        });
        if (msg) return msg;
        const total = partes.reduce((t: number, x: Doc) => t + x.monto, 0);
        const detalle = partes.map((x: Doc) => `• ${x.tipo === "interes" ? "Intereses de mora" : "Aporte de " + mesNombre(x.periodo)}: ${cop(x.monto)}`).join("\n");
        avisos.push(() => avisarPago(yo.miembros, id, { ...nuevos[id], monto: total }, comprobante, detalle));
        avisos.push(() => enviarAcuse(yo.miembros, { ...nuevos[id], monto: total }, detalle));
        for (const pid of ids) avisos.push(() => guardarEnDrive(yo.miembros, pid, nuevos[pid], comprobante!).then(() => false));
        return null;
      }
      if (comprobante && !(await subir(id))) return "Pago duplicado";
      const pago: Doc = {
        miembro: body.miembro,
        tipo: body.tipo === "interes" ? "interes" : "aporte",
        periodo: String(body.periodo || "").slice(0, 7),
        monto,
        fecha: String(body.fecha || "").slice(0, 10),
        referencia: String(body.referencia || "").slice(0, 120),
        estado: gestor && body.estado === "validado" ? "validado" : "pendiente",
        creado: new Date().toISOString(),
        creadoPor: yo.id,
        comprobante: !!comprobante,
      };
      const msg = await actualizar("pagos", (data) => (data[id] ? "Pago duplicado" : ((data[id] = pago), null)));
      if (msg) return msg;
      if (pago.estado === "pendiente") {
        avisos.push(() => avisarPago(yo.miembros, id, pago, comprobante));
        avisos.push(() => enviarAcuse(yo.miembros, pago));
      }
      if (comprobante) avisos.push(() => guardarEnDrive(yo.miembros, id, pago, comprobante!).then(() => false));
      return null;
    }
    if (!gestor && !tieneRol(yo.m, "validador")) return "Solo quien valida pagos puede hacerlo";
    if (!["pendiente", "validado", "rechazado"].includes(body.estado)) return "Estado inválido";
    let antes = "", despues: Doc = {};
    const msg = await actualizar("pagos", (data) => {
      const previo = data[id];
      if (!previo) return "El pago ya no existe";
      antes = previo.estado;
      data[id] = despues = { ...previo, estado: body.estado, validadoPor: yo.id, validadoEn: new Date().toISOString() };
      return null;
    });
    if (msg) return msg;
    if (antes !== body.estado) {
      const c = confirmacion({ miembros: yo.miembros } as Fondo, despues);
      if (c) avisos.push(() => enviar(c));
    }
    return null;
  }
  if (col === "miembros") {
    if (!admin) return "Solo el administrador cambia integrantes";
    if (id === yo.id && !(body.roles || []).includes("admin")) return "No puedes quitarte el rol de administrador";
    const { passHash, sesionV, tienePass, driveCarpeta, ...limpio } = body;
    return actualizar("miembros", (data) => {
      const previo = data[id];
      data[id] = { ...limpio, ...(previo?.passHash ? { passHash: previo.passHash } : {}), ...(previo?.driveCarpeta ? { driveCarpeta: previo.driveCarpeta } : {}), sesionV: previo?.sesionV || 0 };
      return null;
    });
  }
  if (col === "config") {
    if (!gestor) return "Sin permiso";
    return actualizar("config", (data) => {
      if (admin) data[id] = body;
      else {
        const nuevo = { ...(data[id] || {}) };
        for (const k of CAMPOS_SALDO) if (k in body) nuevo[k] = body[k];
        data[id] = nuevo;
      }
      return null;
    });
  }
  // obligaciones, usura
  if (!gestor) return "Sin permiso";
  return actualizar(col, (data) => ((data[id] = body), null));
}

/* ---------- Rutas ---------- */
export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  const partes = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const ruta = partes[0] || "";
  const leerBody = async () => {
    try {
      return await req.json();
    } catch {
      return {};
    }
  };

  try {
    // Directorio para la pantalla de entrada: solo nombres y si ya tiene contraseña.
    if (ruta === "directorio" && req.method === "GET") {
      const miembros = await leer("miembros");
      return json(
        Object.entries(miembros)
          .map(([id, m]) => ({ id, nombre: m.nombre, tienePass: !!m.passHash }))
          .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)))
      );
    }

    // Tablero público: lo que ve cualquiera con el link, sin referencias ni comprobantes.
    if (ruta === "publico" && req.method === "GET") {
      const e = await estadoCompleto();
      e.miembros = Object.fromEntries(Object.entries(e.miembros).map(([id, m]) => [id, { nombre: m.nombre, roles: m.roles || [], tienePass: m.tienePass }]));
      e.pagos = Object.fromEntries(
        Object.entries(e.pagos)
          .filter(([, p]) => p.estado === "validado" || p.estado === "pendiente") // los pendientes, para mostrar "En validación"
          .map(([id, p]) => [id, { miembro: p.miembro, tipo: p.tipo, periodo: p.periodo, monto: p.monto, fecha: p.fecha, estado: p.estado }])
      );
      return json(e);
    }

    if (ruta === "entrar" && req.method === "POST") {
      const { id, pass } = await leerBody();
      const miembros = await leer("miembros");
      const m = miembros[id];
      if (!m || !m.passHash || !(await verificarPass(String(pass || ""), m.passHash)))
        return error("La contraseña no coincide. Si la olvidaste, pide al administrador que la reinicie.", 401);
      return json({ token: await crearToken(id, m.sesionV || 0), id });
    }

    if (ruta === "crear-clave" && req.method === "POST") {
      const { id, pass, codigo } = await leerBody();
      if (!env("INVITE_CODE") || !igual(String(codigo || "").trim(), env("INVITE_CODE")))
        return error("El código del grupo no es correcto. Pídeselo al administrador.", 401);
      if (String(pass || "").length < 8) return error("La contraseña debe tener al menos 8 caracteres.");
      const passHash = await hashPass(String(pass));
      let v = 0;
      const msg = await actualizar("miembros", (miembros) => {
        const m = miembros[id];
        if (!m) return "Integrante no encontrado";
        if (m.passHash) return "Ya tienes contraseña. Si la olvidaste, pide al administrador que la reinicie.";
        m.passHash = passHash;
        v = m.sesionV = (m.sesionV || 0) + 1;
        return null;
      });
      if (msg) return error(msg, msg.startsWith("Ya") ? 409 : 404);
      return json({ token: await crearToken(id, v), id });
    }

    // Carga inicial y respaldo, protegidos con SETUP_KEY.
    if (ruta === "importar" && req.method === "POST") {
      // Sin SETUP_KEY, solo se permite la carga inicial (cuando aún no hay integrantes).
      const permitido = env("SETUP_KEY") ? esClave(req, "x-setup-key", env("SETUP_KEY")) : Object.keys(await leer("miembros")).length === 0;
      if (!permitido) return error("No autorizado", 401);
      const body = await leerBody();
      const hechos: Record<string, number> = {};
      for (const c of COLS) {
        if (body[c] && typeof body[c] === "object") {
          let data: Data = body[c];
          if (c === "miembros") {
            const previos = await leer("miembros");
            data = Object.fromEntries(
              Object.entries(data).map(([id, m]) => {
                const { passHash, sesionV, tienePass, ...limpio } = m as Doc;
                const p = previos[id];
                return [id, { ...limpio, ...(p?.passHash ? { passHash: p.passHash } : {}), sesionV: p?.sesionV || 0 }];
              })
            );
          }
          await escribir(c, data);
          hechos[c] = Object.keys(data).length;
        }
      }
      return json({ ok: true, hechos });
    }

    // Tasa de usura desde la tarea mensual automática.
    if (ruta === "usura-auto" && req.method === "POST") {
      if (!esClave(req, "x-automation-key", env("AUTOMATION_KEY"))) return error("No autorizado", 401);
      const { mes, tasaEA, fuente, url: fuenteUrl } = await leerBody();
      const t = Number(tasaEA);
      if (!/^\d{4}-\d{2}$/.test(String(mes)) || !(t > 0 && t < 100)) return error("Datos inválidos");
      await actualizar("usura", (data) => { data[mes] = { tasaEA: t, fuente: String(fuente || "").slice(0, 120), url: String(fuenteUrl || "").slice(0, 300), cargada: new Date().toISOString(), por: "automatico" }; return null; });
      return json({ ok: true });
    }

    // Entrar con Face ID / huella: no hace falta elegir el nombre, la llave dice quién es.
    if (ruta === "passkey-opciones" && req.method === "POST") {
      const { rpID } = rp(url);
      const op = await generateAuthenticationOptions({ rpID, userVerification: "required", timeout: 60000 });
      return json({ opciones: op, ...(await firmarReto(op.challenge, "entrar")) });
    }
    if (ruta === "passkey-entrar" && req.method === "POST") {
      const b = await leerBody();
      if (!(await validarReto(b, "entrar"))) return error("El intento venció. Vuelve a intentarlo.", 401);
      const llaves = await leerLlaves();
      const llave = llaves[String(b.respuesta?.id || "")];
      if (!llave) return error("Este dispositivo no tiene Face ID o huella activado en Cimiento. Entra con tu contraseña y actívalo en Mi parte.", 401);
      const { rpID, origin } = rp(url);
      const v = await verifyAuthenticationResponse({
        response: b.respuesta, expectedChallenge: b.reto, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: b.respuesta.id, publicKey: new Uint8Array(Buffer.from(llave.publicKey, "base64url")), counter: llave.counter, transports: llave.transports },
      }).catch(() => ({ verified: false }) as any);
      if (!v.verified) return error("No pudimos verificar tu Face ID o huella.", 401);
      const miembros = await leer("miembros");
      const m = miembros[llave.miembro];
      if (!m || !m.passHash) return error("Tu contraseña fue reiniciada. Entra con la nueva contraseña y vuelve a activar Face ID o huella.", 401);
      const credId = String(b.respuesta.id);
      await actualizarLlaves((l) => { if (l[credId]) { l[credId].counter = v.authenticationInfo.newCounter; l[credId].usada = new Date().toISOString(); } return null; });
      return json({ token: await crearToken(llave.miembro, m.sesionV || 0), id: llave.miembro });
    }

    // Desde aquí, todo requiere sesión.
    const yo = await usuarioActual(req);
    if (!yo) return error("Sesión vencida", 401);

    if (ruta === "exportar" && req.method === "GET") {
      if (!tieneRol(yo.m, "admin")) return error("Solo el administrador", 403);
      return json(await estadoCompleto());
    }

    if (ruta === "estado" && req.method === "GET") {
      const e = await estadoCompleto();
      if (!tieneRol(yo.m, "admin"))
        e.miembros = Object.fromEntries(Object.entries(e.miembros).map(([id, m]) => { const { email, ...resto } = m; return [id, id === yo.id ? m : resto]; }));
      return json({ yo: yo.id, driveActivo: !!env("DRIVE_WEBHOOK_URL"), ...e });
    }

    if (ruta === "comprobante" && partes[1] && req.method === "GET") {
      const id = partes[1];
      const pago = (await leer("pagos"))[id];
      if (!pago || !idValido(id)) return error("No existe", 404);
      if (pago.miembro !== yo.id && !["gestor", "supervisor", "validador"].some((r) => tieneRol(yo.m, r))) return error("Sin permiso", 403);
      const r = await comprobantes().getWithMetadata(id, { type: "arrayBuffer" });
      if (!r) return error("Sin comprobante", 404);
      return new Response(r.data as ArrayBuffer, { headers: { "content-type": String(r.metadata?.tipo || "image/jpeg"), "cache-control": "private, no-store" } });
    }

    // Activar Face ID / huella en este dispositivo (requiere haber entrado con contraseña).
    if (ruta === "passkey-registro-opciones" && req.method === "POST") {
      const { rpID } = rp(url);
      const llaves = await leerLlaves();
      const op = await generateRegistrationOptions({
        rpName: "Cimiento", rpID, userName: String(yo.m.nombre || yo.id), userDisplayName: String(yo.m.nombre || yo.id),
        userID: enc.encode(yo.id), attestationType: "none", timeout: 60000,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        excludeCredentials: Object.entries(llaves).filter(([, l]) => l.miembro === yo.id).map(([id, l]) => ({ id, transports: l.transports })),
      });
      return json({ opciones: op, ...(await firmarReto(op.challenge, "registro", yo.id)) });
    }
    if (ruta === "passkey-registrar" && req.method === "POST") {
      const b = await leerBody();
      if (!(await validarReto(b, "registro", yo.id))) return error("El intento venció. Vuelve a intentarlo.", 401);
      const { rpID, origin } = rp(url);
      const v = await verifyRegistrationResponse({ response: b.respuesta, expectedChallenge: b.reto, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true })
        .catch(() => ({ verified: false }) as any);
      if (!v.verified || !v.registrationInfo) return error("No se pudo activar Face ID o huella en este dispositivo.", 400);
      const c = v.registrationInfo.credential;
      await actualizarLlaves((l) => { l[c.id] = { miembro: yo.id, publicKey: b64u(c.publicKey), counter: c.counter, transports: c.transports, creada: new Date().toISOString(), equipo: String(b.equipo || "").slice(0, 80) }; return null; });
      return json({ ok: true });
    }
    if (ruta === "passkeys" && req.method === "GET") {
      const llaves = await leerLlaves();
      return json(Object.entries(llaves).filter(([, l]) => l.miembro === yo.id).map(([id, l]) => ({ id, creada: l.creada, usada: l.usada || "", equipo: l.equipo || "" })));
    }
    if (ruta === "passkey-borrar" && req.method === "POST") {
      const { id } = await leerBody();
      const msg = await actualizarLlaves((l) => { if (!l[id] || l[id].miembro !== yo.id) return "No existe"; delete l[id]; return null; });
      if (msg) return error(msg, 404);
      return json({ ok: true });
    }

    if (ruta === "clave" && req.method === "POST") {
      const { actual, nueva } = await leerBody();
      if (!(await verificarPass(String(actual || ""), yo.m.passHash))) return error("La contraseña actual no coincide", 401);
      if (String(nueva || "").length < 8) return error("La contraseña debe tener al menos 8 caracteres.");
      const passHash = await hashPass(String(nueva));
      let v = 0;
      await actualizar("miembros", (miembros) => { miembros[yo.id].passHash = passHash; v = miembros[yo.id].sesionV = (miembros[yo.id].sesionV || 0) + 1; return null; });
      return json({ token: await crearToken(yo.id, v) });
    }

    // Vuelve a mandar a quien valida el correo de un pago por validar (por ejemplo, si el primero falló).
    // No crea otro registro: usa el mismo pago y su pantallazo.
    if (ruta === "reenviar-aviso" && req.method === "POST") {
      const { id } = await leerBody();
      const pagos = await leer("pagos");
      const pago = pagos[String(id || "")];
      if (!pago || !idValido(String(id))) return error("No existe", 404);
      if (pago.miembro !== yo.id && !tieneRol(yo.m, "gestor")) return error("Sin permiso", 403);
      if (pago.estado !== "pendiente") return error("Ese pago ya no está por validar");
      // Ponerse al día: un correo por todo el grupo, con el detalle de cada concepto.
      const grupo = pago.grupo ? Object.entries(pagos).filter(([, p]) => p.grupo === pago.grupo && p.estado === "pendiente") : [[String(id), pago] as [string, Doc]];
      const [idBase, base] = grupo[0];
      const r = base.comprobante ? await comprobantes().getWithMetadata(idBase, { type: "arrayBuffer" }) : null;
      const comp = r ? { bytes: new Uint8Array(r.data as ArrayBuffer), tipo: String(r.metadata?.tipo || "image/jpeg") } : null;
      const total = grupo.reduce((t, [, p]) => t + Number(p.monto), 0);
      const detalle = pago.grupo ? grupo.map(([, x]) => `• ${x.tipo === "interes" ? "Intereses de mora" : "Aporte de " + mesNombre(x.periodo)}: ${cop(x.monto)}`).join("\n") : "";
      try {
        if (!(await avisarPago(yo.miembros, idBase, { ...base, monto: total }, comp, detalle))) return error("No hay a quién avisar: falta el correo de quien valida o la configuración de Gmail", 400);
      } catch (e: any) {
        console.error("Reenviar aviso", e);
        return error("No se pudo enviar el correo: " + (e?.message || e), 502);
      }
      // Copia a quien pagó (y a quien reenvía, si es otra persona).
      await enviarAcuse(yo.miembros, { ...base, monto: total }, detalle, true, yo.id !== base.miembro ? String(yo.m.email || "") : "");
      return json({ ok: true });
    }

    // Enlace a la carpeta de Drive de quien pregunta (la crea/comparte si hace falta).
    if (ruta === "mi-drive" && req.method === "POST") {
      if (yo.m.driveCarpeta) return json({ url: yo.m.driveCarpeta });
      if (!env("DRIVE_WEBHOOK_URL")) return error("Drive aún no está conectado", 400);
      try { return json({ url: (await llamarDrive(yo.miembros, yo.id, { accion: "carpeta" })).carpetaUrl }); }
      catch (e) { console.error("Drive", e); return error("No pudimos abrir Drive. Intenta más tarde.", 502); }
    }

    // Envía a Drive los comprobantes que aún no estén allá (por ejemplo, los subidos antes de conectar Drive).
    if (ruta === "drive-sincronizar" && req.method === "POST") {
      if (!tieneRol(yo.m, "admin")) return error("Solo el administrador", 403);
      if (!env("DRIVE_WEBHOOK_URL")) return error("Drive aún no está conectado (falta DRIVE_WEBHOOK_URL en Netlify)");
      const pendientes = Object.entries(await leer("pagos")).filter(([, p]) => p.comprobante && !p.enDrive);
      let ok = 0, fallos = 0;
      for (const [id, p] of pendientes.slice(0, 20)) {
        try {
          const r = await comprobantes().getWithMetadata(id, { type: "arrayBuffer" });
          if (!r) continue;
          await guardarEnDrive(yo.miembros, id, p, { bytes: new Uint8Array(r.data as ArrayBuffer), tipo: String(r.metadata?.tipo || "image/jpeg") });
          ok++;
        } catch (e) { console.error("Drive", e); fallos++; }
      }
      // De paso, prepara y comparte la carpeta de cada integrante para su enlace en "Mi parte".
      let carpetas = 0;
      for (const id of Object.keys(yo.miembros)) {
        try { await llamarDrive(yo.miembros, id, { accion: "carpeta" }); carpetas++; } catch (e) { console.error("Drive carpeta", id, e); }
      }
      return json({ ok, fallos, carpetas, quedan: Math.max(0, pendientes.length - 20) });
    }

    // Envía al administrador un ejemplo de cada correo automático (no le llega a nadie más).
    if (ruta === "correos-prueba" && req.method === "POST") {
      if (!tieneRol(yo.m, "admin")) return error("Solo el administrador", 403);
      if (!yo.m.email) return error("Guarda primero tu correo en Integrantes y roles", 400);
      if (!correoListo()) return error("Falta configurar el correo de Gmail en Netlify", 400);
      const f = await conUsuraPublica((await estadoCompleto()) as unknown as Fondo);
      const c = Object.assign({ diaInicio: 1, diaFin: 5 }, f.config.fondo || {});
      const hoy = new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10);
      const obls = Object.values(f.obligaciones).sort((a: any, b: any) => a.vence.localeCompare(b.vence)) as Doc[];
      const prox = obls.find((o) => o.vence >= hoy), ult = [...obls].reverse().find((o) => o.vence < hoy);
      const dia = (d: string, n: number) => d.slice(0, 8) + String(n).padStart(2, "0");
      const diaSiguiente = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
      const mio = (l: any[]) => l.find((x) => x.para[0] === yo.m.email) || l[0];
      // Para el ejemplo del recordatorio: los pagos reales, menos los del mes que se cobra (como si aún no hubieran pagado).
      const sinPagos = { ...f, pagos: Object.fromEntries(Object.entries(f.pagos).filter(([, p]) => !prox || p.periodo !== prox.periodo)) } as Fondo;
      const ejemplos = [
        prox && mio(recordatorio(sinPagos, dia(prox.vence, c.diaInicio), false)),
        prox && mio(recordatorio(sinPagos, dia(prox.vence, c.diaFin - 1), true)),
        // Reporte del mes que se está cobrando, tal como saldría el día siguiente a su vencimiento
        // (antes usaba el día 6 del mes del último vencimiento, y con cuotas viejas que vencían a fin de mes
        // terminaba mostrando un mes anterior, por ejemplo septiembre).
        (prox || ult) && reporte(f, diaSiguiente((prox || ult)!.vence)).find((x) => x.tipo === "reporte"),
      ].filter(Boolean) as any[];
      let n = 0;
      for (const e of ejemplos) { await enviar({ ...e, para: [yo.m.email], asunto: "[Ejemplo] " + e.asunto }); n++; }
      return json({ ok: true, enviados: n, a: yo.m.email });
    }

    if (ruta === "reiniciar-clave" && req.method === "POST") {
      if (!tieneRol(yo.m, "admin")) return error("Solo el administrador", 403);
      const { id } = await leerBody();
      const msg = await actualizar("miembros", (miembros) => { if (!miembros[id]) return "No existe"; delete miembros[id].passHash; miembros[id].sesionV = (miembros[id].sesionV || 0) + 1; return null; });
      if (msg) return error(msg, 404);
      // Reiniciar la contraseña también apaga su Face ID / huella en todos los dispositivos.
      await actualizarLlaves((l) => { for (const [k, x] of Object.entries(l)) if (x.miembro === id) delete l[k]; return null; });
      return json({ ok: true });
    }

    if (ruta === "doc" && partes.length === 3) {
      const col = partes[1] as Col, id = partes[2];
      if (!COLS.includes(col) || !idValido(id)) return error("Ruta inválida", 404);
      if (req.method === "PUT") {
        const avisos: Aviso[] = [];
        const msg = await guardarDoc(yo, col, id, await leerBody(), avisos);
        if (msg) return error(msg, 403);
        let aviso = "";
        for (const a of avisos) {
          try { if (await a()) aviso = "enviado"; else if (!aviso) aviso = "sin-correo"; } catch (e: any) { console.error("Aviso de pago", e); if (aviso !== "enviado") aviso = "fallo"; }
        }
        return json({ ok: true, aviso });
      }
      if (req.method === "DELETE") {
        if (!["obligaciones", "usura"].includes(col) || !tieneRol(yo.m, "gestor")) return error("Sin permiso", 403);
        await actualizar(col, (data) => (delete data[id], null));
        return json({ ok: true });
      }
    }

    return error("No encontrado", 404);
  } catch (e: any) {
    console.error(e);
    return error("Error del servidor: " + (e?.message || e), 500);
  }
};

export const config: Config = { path: "/api/*" };
