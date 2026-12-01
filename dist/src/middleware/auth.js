"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requireCustomerAuth = requireCustomerAuth;
exports.optionalCustomerAuth = optionalCustomerAuth;
exports.requireAdminAuth = requireAdminAuth;
exports.requireAdminRole = requireAdminRole;
const errors_1 = require("../utils/errors");
const jwt_1 = require("../utils/jwt");
const prisma_1 = require("../config/prisma");
const sessionService_1 = require("../services/sessionService");
const cookies_1 = require("../utils/cookies");
function extractBearerToken(req) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
        const headerToken = authHeader.slice(7).trim();
        if (headerToken)
            return headerToken;
    }
    return undefined;
}
async function requireCustomerAuth(req, _res, next) {
    // Fast path if session was already validated by earlier middleware (e.g. CSRF)
    if (req.customer) {
        next();
        return;
    }
    // 1. Primary path: PostgreSQL-backed opaque server session via HttpOnly `sid` cookie
    const sidCookie = req.cookies?.[cookies_1.CUSTOMER_SESSION_COOKIE];
    if (sidCookie) {
        const validated = await (0, sessionService_1.validateCustomerSession)(sidCookie);
        if (!validated) {
            throw new errors_1.UnauthorizedError('Session expired or revoked. Please sign in again.');
        }
        req.customer = {
            id: validated.customer.id,
            email: validated.customer.email,
            fullName: validated.customer.fullName,
            status: validated.customer.status,
        };
        req.customerSession = {
            id: validated.session.id,
            csrfSecret: validated.session.csrfSecret,
        };
        next();
        return;
    }
    // 2. Fallback: Explicit Bearer token (for automated API tests / programmatic Swagger clients)
    const bearerToken = extractBearerToken(req);
    if (bearerToken) {
        try {
            const payload = (0, jwt_1.verifyAccessToken)(bearerToken);
            if (payload.type === 'customer') {
                const found = await prisma_1.prisma.customer.findUnique({
                    where: { id: payload.sub },
                    select: { id: true, email: true, fullName: true, status: true },
                });
                if (found && found.status === 'ACTIVE') {
                    req.customer = found;
                    next();
                    return;
                }
            }
        }
        catch {
            // Invalid bearer token
        }
    }
    throw new errors_1.UnauthorizedError('Customer authentication required');
}
async function optionalCustomerAuth(req, _res, next) {
    // Fast path if session/guest was already validated by earlier middleware (e.g. CSRF)
    if (req.customer || req.guestSession) {
        next();
        return;
    }
    // 1. Check PostgreSQL CustomerSession (`sid` cookie)
    const sidCookie = req.cookies?.[cookies_1.CUSTOMER_SESSION_COOKIE];
    if (sidCookie) {
        const validated = await (0, sessionService_1.validateCustomerSession)(sidCookie);
        if (validated) {
            req.customer = {
                id: validated.customer.id,
                email: validated.customer.email,
                fullName: validated.customer.fullName,
                status: validated.customer.status,
            };
            req.customerSession = {
                id: validated.session.id,
                csrfSecret: validated.session.csrfSecret,
            };
            next();
            return;
        }
    }
    else {
        // Only consider Bearer token when no customer session cookie is present
        const bearerToken = extractBearerToken(req);
        if (bearerToken) {
            try {
                const payload = (0, jwt_1.verifyAccessToken)(bearerToken);
                if (payload.type === 'customer') {
                    const found = await prisma_1.prisma.customer.findUnique({
                        where: { id: payload.sub },
                        select: { id: true, email: true, fullName: true, status: true },
                    });
                    if (found && found.status === 'ACTIVE') {
                        req.customer = found;
                        next();
                        return;
                    }
                }
            }
            catch {
                // Continue as guest
            }
        }
    }
    // 2. If not authenticated customer, inspect isolated GuestSession (`gsid` cookie)
    const gsidCookie = req.cookies?.[cookies_1.GUEST_SESSION_COOKIE];
    if (gsidCookie) {
        const guestSession = await (0, sessionService_1.validateGuestSession)(gsidCookie);
        if (guestSession) {
            req.guestSession = {
                id: guestSession.id,
                csrfSecret: guestSession.csrfSecret,
            };
        }
    }
    next();
}
async function requireAdminAuth(req, _res, next) {
    const tokens = [];
    const bearer = extractBearerToken(req);
    if (bearer)
        tokens.push(bearer);
    const cookieToken = req.cookies?.accessToken;
    if (cookieToken && !tokens.includes(cookieToken)) {
        tokens.push(cookieToken);
    }
    if (tokens.length === 0)
        throw new errors_1.UnauthorizedError('Admin authentication required');
    let admin = null;
    for (const token of tokens) {
        try {
            const payload = (0, jwt_1.verifyAccessToken)(token);
            if (payload.type === 'admin') {
                const found = await prisma_1.prisma.adminUser.findUnique({
                    where: { id: payload.sub },
                    select: { id: true, email: true, fullName: true, role: true, permissions: true, status: true },
                });
                if (found && found.status === 'ACTIVE') {
                    admin = found;
                    break;
                }
            }
        }
        catch {
            // Continue to next candidate token
        }
    }
    if (!admin) {
        throw new errors_1.UnauthorizedError('Administrator authentication required or token invalid');
    }
    req.admin = admin;
    next();
}
function requireAdminRole(...allowedRoles) {
    return (req, _res, next) => {
        if (!req.admin)
            throw new errors_1.UnauthorizedError('Admin authentication required');
        if (req.admin.role === 'SUPER_ADMIN' || allowedRoles.includes(req.admin.role)) {
            next();
            return;
        }
        throw new errors_1.ForbiddenError('Insufficient admin role permissions');
    };
}
