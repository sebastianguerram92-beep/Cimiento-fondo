# Cimiento

Plataforma del fondo: tablero público del estado del fondo y perfil privado de cada integrante (aportes, mora a la tasa de usura, inversiones).

- `public/index.html`: la aplicación (sin build).
- `netlify/functions/api.mts`: API sobre Netlify Blobs (store `cimiento`).
- `public/manifest.webmanifest` y `public/sw.js`: la web se puede instalar como app (PWA). Instalada, abre en el inicio de sesión.
- `movil/`: la misma app empaquetada para Android e iOS con Capacitor (ver `movil/README.md`).

## Inicio de sesión

Contraseña (con el código del grupo la primera vez) o Face ID / huella. En la web y la PWA, Face ID / huella usa passkeys: la llave pública queda en Blobs (`cimiento-sistema/passkeys`). En la app de las tiendas se usa la biometría nativa del teléfono. Reiniciar la contraseña de alguien también le apaga Face ID / huella.

## Datos

Ningún dato del fondo vive en este repositorio (es público). Los datos están en Netlify Blobs. La carga inicial se hace con `POST /api/importar` mientras el fondo está vacío; después solo con la clave `SETUP_KEY`. Un administrador con sesión puede descargar un respaldo en `GET /api/exportar`.

## Variables de entorno (Netlify)

| Variable | Uso |
| --- | --- |
| `INVITE_CODE` | Código del grupo para crear la primera contraseña (obligatoria) |
| `SESSION_SECRET` | Opcional. Si falta, se genera una y se guarda en Blobs |
| `SETUP_KEY` | Opcional. Permite reimportar datos cuando el fondo ya tiene integrantes |
| `AUTOMATION_KEY` | Carga mensual automática de la tasa de usura (`POST /api/usura-auto`) |
