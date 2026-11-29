/**
 * Cimiento: guarda en Google Drive el pantallazo de cada aporte enviado a validar.
 * Estructura: <carpeta del fondo>/<carpeta del integrante>/<AAAA-MM Mes>.jpg
 *   p. ej. Sebastián Guerra/2026-12 Diciembre.jpg  ·  intereses: 2026-12 Diciembre - intereses.jpg
 *
 * Usa la carpeta que ya existe para cada persona. La busca sin importar mayúsculas ni tildes,
 * por nombre completo ("Sebastián Guerra") o solo por nombre ("Sebastian"). Solo si no encuentra
 * ninguna crea una nueva con el nombre completo.
 *
 * Cada persona ve su propia carpeta desde la app ("Ver mis comprobantes en Drive"). El script le
 * da permiso de lector a su correo registrado en Cimiento, solo sobre su carpeta.
 *
 * Instalación (una vez, desde un computador):
 * 1. Abre https://script.new con la cuenta de Google dueña de la carpeta del fondo.
 * 2. Borra lo que haya y pega este archivo completo (el ID de la carpeta ya está puesto).
 * 3. Implementar > Nueva implementación > tipo "Aplicación web".
 *    Ejecutar como: Yo. Quién tiene acceso: Cualquier usuario. Autoriza el acceso a Drive.
 * 4. Copia la URL de la aplicación web y guárdala en Netlify como variable DRIVE_WEBHOOK_URL.
 *    Esa URL es la llave: no la compartas.
 */
const CARPETA_FONDO = '1wLA-xfBSojdnb9fC1Z4QGdOB8uAI9tbN';

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (!d.integrante) throw new Error('Faltan datos');
    const raiz = DriveApp.getFolderById(CARPETA_FONDO);
    const persona = carpetaDe_(raiz, String(d.integrante));
    compartir_(persona, d.email);
    if (d.accion === 'carpeta') return respuesta_({ ok: true, carpeta: persona.getName(), carpetaUrl: persona.getUrl() });
    if (!d.archivo) throw new Error('Faltan datos');
    const ext = String(d.extension || 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg';
    const base = String(d.nombreArchivo || 'Comprobante').replace(/[\\/:*?"<>|]/g, '-');
    const nombre = libre_(persona, base, ext);
    const blob = Utilities.newBlob(Utilities.base64Decode(d.archivo), d.mime || 'image/jpeg', nombre);
    const f = persona.createFile(blob);
    return respuesta_({ ok: true, id: f.getId(), carpeta: persona.getName(), carpetaUrl: persona.getUrl(), nombre: nombre });
  } catch (err) {
    return respuesta_({ ok: false, error: String(err) });
  }
}

// Prueba manual: ejecuta esta función en el editor y mira el registro para ver qué carpeta usaría cada quien.
function probarNombres() {
  const raiz = DriveApp.getFolderById(CARPETA_FONDO);
  ['Felipe Martínez', 'Ricardo Arias', 'Sebastián Guerra', 'Diego Angarita', 'Federico Herrera',
   'David Serna', 'Alejandro Martínez', 'Mateo Ocampo', 'Nicolás Otálvaro'].forEach(function (n) {
    const c = buscar_(raiz, n);
    Logger.log(n + ' -> ' + (c ? c.getName() : '(no hay carpeta, se crearía una nueva)'));
  });
}

const norm_ = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

function buscar_(raiz, nombre) {
  const quien = norm_(nombre).split(' ');
  const it = raiz.getFolders();
  const exacta = [], porNombre = [], parcial = [];
  while (it.hasNext()) {
    const f = it.next();
    const n = norm_(f.getName());
    if (!n) continue;
    const partes = n.split(' ');
    if (n === quien.join(' ')) exacta.push(f);
    else if (n === quien[0]) porNombre.push(f);
    else if (partes[0] === quien[0] && partes.every((p) => quien.indexOf(p) >= 0)) parcial.push(f);
  }
  for (const grupo of [exacta, porNombre, parcial]) if (grupo.length) return grupo[0];
  return null;
}

// Da permiso de lector a la persona sobre su carpeta (si tiene correo y aún no lo tiene).
function compartir_(carpeta, email) {
  email = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return;
  try {
    const ya = carpeta.getViewers().concat(carpeta.getEditors()).some((u) => u.getEmail().toLowerCase() === email);
    if (!ya && carpeta.getOwner().getEmail().toLowerCase() !== email) carpeta.addViewer(email);
  } catch (err) { Logger.log('No se pudo compartir con ' + email + ': ' + err); }
}

function carpetaDe_(raiz, nombre) {
  return buscar_(raiz, nombre) || raiz.createFolder(nombre);
}

// Si ya hay un archivo con ese nombre (p. ej. un segundo pago del mismo mes), agrega (2), (3)...
function libre_(carpeta, base, ext) {
  let nombre = base + '.' + ext, i = 2;
  while (carpeta.getFilesByName(nombre).hasNext()) nombre = base + ' (' + (i++) + ').' + ext;
  return nombre;
}

function respuesta_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
