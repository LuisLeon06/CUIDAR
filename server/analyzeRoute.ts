import { Router, type RequestHandler } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';
import { computePredictionModel } from '../src/lib/predictionEngine.ts';
import type { FoodAnalysisResult } from '../src/types/cuidar.ts';

const CUT_STATES = ['Entero', 'Cortado', 'Pelado'] as const;
const RIPENESS_LEVELS = ['Verde / Firme', 'Óptimo', 'Maduro', 'Sobremaduro'] as const;
const STORAGE_CONDITIONS = ['Heladera (4°C)', 'Alacena fresca (15°C)', 'Temperatura ambiente'] as const;
const CATEGORIES = ['Verduras', 'Frutas', 'Hojas verdes'] as const;
const RISK_LEVELS = ['Bajo', 'Moderado', 'Elevado'] as const;

const analyzeSchema = z.object({
  // JPEG/PNG/WebP as a data URL or bare base64. Absent for a manual (photo-less) estimate.
  imageBase64: z.string().min(200).max(4_000_000).optional(),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/jpeg'),
  // Interpolated into the model prompt: keep it short and free of line breaks
  foodName: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\r\n]*$/)
    .default('TOMATE'),
  cutState: z.enum(CUT_STATES).default('Cortado'),
  ripenessLevel: z.enum(RIPENESS_LEVELS).default('Maduro'),
  storageCondition: z.enum(STORAGE_CONDITIONS).default('Heladera (4°C)'),
  hoursSinceCut: z.coerce.number().min(0).max(10000).default(4),
  ambientTempC: z.coerce.number().min(-30).max(60).default(22),
  ambientHumidity: z.coerce.number().min(0).max(100).default(64),
  imageUrl: z.string().max(4_000_000).optional(),
});

/** Sends the photo and prompt to a vision model and returns its raw JSON answer. */
export type VisionAnalyzer = (
  image: { data: string; mimeType: string },
  prompt: string
) => Promise<unknown>;

const RESPONSE_PROPERTIES = {
  isProduce: {
    type: Type.BOOLEAN,
    description: 'true solo si en la imagen se ve claramente una fruta o verdura fresca',
  },
  observation: {
    type: Type.STRING,
    description: 'Si isProduce es false: qué se ve en la imagen, en una oración breve',
  },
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
};

/** Returns null when no API key is configured, so callers can report that vision is unavailable. */
export function createGeminiAnalyzer(): VisionAnalyzer | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  const ai = new GoogleGenAI({ apiKey });
  const model = process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';

  return async (image, prompt) => {
    const response = await ai.models.generateContent({
      model,
      contents: {
        parts: [{ inlineData: { mimeType: image.mimeType, data: image.data } }, { text: prompt }],
      },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: RESPONSE_PROPERTIES,
          required: ['isProduce'],
        },
      },
    });
    return JSON.parse((response.text ?? '{}').trim());
  };
}

const oneOf = <T extends string>(options: readonly T[], value: unknown, fallback: T): T =>
  options.includes(value as T) ? (value as T) : fallback;

const clampInt = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};

const text = (value: unknown, max: number, fallback: string) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;

const textList = (value: unknown, fallback: string[]) => {
  const items = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.slice(0, 400))
    : [];
  return items.length > 0 ? items.slice(0, 4) : fallback;
};

