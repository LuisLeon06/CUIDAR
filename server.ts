import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import cookieParser from 'cookie-parser';
import { CuidarStore } from './server/store.ts';
import { createAccountRouter } from './server/accountRoutes.ts';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';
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

function getGenAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.trim() === '') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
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

const analyzeSchema = z.object({
  imageBase64: z.string().max(4_000_000).optional(),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/jpeg'),
  // Interpolated into the model prompt: keep it short and free of line breaks
  foodName: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\r\n]*$/)
    .default('TOMATE'),
  cutState: z.enum(['Entero', 'Cortado', 'Pelado']).default('Cortado'),
  ripenessLevel: z.enum(['Verde / Firme', 'Óptimo', 'Maduro', 'Sobremaduro']).default('Maduro'),
  storageCondition: z
    .enum(['Heladera (4°C)', 'Alacena fresca (15°C)', 'Temperatura ambiente'])
    .default('Heladera (4°C)'),
  hoursSinceCut: z.coerce.number().min(0).max(10000).default(4),
  ambientTempC: z.coerce.number().min(-30).max(60).default(22),
  ambientHumidity: z.coerce.number().min(0).max(100).default(64),
  imageUrl: z.string().max(4_000_000).optional(),
});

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

  // 2. AI Visual Food Recognition & Shelf-Life Prediction Endpoint
  app.post('/api/analyze-food', analyzeLimiter, async (req, res) => {
    try {
      const input = analyzeSchema.safeParse(req.body);
      if (!input.success) {
        return res.status(400).json({ error: 'Datos de escaneo inválidos.' });
      }
      const {
        imageBase64,
        mimeType,
        foodName,
        cutState,
        ripenessLevel,
        storageCondition,
        hoursSinceCut,
        ambientTempC,
        ambientHumidity,
        imageUrl,
      } = input.data;

      const basePrediction = computePredictionModel({
        foodName,
        cutState,
        ripenessLevel,
        storageCondition,
        hoursSinceCut,
        ambientTempC,
        ambientHumidity,
        imageUrl,
      });

      const ai = getGenAIClient();
      if (!ai) {
        return res.json(basePrediction);
      }

      const promptText = `Sos el motor de inteligencia bromatológica y visión artificial de CUIDAR (Argentina).
Analizá el alimento (fruta o verdura) e identificá su estado de conservación.
Parámetros contextuales reportados:
- Alimento sugerido o preseleccionado: ${foodName}
- Estado de corte reportado: ${cutState}
- Nivel de maduración reportado: ${ripenessLevel}
- Condición de almacenamiento real: ${storageCondition}
- Tiempo desde el corte: ${hoursSinceCut} horas
- Clima exterior de referencia: ${ambientTempC}°C y ${ambientHumidity}% humedad relativa (recordá no confundir clima exterior con temperatura real de almacenamiento).

Devolvé un JSON preciso con nombres argentinos (ej: TOMATE, PALTA HASS, FRUTILLAS, ESPINACA, MORRÓN ROJO, LECHUGA CRIOLLA, BANANA, MANZANA ROJA), variedad regional, categoría ('Verduras', 'Frutas', o 'Hojas verdes'), estado ('Entero', 'Cortado', o 'Pelado'), maduración ('Verde / Firme', 'Óptimo', 'Maduro', o 'Sobremaduro'), horas de vida útil estimada restantes, etiqueta breve de vida útil (ej: '1-2 días'), nivel de riesgo ('Bajo', 'Moderado', 'Elevado'), score de riesgo (10-98), riesgos proyectados a 24h, 48h y 72h (0-100), descripción breve del estado físico, 3 factores de deterioro y 3 recomendaciones personalizadas y accionables.`;

      const parts: any[] = [];
      if (imageBase64 && typeof imageBase64 === 'string' && imageBase64.length > 50) {
        const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
        parts.push({
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: cleanBase64,
          },
        });
      }
      parts.push({ text: promptText });

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: { parts },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING, description: 'Nombre del alimento en mayúsculas (ej. TOMATE)' },
              variety: { type: Type.STRING, description: 'Variedad común en Argentina' },
              category: { type: Type.STRING, description: 'Verduras, Frutas, o Hojas verdes' },
              cutState: { type: Type.STRING, description: 'Entero, Cortado, o Pelado' },
              ripenessLevel: { type: Type.STRING, description: 'Verde / Firme, Óptimo, Maduro, o Sobremaduro' },
              estimatedShelfLife: { type: Type.STRING, description: 'Ej: 1-2 días, 3-4 días' },
              remainingHours: { type: Type.INTEGER, description: 'Horas restantes estimadas' },
              riskLevel: { type: Type.STRING, description: 'Bajo, Moderado, o Elevado' },
              riskScore: { type: Type.INTEGER, description: '0 a 100' },
              risk24h: { type: Type.INTEGER, description: 'Riesgo a 24h (0-100)' },
              risk48h: { type: Type.INTEGER, description: 'Riesgo a 48h (0-100)' },
              risk72h: { type: Type.INTEGER, description: 'Riesgo a 72h (0-100)' },
              physicalState: { type: Type.STRING, description: 'Estado físico observado en 1 oración clara' },
              temperatureOptimal: { type: Type.STRING, description: 'Rango óptimo de temperatura en °C' },
              humidityOptimal: { type: Type.STRING, description: 'Rango óptimo de humedad en %' },
              deteriorationFactors: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '3 factores clave que afectan su deterioro',
              },
              recommendations: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '3 recomendaciones prácticas de conservación y consumo',
              },
              estimatedWeightKg: { type: Type.NUMBER, description: 'Peso estimado en kg (ej. 0.35)' },
              estimatedValueArs: { type: Type.INTEGER, description: 'Valor estimado en pesos argentinos ARS' },
            },
          },
        },
      });

      const rawJson = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawJson);

      const validCategory: FoodCategory =
        parsed.category === 'Frutas' || parsed.category === 'Hojas verdes' || parsed.category === 'Verduras'
          ? parsed.category
          : basePrediction.category;

      const validCut: CutState =
        parsed.cutState === 'Entero' || parsed.cutState === 'Cortado' || parsed.cutState === 'Pelado'
          ? parsed.cutState
          : basePrediction.cutState;

      const validRipeness: RipenessState =
        parsed.ripenessLevel === 'Verde / Firme' ||
        parsed.ripenessLevel === 'Óptimo' ||
        parsed.ripenessLevel === 'Maduro' ||
        parsed.ripenessLevel === 'Sobremaduro'
          ? parsed.ripenessLevel
          : basePrediction.analysis.ripenessLevel;

      const enrichedResult: FoodAnalysisResult = {
        ...basePrediction,
        name: (parsed.name || basePrediction.name).toUpperCase(),
        variety: parsed.variety || basePrediction.variety,
        category: validCategory,
        cutState: validCut,
        estimatedShelfLife: parsed.estimatedShelfLife || basePrediction.estimatedShelfLife,
        remainingHours: Number(parsed.remainingHours) || basePrediction.remainingHours,
        riskLevel:
          parsed.riskLevel === 'Bajo' || parsed.riskLevel === 'Moderado' || parsed.riskLevel === 'Elevado'
            ? parsed.riskLevel
            : basePrediction.riskLevel,
        riskScore: Math.min(98, Math.max(8, Number(parsed.riskScore) || basePrediction.riskScore)),
        horizon: {
          risk24h: Math.min(99, Math.max(5, Number(parsed.risk24h) || basePrediction.horizon.risk24h)),
          risk48h: Math.min(99, Math.max(12, Number(parsed.risk48h) || basePrediction.horizon.risk48h)),
          risk72h: Math.min(100, Math.max(20, Number(parsed.risk72h) || basePrediction.horizon.risk72h)),
        },
        analysis: {
          ...basePrediction.analysis,
          ripenessLevel: validRipeness,
          physicalState: parsed.physicalState || basePrediction.analysis.physicalState,
          temperatureOptimal: parsed.temperatureOptimal || basePrediction.analysis.temperatureOptimal,
          humidityOptimal: parsed.humidityOptimal || basePrediction.analysis.humidityOptimal,
          deteriorationFactors:
            Array.isArray(parsed.deteriorationFactors) && parsed.deteriorationFactors.length > 0
              ? parsed.deteriorationFactors.slice(0, 4)
              : basePrediction.analysis.deteriorationFactors,
        },
        recommendations:
          Array.isArray(parsed.recommendations) && parsed.recommendations.length > 0
            ? parsed.recommendations.slice(0, 4)
            : basePrediction.recommendations,
        estimatedWeightKg: Number(parsed.estimatedWeightKg) || basePrediction.estimatedWeightKg,
        estimatedValueArs: Number(parsed.estimatedValueArs) || basePrediction.estimatedValueArs,
        imageUrl: imageBase64 || imageUrl || basePrediction.imageUrl,
        analysisSource: 'ia',
      };

      res.json(enrichedResult);
    } catch (error: any) {
      console.error('Error in /api/analyze-food:', error?.message || error);
      const fallback = computePredictionModel({
        foodName: req.body?.foodName || 'TOMATE',
        cutState: (req.body?.cutState as CutState) || 'Cortado',
        ripenessLevel: (req.body?.ripenessLevel as RipenessState) || 'Maduro',
        storageCondition: (req.body?.storageCondition as StorageCondition) || 'Heladera (4°C)',
        hoursSinceCut: Number(req.body?.hoursSinceCut) || 4,
        ambientTempC: Number(req.body?.ambientTempC) || 22,
        ambientHumidity: Number(req.body?.ambientHumidity) || 64,
        imageUrl: req.body?.imageBase64 || req.body?.imageUrl,
      });
      res.json(fallback);
    }
  });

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
