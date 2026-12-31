// Before anything can log: no credential or document text reaches the log.
require('./services/safeError').guardConsole();
const express = require('express');
const { errorText: errorMessage } = require('./services/safeError');
const cron = require('node-cron');
const path = require('path');
const { readFileSync } = require('fs');
const fs = require('fs').promises;
const { resolveDataDirectory } = require('./services/dataDirectory');
const config = require('./config/config');
const documentModel = require('./models/document');
const setupService = require('./services/setupService');
const setupRoutes = require('./routes/setup');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const Logger = require('./services/loggerService');
const swaggerUi = require('swagger-ui-express');
const historyService = require('./services/historyService');
const { resolveEnv } = require('./services/configHelpers');
const scanScheduler = require('./services/scanScheduler');
const { runScan } = require('./services/documentPipeline');
type HttpRequest = Record<string, unknown>;
type NextFunction = () => void;
interface HttpResponse {
  setHeader(name: string, value: string): void;
  send(body: unknown): HttpResponse;
  sendFile(path: string, options: { root: string }, done?: (error?: Error) => void): HttpResponse;
  redirect(path: string): void;
  status(code: number): HttpResponse;
  json(body: unknown): HttpResponse;
}
const swaggerSpec = JSON.parse(readFileSync(path.join(__dirname, 'openapi.json'), 'utf8'));
const { isAuthenticated } = require('./routes/auth');
const { createRateLimiter } = require('./services/rateLimiter');
const { blockLegacyPublicImages, removeLegacyPublicThumbnailCache } = require('./services/staticPathSecurity');
const telemetryService = require('./services/telemetryService');
const telegramBotService = require('./services/telegramBotService');
const settingsRuntimeSync = require('./services/settingsRuntimeSync');
const actionSyncService = require('./services/actionSyncService');

// Each logger also copies everything written to the console into its file.
new Logger({
  logFile: 'logs.html',
  format: 'html',
  timestamp: true,
  maxFileSize: 1024 * 1024 * 10
});

new Logger({
  logFile: 'logs.txt',
  format: 'txt',
  timestamp: true,
  maxFileSize: 1024 * 1024 * 10
});

// discord.js is large, so the bot is loaded when it is first switched on. After
// that it follows the settings by itself.
let discordBotService: { start(): void; stop(): Promise<void> } | null = null;
function startDiscordBot() {
  if (discordBotService || config.discord?.enabled !== 'yes') return;
  try {
    const service: { start(): void; stop(): Promise<void> } = require('./services/discordBotService');
    discordBotService = service;
    service.start();
  } catch (error) {
    console.warn('[Discord] Bot startup error (server continues):', errorMessage(error));
  }
}

const app = express();

