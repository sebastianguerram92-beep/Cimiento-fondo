# Cimiento en Android e iOS

La app es la misma página de `cimiento-fondo.netlify.app` dentro de una app nativa (Capacitor).
Por eso **web y app quedan siempre sincronizadas**: mismos datos (Netlify Blobs), mismo login, y cada
push a `main` actualiza también la app sin volver a publicarla en las tiendas.

Lo único nativo es el **Face ID / huella**: el plugin `@capgo/capacitor-native-biometric` guarda el
usuario y la contraseña en el llavero del teléfono y solo los entrega después de Face ID o huella.
En la web y en la app instalada desde el navegador (PWA) se usan passkeys (WebAuthn).

## Opción 1 (gratis, hoy): instalar desde el navegador

- **iPhone**: abrir el sitio en Safari → Compartir → "Agregar a inicio".
- **Android**: abrir el sitio en Chrome → aparece "Instalar Cimiento" (o menú ⋮ → "Instalar app").

Al abrirla desde el ícono, lo primero es iniciar sesión. Después de entrar con la contraseña,
en "Mi parte" aparece "Activar Face ID / huella".

## Opción 2: publicar en las tiendas

Requisitos: Node 20+, Android Studio (Android) y un Mac con Xcode (iOS).

```bash
cd movil
npm install
npx cap sync          # copia la configuración y los plugins a android/ e ios/
npm run android       # abre Android Studio → Build → Generate Signed Bundle (.aab)
npm run ios           # abre Xcode → elegir el equipo de Apple Developer → Product → Archive
```

- Ícono y pantalla de inicio ya generados desde `recursos/icon.png` (`npm run iconos` los regenera).
- Identificador de la app: `co.cimiento.fondo` (en `capacitor.config.json`; cámbialo antes de la
  primera publicación si quieres otro, después no se puede).

### Cuentas y costos

| Tienda | Cuenta | Costo |
| --- | --- | --- |
| Google Play | Google Play Console (cuenta personal) | US$25, pago único |
| App Store | Apple Developer Program | US$99 al año |

Notas:
- Las cuentas personales nuevas de Google Play deben hacer una prueba cerrada con al menos 12
  personas durante 14 días antes de publicar. Alternativa sin tienda: compartir el `.apk` directo.
- Apple revisa cada app; una app que solo muestra un sitio web puede ser rechazada (norma 4.2).
  Para un grupo cerrado, TestFlight (hasta 10.000 personas, sin publicarla) suele ser suficiente.
