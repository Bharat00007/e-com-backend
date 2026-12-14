"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createApp = createApp;
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const crypto_1 = __importDefault(require("crypto"));
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const swagger_ui_express_1 = __importDefault(require("swagger-ui-express"));
const prisma_1 = require("./config/prisma");
const env_1 = require("./config/env");
const swagger_1 = require("./config/swagger");
const rateLimit_1 = require("./middleware/rateLimit");
const errorHandler_1 = require("./middleware/errorHandler");
const csrf_1 = require("./middleware/csrf");
const origins_1 = require("./utils/origins");
const routes_1 = __importDefault(require("./routes"));
const shipping_routes_1 = require("./routes/shipping.routes");
function createApp() {
    const app = (0, express_1.default)();
    app.set('trust proxy', 1);
    app.use((0, helmet_1.default)());
    app.use((0, cors_1.default)({
        origin: (origin, callback) => {
            if ((0, origins_1.isOriginAllowed)(origin)) {
                callback(null, true);
                return;
            }
            callback(null, false);
        },
        credentials: true,
        methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
            'Content-Type',
            'Authorization',
            'x-csrf-token',
            'x-request-id',
            'x-refresh-token',
        ],
        exposedHeaders: ['x-csrf-token', 'x-request-id'],
        optionsSuccessStatus: 204,
    }));
    app.use((0, cookie_parser_1.default)());
    app.use(express_1.default.json({
        limit: '1mb',
        verify: (req, _res, buf) => {
            req.rawBody = buf;
        },
    }));
    app.use(express_1.default.urlencoded({ extended: true, limit: '1mb' }));
    // Safe diagnostic request logging & correlation ID (no tokens, cookies, passwords, or OTPs logged)
    app.use((req, res, next) => {
        const reqId = req.headers['x-request-id']?.slice(0, 64) || crypto_1.default.randomUUID();
        req.requestId = reqId;
        res.setHeader('x-request-id', reqId);
        const start = Date.now();
        res.on('finish', () => {
            if (env_1.env.NODE_ENV !== 'test') {
                const duration = Date.now() - start;
                console.log(`[API] ${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${duration}ms reqId=${reqId}`);
            }
        });
        next();
    });
    app.use('/api', rateLimit_1.generalApiLimiter);
    const healthHandler = async (_req, res) => {
        try {
            await prisma_1.prisma.$queryRaw `SELECT 1`;
            res.json({
                success: true,
                status: 'UP',
                service: 'the-sniff-co-backend',
                environment: env_1.env.NODE_ENV,
                database: 'connected',
                ready: true,
                timestamp: new Date().toISOString(),
            });
        }
        catch {
            res.status(503).json({
                success: false,
                status: 'DOWN',
                service: 'the-sniff-co-backend',
                environment: env_1.env.NODE_ENV,
                database: 'disconnected',
                ready: false,
                error: 'Database connection failed',
                timestamp: new Date().toISOString(),
            });
        }
    };
    // Static uploads directory for local development only (Vercel filesystem is read-only)
    const uploadsDir = path_1.default.resolve(process.cwd(), 'uploads');
    if (!process.env.VERCEL && !fs_1.default.existsSync(uploadsDir)) {
        try {
            fs_1.default.mkdirSync(uploadsDir, { recursive: true });
        }
        catch {
            // Ignore read-only filesystem in serverless environments
        }
    }
    if (fs_1.default.existsSync(uploadsDir)) {
        app.use('/uploads', express_1.default.static(uploadsDir));
    }
    const parentUploads = path_1.default.resolve(process.cwd(), '..', 'uploads');
    if (fs_1.default.existsSync(parentUploads)) {
        app.use('/uploads', express_1.default.static(parentUploads));
    }
    app.get('/', healthHandler);
    app.get('/health', healthHandler);
    app.get('/api/health', healthHandler);
    app.get('/api/v1/health', healthHandler);
    app.use('/api/docs', swagger_ui_express_1.default.serve, swagger_ui_express_1.default.setup(swagger_1.swaggerSpec));
    app.post('/api/webhooks/ekart', shipping_routes_1.ekartWebhookHandler);
    app.use('/api/v1', csrf_1.csrfProtection, routes_1.default);
    app.use(errorHandler_1.errorHandler);
    return app;
}
