# CUIDAR — La inteligencia de cuidar lo que importa

Plataforma argentina de IA para analizar y predecir la conservación de frutas y verduras.
React 19 + Vite + Tailwind 4 (frontend) y Express (backend / API).

## Desarrollo local

**Requisitos:** Node.js 18 o superior.

```bash
npm install
npm run dev
```

La app queda en http://localhost:3000 (frontend + API en el mismo servidor).

Opcional: creá un archivo `.env` con tu clave de Gemini para el análisis con IA real:

```
GEMINI_API_KEY="tu_clave"
```

Sin clave, la app usa el motor de predicción local.

## Build de producción

```bash
npm run build
```

Genera:

- `dist/` → el sitio web estático (HTML, JS, CSS, PWA, `.htaccess`).
- `server-dist/server.js` → el servidor Express empaquetado (API + sirve `dist/`).

## Subir a Hostinger

### Opción A — Hosting compartido (estático, `public_html`)

1. Ejecutá `npm run build`.
2. Subí **el contenido** de la carpeta `dist/` (no la carpeta en sí) a `public_html`
   con el Administrador de archivos o FTP. Incluí el archivo oculto `.htaccess`.
3. Activá SSL (HTTPS) en hPanel: la cámara y la PWA lo necesitan.

En este modo no hay servidor Node: la app usa sus respaldos locales
(predicción local, clima directo desde Open-Meteo, inventario en el navegador).

### Opción B — Hostinger con Node.js (planes Business / Cloud / VPS)

1. Conectá este repositorio de GitHub en hPanel → *Websites* → *Node.js*.
2. Configuración:
   - Build command: `npm run build`
   - Start command: `npm start`
   - Node version: 18 o superior
3. Agregá la variable de entorno `GEMINI_API_KEY` (sin ella no hay escaneo de fotos, solo estimación manual).

El servidor usa el puerto que define Hostinger (`PORT`) y sirve la API completa.

## Licencia

Copyright © 2026 Luis Emanuel Leon Arancibia. Todos los derechos reservados.

Este repositorio es público solo para su visualización y la evaluación de la hackatón. No se permite usar, copiar, modificar, distribuir ni desplegar el código, ni usar la marca "CUIDAR", sin autorización escrita. Ver [LICENSE](./LICENSE).

## Deploy con backend (Render)

El repo incluye `render.yaml`. En Render: *New* → *Blueprint* → elegí este repositorio
y cargá `GEMINI_API_KEY` cuando lo pida. Render compila con `npm run build` y arranca con `npm start`.

Variables de entorno:

- `GEMINI_API_KEY`: necesaria para escanear. La IA identifica el alimento y su estado a partir de la foto. Sin ella el escaneo de fotos responde que no está disponible (no se simula) y solo queda la "Estimación manual", que no usa foto.
- `GEMINI_MODEL` (opcional): modelo de visión a usar.
- `ANALYZE_RATE_LIMIT_PER_HOUR`: escaneos por IP por hora en `/api/analyze-food` (30 por defecto).
- `DATABASE_PATH`: archivo SQLite con cuentas e inventarios (`./data/cuidar.db` por defecto).
- `AUTH_RATE_LIMIT_PER_15_MIN`: intentos de registro/login por IP cada 15 minutos (20 por defecto).

## Cuentas y datos

- Requiere **Node.js 22.13 o superior** (usa el módulo nativo `node:sqlite`, sin dependencias externas).
- Las cuentas, sesiones, inventarios e impacto de cada usuario se guardan en SQLite. El archivo
  tiene que estar en un **disco persistente**: si el hosting borra el disco en cada deploy, se pierden
  las cuentas. Hacé copias de seguridad periódicas de `data/cuidar.db`.
- Las contraseñas se guardan con hash `scrypt` y la sesión viaja en una cookie `httpOnly`.
  En producción la cookie es `Secure`, así que el sitio tiene que servirse por HTTPS.
- Sin iniciar sesión, la app funciona solo con los datos del navegador.
- En el hosting estático (Opción A) no hay backend, así que no hay cuentas ni análisis con IA.

## Tests

```bash
npm test
```

Cubren el motor de predicción y la API de cuentas. GitHub Actions corre lint, tests y build en cada push.
