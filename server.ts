import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { CuidarStore } from './server/store.ts';
import { createAccountRouter } from './server/accountRoutes.ts';
import { createAnalyzeRouter, createGeminiAnalyzer } from './server/analyzeRoute.ts';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as dotenv from 'dotenv';
import {
  ARGENTINE_CITIES,
  BOTANICAL_PROFILES,
  computePredictionModel,
} from './src/lib/predictionEngine.ts';
import {
  ArgentineCityWeather,
  CutState,
  FoodAnalysisResult,
  FoodCategory,
  ImpactMetrics,
  RipenessState,
  StorageCondition,
} from './src/types/cuidar.ts';

dotenv.config();

// Hostinger (and most Node hosts) inject the port through the PORT env variable
const PORT = Number(process.env.PORT) || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveDistPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'dist'),
    path.resolve(SERVER_DIR, '..', 'dist'),
    path.resolve(SERVER_DIR, 'dist'),
  ];
  return (
    candidates.find((p) => fs.existsSync(path.join(p, 'index.html'))) ||
    candidates[0]
  );
}

function mapWeatherCodeToSpanish(code: number): string {
  if (code === 0) return 'Despejado';
  if (code === 1 || code === 2) return 'Parcialmente nublado';
  if (code === 3) return 'Nublado';
  if (code >= 45 && code <= 48) return 'Neblina matinal';
  if (code >= 51 && code <= 67) return 'Llovizna / Lluvia débil';
  if (code >= 71 && code <= 77) return 'Nieve / Helada';
  if (code >= 80 && code <= 82) return 'Chaparrones aislados';
  if (code >= 95) return 'Tormenta eléctrica';
  return 'Templado estable';
}

async function startServer() {
  const app = express();
  // Render/Railway/Hostinger sit behind one reverse proxy: needed for per-client rate limiting
  app.set('trust proxy', 1);
  app.use(
    helmet({
      // Vite's dev server injects inline scripts; the policy only applies to the production build
      contentSecurityPolicy: IS_PRODUCTION
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
              fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
              imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
              mediaSrc: ["'self'", 'blob:'],
              connectSrc: ["'self'", 'https:'],
              workerSrc: ["'self'"],
            },
          }
        : false,
    })
  );
  app.use(express.json({ limit: '4mb' }));
  app.use(cookieParser());

  const analyzeLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: Number(process.env.ANALYZE_RATE_LIMIT_PER_HOUR) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Alcanzaste el límite de escaneos por hora. Probá de nuevo más tarde.' },
  });

  // 0. Accounts, sessions and per-user state (SQLite)
  const store = new CuidarStore(
    process.env.DATABASE_PATH || path.resolve(process.cwd(), 'data', 'cuidar.db')
  );
  app.use('/api', createAccountRouter(store, { secureCookies: IS_PRODUCTION }));

  // 1. Open-Meteo Smart Weather API Endpoint + Automatic City Resolution
  app.get('/api/weather', async (req, res) => {
    const cityId = (req.query.cityId as string) || 'caba';
    const customLat = req.query.lat ? parseFloat(req.query.lat as string) : undefined;
    const customLon = req.query.lon ? parseFloat(req.query.lon as string) : undefined;

    const preset =
      ARGENTINE_CITIES.find((c) => c.id === cityId) || ARGENTINE_CITIES[0];

    const hasCustomCoords =
      customLat !== undefined &&
      !Number.isNaN(customLat) &&
      customLon !== undefined &&
      !Number.isNaN(customLon);

    const lat = hasCustomCoords ? customLat! : preset.lat;
    const lon = hasCustomCoords ? customLon! : preset.lon;

    let cityName = req.query.customName
      ? String(req.query.customName)
      : preset.name;
    let province = req.query.customName ? 'Ubicación actual' : preset.province;

    if (hasCustomCoords) {
      try {
        const geoRes = await fetch(
          `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=es`
        );
        if (geoRes.ok) {
          const geoData = await geoRes.json();
          const detectedCity =
            geoData.city ||
            geoData.locality ||
            geoData.principalSubdivision;
          if (detectedCity) {
            cityName = detectedCity;
            province = geoData.principalSubdivision || geoData.countryName || 'Argentina';
          }
        }
      } catch {
        let nearest = ARGENTINE_CITIES[0];
        let minDist = Infinity;
        for (const c of ARGENTINE_CITIES) {
          const d = Math.hypot(c.lat - lat, c.lon - lon);
          if (d < minDist) {
            minDist = d;
            nearest = c;
          }
        }
        cityName = nearest.name;
        province = nearest.province;
      }
    }

    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,relative_humidity_2m_mean&timezone=America%2FArgentina%2FBuenos_Aires&forecast_days=4`;
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Open-Meteo status ${response.status}`);
      }
      const data = await response.json();

      const currentTemp = Math.round(data.current?.temperature_2m ?? 21);
      const currentHumidity = Math.round(data.current?.relative_humidity_2m ?? 62);
      const currentCode = data.current?.weather_code ?? 1;

      const forecast = (data.daily?.time || []).slice(0, 3).map((dateStr: string, idx: number) => ({
        date: dateStr,
        tempMax: Math.round(data.daily?.temperature_2m_max?.[idx] ?? currentTemp + 3),
        tempMin: Math.round(data.daily?.temperature_2m_min?.[idx] ?? currentTemp - 5),
        humidityMean: Math.round(data.daily?.relative_humidity_2m_mean?.[idx] ?? currentHumidity),
        weatherCode: data.daily?.weather_code?.[idx] ?? currentCode,
      }));

      const payload: ArgentineCityWeather = {
        cityName,
        province,
        latitude: lat,
        longitude: lon,
        temperature: currentTemp,
        humidity: currentHumidity,
        weatherCode: currentCode,
        conditionLabel: mapWeatherCodeToSpanish(currentCode),
        forecast,
        updatedAt: new Date().toISOString(),
      };

      res.json(payload);
    } catch {
      const fallback: ArgentineCityWeather = {
        cityName,
        province,
        latitude: lat,
        longitude: lon,
        temperature: 22,
        humidity: 64,
        weatherCode: 1,
        conditionLabel: 'Parcialmente nublado',
        forecast: [
          { date: 'Hoy', tempMax: 24, tempMin: 15, humidityMean: 62, weatherCode: 1 },
          { date: 'Mañana', tempMax: 25, tempMin: 16, humidityMean: 58, weatherCode: 0 },
          { date: 'Pasado', tempMax: 21, tempMin: 13, humidityMean: 68, weatherCode: 2 },
        ],
        updatedAt: new Date().toISOString(),
      };
      res.json(fallback);
    }
  });

  // 2. Photo analysis with a vision model, or a manual estimate when no photo is sent
  app.use('/api', createAnalyzeRouter(createGeminiAnalyzer(), analyzeLimiter));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Recurso no encontrado.' });
  });

  app.use(
    '/api',
    (err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
      res.status(status).json({
        error:
          status === 413
            ? 'El contenido enviado es demasiado grande.'
            : status === 500
            ? 'Error interno del servidor.'
            : 'Solicitud inválida.',
      });
    }
  );

  if (!IS_PRODUCTION) {
    // Vite is only needed in development; imported lazily so production doesn't load it
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = resolveDistPath();
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `CUIDAR server (${IS_PRODUCTION ? 'producción' : 'desarrollo'}) running on http://localhost:${PORT}`
    );
  });
}

startServer();
