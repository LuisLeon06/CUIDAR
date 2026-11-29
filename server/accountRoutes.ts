import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { CuidarStore, SESSION_TTL_MS, type PublicUser } from './store.ts';

export const SESSION_COOKIE = 'cuidar_session';

const email = z.string().trim().toLowerCase().email().max(254);
const cityName = z.string().trim().min(1).max(80);

const registerSchema = z.object({
  name: z.string().trim().max(80).optional(),
  email,
  password: z.string().min(8).max(200),
  cityName: cityName.optional(),
});

const loginSchema = z.object({ email, password: z.string().min(1).max(200) });

const profileSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  cityName: cityName.optional(),
});

const riskPercent = z.number().min(0).max(100);

const inventoryItemSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(80),
  variety: z.string().max(120).optional(),
  category: z.enum(['Verduras', 'Frutas', 'Hojas verdes']),
  cutState: z.enum(['Entero', 'Cortado', 'Pelado']),
  hoursSinceCut: z.number().min(0).max(10000),
  estimatedShelfLife: z.string().max(60),
  remainingHours: z.number().min(0).max(100000),
  riskLevel: z.enum(['Bajo', 'Moderado', 'Elevado']),
  riskScore: riskPercent,
  horizon: z.object({ risk24h: riskPercent, risk48h: riskPercent, risk72h: riskPercent }),
  analysis: z.object({
    temperatureOptimal: z.string().max(120),
    temperatureCurrent: z.string().max(120),
    humidityOptimal: z.string().max(120),
    humidityCurrent: z.string().max(120),
    ripenessLevel: z.enum(['Verde / Firme', 'Óptimo', 'Maduro', 'Sobremaduro']),
    physicalState: z.string().max(600),
    conservationCondition: z.enum([
      'Heladera (4°C)',
      'Alacena fresca (15°C)',
      'Temperatura ambiente',
    ]),
    deteriorationFactors: z.array(z.string().max(400)).max(8),
  }),
  recommendations: z.array(z.string().max(600)).max(8),
  estimatedWeightKg: z.number().min(0).max(100),
  estimatedValueArs: z.number().min(0).max(100_000_000),
  // Thumbnails are ~320 px JPEG data URLs; anything bigger is rejected
  imageUrl: z.string().max(150_000),
  scannedAt: z.string().max(40),
  scientificDisclaimer: z.string().max(400),
  analysisSource: z.enum(['ia', 'local']).optional(),
});

const impactSchema = z.object({
  savedArs: z.number().min(0),
  savedKg: z.number().min(0),
  avoidedWastePercent: riskPercent,
  itemsConsumedCount: z.number().int().min(0),
  itemsTrackedCount: z.number().int().min(0),
  co2AvoidedKg: z.number().min(0),
  waterSavedLiters: z.number().min(0),
  recentActions: z
    .array(
      z.object({
        id: z.string().max(100),
        foodName: z.string().max(160),
        savedArs: z.number().min(0),
        savedKg: z.number().min(0),
        timestamp: z.string().max(40),
      })
    )
    .max(50),
});

const stateSchema = z.object({
  inventory: z.array(inventoryItemSchema).max(200),
  impact: impactSchema,
  totalScansCount: z.number().int().min(0),
});

type AuthedRequest = Request & { user?: PublicUser };

export function createAccountRouter(store: CuidarStore, options: { secureCookies: boolean }) {
  const router = Router();

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.AUTH_RATE_LIMIT_PER_15_MIN) || 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos. Esperá unos minutos y volvé a probar.' },
  });

  const cookieOptions = {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: options.secureCookies,
    path: '/',
  };

  const startSession = (res: Response, user: PublicUser) => {
    res.cookie(SESSION_COOKIE, store.createSession(user.id), {
      ...cookieOptions,
      maxAge: SESSION_TTL_MS,
    });
    res.json({ user });
  };

  const sessionUser = (req: Request) => {
    const token = req.cookies?.[SESSION_COOKIE];
    return typeof token === 'string' ? store.getUserBySession(token) : null;
  };

  const requireUser = (req: AuthedRequest, res: Response, next: () => void) => {
    const user = sessionUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Iniciá sesión para continuar.' });
    }
    req.user = user;
    next();
  };

  router.post('/auth/register', authLimiter, async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      return res.status(400).json({
        error:
          field === 'password'
            ? 'La contraseña debe tener al menos 8 caracteres.'
            : 'Ingresá un correo electrónico válido.',
      });
    }
    const { name, email, password, cityName } = parsed.data;
    const user = await store.createUser({
      name: name || email.split('@')[0],
      email,
      password,
      cityName: cityName || 'Buenos Aires',
    });
    if (!user) {
      return res
        .status(409)
        .json({ error: 'Ya existe una cuenta con ese correo. Iniciá sesión.' });
    }
    startSession(res, user);
  });

  router.post('/auth/login', authLimiter, async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    const user = parsed.success
      ? await store.verifyCredentials(parsed.data.email, parsed.data.password)
      : null;
    if (!user) {
      return res.status(401).json({ error: 'Correo o contraseña incorrectos.' });
    }
    startSession(res, user);
  });

  router.post('/auth/logout', (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token === 'string') store.deleteSession(token);
    res.clearCookie(SESSION_COOKIE, cookieOptions);
    res.json({ ok: true });
  });

  // Anonymous visitors get { user: null } rather than a 401, so the app can probe on load
  router.get('/auth/me', (req, res) => {
    res.json({ user: sessionUser(req) });
  });

  router.put('/auth/profile', requireUser, (req: AuthedRequest, res) => {
    const parsed = profileSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Datos de perfil inválidos.' });
    }
    res.json({ user: store.updateProfile(req.user!.id, parsed.data) });
  });

  // Ley 25.326: the account holder can erase their data (cascades to sessions and state)
  router.delete('/auth/account', requireUser, (req: AuthedRequest, res) => {
    store.deleteUser(req.user!.id);
    res.clearCookie(SESSION_COOKIE, cookieOptions);
    res.json({ ok: true });
  });

  router.get('/state', requireUser, (req: AuthedRequest, res) => {
    res.json({ state: store.getState(req.user!.id) });
  });

  router.put('/state', requireUser, (req: AuthedRequest, res) => {
    const parsed = stateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Datos de inventario inválidos.' });
    }
    store.saveState(req.user!.id, parsed.data);
    res.json({ ok: true });
  });

  return router;
}