export function createAnalyzeRouter(vision: VisionAnalyzer | null, limiter: RequestHandler) {
  const router = Router();

  // Lets the app tell the user up front whether photos can be analyzed on this server
  router.get('/capabilities', (_req, res) => {
    res.json({ aiVision: vision !== null });
  });

  router.post('/analyze-food', limiter, async (req, res) => {
    const input = analyzeSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: 'Datos de escaneo inválidos.' });
    }
    const params = input.data;

    // Manual estimate: no photo, so the result comes only from what the user reported
    if (!params.imageBase64) {
      return res.json(computePredictionModel(params));
    }

    if (!vision) {
      return res.status(503).json({
        code: 'ai_unavailable',
        error: 'El análisis de fotos con IA no está configurado en este servidor.',
      });
    }

    const match = params.imageBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.*)$/s);
    const image = {
      mimeType: match ? match[1] : params.mimeType,
      data: match ? match[2] : params.imageBase64,
    };

    const prompt = `Sos el motor de inteligencia bromatológica y visión artificial de CUIDAR (Argentina).
Mirá la imagen e identificá qué fruta o verdura es y su estado de conservación real. Basate en lo que se ve en la imagen, no en lo que reporta el usuario.
Si en la imagen no se ve claramente una fruta o verdura fresca (por ejemplo una persona, un objeto, un alimento envasado o una imagen ilegible), devolvé isProduce=false y describí en "observation" qué se ve; no inventes un alimento.

Contexto reportado por el usuario (no visible en la imagen, usalo solo para el cálculo de vida útil):
- Condición de almacenamiento: ${params.storageCondition}
- Tiempo desde el corte, si está cortado: ${params.hoursSinceCut} horas
- Clima exterior de referencia: ${params.ambientTempC}°C y ${params.ambientHumidity}% de humedad relativa (no lo confundas con la temperatura real de almacenamiento).

Si es una fruta o verdura, devolvé isProduce=true y: nombre argentino en mayúsculas (ej: TOMATE, PALTA HASS, FRUTILLAS, ESPINACA, MORRÓN ROJO, LECHUGA CRIOLLA, BANANA, MANZANA ROJA), variedad regional, categoría ('Verduras', 'Frutas' o 'Hojas verdes'), estado ('Entero', 'Cortado' o 'Pelado'), maduración ('Verde / Firme', 'Óptimo', 'Maduro' o 'Sobremaduro'), horas de vida útil restantes, etiqueta breve de vida útil (ej: '1-2 días'), nivel de riesgo ('Bajo', 'Moderado' o 'Elevado'), score de riesgo (0-100), riesgos proyectados a 24h, 48h y 72h (0-100), descripción breve del estado físico observado en la imagen, 3 factores de deterioro y 3 recomendaciones personalizadas y accionables.`;

    let reading: Record<string, unknown>;
    try {
      const raw = await vision(image, prompt);
      if (!raw || typeof raw !== 'object') throw new Error('respuesta vacía');
      reading = raw as Record<string, unknown>;
    } catch (error) {
      console.error('Error in /api/analyze-food:', error instanceof Error ? error.message : error);
      return res.status(502).json({
        code: 'ai_failed',
        error: 'No pudimos analizar la foto en este momento. Probá de nuevo en unos minutos.',
      });
    }

    if (reading.isProduce !== true || !text(reading.name, 60, '')) {
      return res.status(422).json({
        code: 'not_food',
        error: 'No detectamos una fruta o verdura en la foto. Probá con otra imagen, más cerca y con buena luz.',
        observation: text(reading.observation, 200, ''),
      });
    }

    // Rebuild the baseline from what the model saw, so the botanical profile matches the photo
    const cutState = oneOf(CUT_STATES, reading.cutState, params.cutState);
    const ripenessLevel = oneOf(RIPENESS_LEVELS, reading.ripenessLevel, params.ripenessLevel);
    const base = computePredictionModel({
      ...params,
      foodName: text(reading.name, 60, params.foodName).toUpperCase(),
      cutState,
      ripenessLevel,
      hoursSinceCut: cutState === 'Entero' ? 0 : params.hoursSinceCut,
      imageUrl: params.imageBase64,
    });

    const risk24h = clampInt(reading.risk24h, 0, 100, base.horizon.risk24h);
    const risk48h = Math.max(risk24h, clampInt(reading.risk48h, 0, 100, base.horizon.risk48h));
    const risk72h = Math.max(risk48h, clampInt(reading.risk72h, 0, 100, base.horizon.risk72h));

    const result: FoodAnalysisResult = {
      ...base,
      variety: text(reading.variety, 120, base.variety ?? ''),
      category: oneOf(CATEGORIES, reading.category, base.category),
      estimatedShelfLife: text(reading.estimatedShelfLife, 60, base.estimatedShelfLife),
      remainingHours: clampInt(reading.remainingHours, 0, 100000, base.remainingHours),
      riskLevel: oneOf(RISK_LEVELS, reading.riskLevel, base.riskLevel),
      riskScore: clampInt(reading.riskScore, 0, 100, base.riskScore),
      horizon: { risk24h, risk48h, risk72h },
      analysis: {
        ...base.analysis,
        physicalState: text(reading.physicalState, 600, base.analysis.physicalState),
        temperatureOptimal: text(reading.temperatureOptimal, 120, base.analysis.temperatureOptimal),
        humidityOptimal: text(reading.humidityOptimal, 120, base.analysis.humidityOptimal),
        deteriorationFactors: textList(reading.deteriorationFactors, base.analysis.deteriorationFactors),
      },
      recommendations: textList(reading.recommendations, base.recommendations),
      estimatedWeightKg: Number(reading.estimatedWeightKg) > 0
        ? Math.min(100, Number(reading.estimatedWeightKg))
        : base.estimatedWeightKg,
      estimatedValueArs: Number(reading.estimatedValueArs) > 0
        ? Math.round(Number(reading.estimatedValueArs))
        : base.estimatedValueArs,
      analysisSource: 'ia',
    };

    res.json(result);
  });

  return router;
}