const allowedOrigins = String(process.env.CORS_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
const corsOptions = {
  origin(origin: string | undefined, callback: (error: Error | null, allowed?: boolean) => void) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error('Origin is not allowed'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type', 
    'x-api-key',
    'Access-Control-Allow-Private-Network'
  ],
  credentials: false
};

if (allowedOrigins.length > 0) app.use(cors(corsOptions));

app.disable('x-powered-by');
// The history table sends nested keys such as search[value]; Express 5 only
// parses those with the extended parser, which was the default in Express 4.
app.set('query parser', 'extended');
app.set('trust proxy', process.env.TRUST_PROXY === 'yes' ? 1 : false);
app.use((_req: HttpRequest, res: HttpResponse, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
// Express 5 leaves req.body undefined when a request has no parsable body.
// The API answers such requests with its own validation errors.
app.use((req: HttpRequest, _res: HttpResponse, next: NextFunction) => {
  req.body ??= {};
  next();
});
// Paperless thumbnails used to be cached below public/images. Block decoded
// and normalized variants before static middleware so old files cannot be
// exposed through encoded-path mount bypasses.
app.use(blockLegacyPublicImages);
const bundledDocsDirectory = path.join(process.cwd(), 'docs-site');
// Pass the directory as `root`: Express 5 answers 404 when any folder of an
// absolute path starts with a dot, such as an install below ~/.local.
app.get('/docs', (_req: HttpRequest, res: HttpResponse) => {
  res.sendFile('index.html', { root: bundledDocsDirectory });
});
// Next.js removes a trailing slash and forwards the request here, so static
// middleware must not redirect a directory to the version with a slash.
app.get('/docs/:version', (req: HttpRequest, res: HttpResponse, next: NextFunction) => {
  const { version } = req.params as { version: string };
  if (!/^v\d+$/.test(version)) return next();
  res.sendFile(`${version}/index.html`, { root: bundledDocsDirectory }, (error?: Error) => { if (error) next(); });
});
app.use('/docs', express.static(bundledDocsDirectory, {
  extensions: ['html'],
  index: 'index.html',
  redirect: false,
  setHeaders(res: HttpResponse, filePath: string) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }
}));
app.use(express.static(path.join(process.cwd(), 'public')));
app.use(cookieParser());
app.use('/api', createRateLimiter({ windowMs: 15 * 60 * 1000, max: Number(process.env.GLOBAL_RATE_LIMIT_MAX || 1000) }));

/**
 * @swagger
 * /api-docs/openapi.json:
 *   get:
 *     summary: Retrieve the OpenAPI specification
 *     description: |
 *       Returns the complete OpenAPI specification for the Tagvico AI API.
 *       
 *       The OpenAPI specification document contains all API endpoints, parameters,
 *       request bodies, responses, and schemas for the entire application.
 *     tags: [API, System]
 *     responses:
 *       200:
 *         description: OpenAPI specification returned successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               description: The complete OpenAPI specification
 *       404:
 *         description: OpenAPI specification file not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Server error occurred while retrieving the OpenAPI specification
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
app.get('/api-docs/openapi.json', isAuthenticated, (_req: HttpRequest, res: HttpResponse) => {
  res.json(swaggerSpec);
});

// Swagger documentation route. The page is served without a trailing slash, so
// its assets need absolute paths.
const swaggerPage = swaggerUi.generateHTML(swaggerSpec, {
  swaggerOptions: { url: '/api-docs/openapi.json' }
}).replace(/(href|src)="\.\//g, '$1="/api-docs/');
app.use('/api-docs', isAuthenticated, swaggerUi.serveWithOptions({ redirect: false }));
app.get('/api-docs', isAuthenticated, (_req: HttpRequest, res: HttpResponse) => {
  res.send(swaggerPage);
});

// Add a redirect for the old endpoint for backward compatibility
app.get('/api-docs.json', (_req: HttpRequest, res: HttpResponse) => {
  res.redirect('/api-docs/openapi.json');
});

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(process.cwd(), 'views'));

// //Layout middleware
// app.use((req, res, next) => {
//   const originalRender = res.render;
//   res.render = function (view, locals = {}) {
//     originalRender.call(this, view, locals, (err, html) => {
//       if (err) return next(err);
//       originalRender.call(this, 'layout', { content: html, ...locals });
//     });
//   };
//   next();
// });


// Initialize data directory
async function initializeDataDirectory() {
  const dataDir = resolveDataDirectory();
  try {
    await fs.access(dataDir);
  } catch {
    console.log('Creating data directory...');
    await fs.mkdir(dataDir, { recursive: true });
  }
}

// Main scanning functions
async function scanDocuments(source: 'scheduler' | 'startup') {
  try {
    if (!await runScan(source)) console.log('[DEBUG] A document scan is already running');
  } catch (error) {
    console.error('[ERROR] during document scan:', errorMessage(error));
  }
}

// Routes
app.use('/', setupRoutes);

/**
 * @swagger
 * /:
 *   get:
 *     summary: Root endpoint that redirects to the dashboard
 *     description: |
 *       This endpoint serves as the entry point for the application.
 *       When accessed, it automatically redirects the user to the dashboard page.
 *       No parameters or authentication are required for this redirection.
 *     tags: [Navigation, System]
 *     responses:
 *       302:
 *         description: Redirects to the dashboard page
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *               example: "<html><body>Redirecting to dashboard...</body></html>"
 *       500:
 *         description: Server error occurred during redirection
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
app.get('/', async (_req: HttpRequest, res: HttpResponse) => {
  try {
    res.redirect('/dashboard');
  } catch (error) {
    console.error('[ERROR] in root route:', error);
    res.status(500).send('Error processing request');
  }
});

/**
 * @swagger
 * /health:
 *   get:
 *     summary: System health check endpoint
 *     description: |
 *       Checks if the application is properly configured and the database is reachable.
 *       This endpoint can be used by monitoring systems to verify service health.
 *       
 *       The endpoint returns a 200 status code with a "healthy" status if everything is 
 *       working correctly, or a 503 status code with error details if there are issues.
 *     tags: [System]
 *     responses:
 *       200:
 *         description: System is healthy and operational
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: "healthy"
 *                   description: Health status indication
 *       503:
 *         description: System is not fully configured or database is unreachable
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [not_configured, error]
 *                   example: "not_configured"
 *                   description: Error status type
 *                 message:
 *                   type: string
 *                   example: "Application setup not completed"
 *                   description: Detailed error message
 */
app.get('/health', async (_req: HttpRequest, res: HttpResponse) => {
  try {
    const isConfigured = await setupService.isConfigured();
    await documentModel.isDocumentProcessed(1);
    res.json({ status: 'healthy', configured: isConfigured });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(503).json({ 
      status: 'error', 
      message: errorMessage(error)
    });
  }
});

// Error handler
app.use((err: Error, _req: HttpRequest, res: HttpResponse, _next: NextFunction) => {
  console.error('[ERROR] in a request:', err);
  res.status(500).send('Something broke!');
});

// Schedules are registered even before first-run setup is complete and while
// Paperless is away. Each run checks that setup is done, so nothing needs a
// restart later.
function registerSchedules() {
  const whenConfigured = (name: string, run: () => Promise<void>) => async () => {
    try {
      if (await setupService.isConfigured()) await run();
    } catch (error) {
      console.error(`[${name}] Failed:`, errorMessage(error));
    }
  };

  scanScheduler.register(whenConfigured('SCAN', () => scanDocuments('scheduler')), () => setupService.reloadRuntimeConfig());

  if (config.reconciliationEnabled === 'yes') {
    cron.schedule(config.reconciliationInterval, whenConfigured('RECONCILIATION', async () => {
      const result = await require('./services/reconciliationService').run();
      if (result.removed) console.log(`[RECONCILIATION] Removed ${result.removed} stale local document(s)`);
    }));
  }

  const actionSyncInterval = process.env.ACTION_SYNC_INTERVAL || '*/10 * * * *';
  if (cron.validate(actionSyncInterval)) {
    cron.schedule(actionSyncInterval, whenConfigured('ACTION SYNC', async () => {
      const result = await actionSyncService.reconcileAllCases();
      if (result.changed || result.failed) console.log(`[ACTION SYNC] checked=${result.checked} changed=${result.changed} failed=${result.failed}`);
    }));
  } else {
    console.warn(`[ACTION SYNC] Ignoring invalid ACTION_SYNC_INTERVAL: ${actionSyncInterval}`);
  }
}

async function startScanning() {
  try {
    registerSchedules();
    if (!await setupService.isConfigured()) {
      console.log('Setup not completed. Open /setup on the published Tagvico address, for example http://localhost:8080/setup with the documented Compose file.');
      return;
    }
    console.log('Configured scan interval:', config.scanInterval);
    if (config.disableAutomaticProcessing !== 'yes') await scanDocuments('startup');
  } catch (error) {
    console.error('[ERROR] in startScanning:', errorMessage(error));
  }
}

// Error handlers
// process.on('SIGTERM', async () => {
//   console.log('Received SIGTERM. Starting graceful shutdown...');
//   try {
//     console.log('Closing database...');
//     await documentModel.closeDatabase(); // Jetzt warten wir wirklich auf den Close
//     console.log('Database closed successfully');
//     process.exit(0);
//   } catch (error) {
//     console.error('[ERROR] during shutdown:', error);
//     process.exit(1);
//   }
// });

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

async function gracefulShutdown(signal: NodeJS.Signals) {
  console.log(`[DEBUG] Received ${signal} signal. Starting graceful shutdown...`);
  try {
    await Promise.all([
      telegramBotService.stop(),
      discordBotService?.stop(),
    ]);
    console.log('[DEBUG] Closing database...');
    await documentModel.closeDatabase();
    console.log('[DEBUG] Database closed successfully');
    process.exit(0);
  } catch (error) {
    console.error(`[ERROR] during ${signal} shutdown:`, error);
    process.exit(1);
  }
}

// Handle both SIGTERM and SIGINT
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Start server
async function startServer() {
  const port = resolveEnv('TAGVICO_AI_PORT', 'ARCHIVISTA_AI_PORT') || 3000;
  try {
    const removedLegacyThumbnails = await removeLegacyPublicThumbnailCache();
    if (removedLegacyThumbnails) {
      console.log(`[SECURITY] Removed ${removedLegacyThumbnails} legacy public thumbnail cache file(s)`);
    }
    await initializeDataDirectory();
    require('./services/paperlessConnection').noteConnection();
    // Idempotent schema migration for the history.diff JSON column.
    historyService.migrate();
    const recoveredReviews = await documentModel.recoverApplyingReviewSuggestions();
    if (recoveredReviews) console.log(`[REVIEW] Recovered ${recoveredReviews} interrupted suggestion(s)`);
    const ocrService = require('./services/ocrService');
    const recovered = await ocrService.recoverInterruptedJobs();
    if (recovered) console.log(`[OCR] Recovered ${recovered} interrupted job(s)`);
    // Warm the dynamic model-pricing catalog (models.dev) in the background so
    // the dashboard cost estimate uses live prices. Non-blocking and offline-safe.
    try {
      require('./services/pricingCatalog').warmUp();
    } catch (error) {
      console.warn('[WARNING] Could not warm model pricing catalog:', errorMessage(error));
    }
    app.listen(port, (error?: Error) => {
      // Express 5 reports listen errors such as a used port here.
      if (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
      }
      console.log(`Server running on port ${port}`);
      telemetryService.start();
      telegramBotService.start();
      startDiscordBot();
      settingsRuntimeSync.onSettingsChange(startDiscordBot);
      startScanning();
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();
