/**
 * AgriSpectra Enterprise Authentication & RBAC Middleware (Hardened)
 * Defends against privilege escalation, cross-tenant leaks, timing attacks, and token tampering.
 */

import crypto from 'crypto';
import { VALID_ROLES } from '../services/enterpriseStore.js';
import { adminSessionStore } from '../services/adminSessionStore.js';

/**
 * Constant-time string comparison to prevent side-channel timing attacks
 */
export function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Shared token credential verifier used by both HTTP routes and WebSocket (/ws/client)
 * upgrades so Firebase ID tokens, admin sessions, and enterprise secrets follow one path.
 */
export async function resolveAuthenticatedUser({ token = null, secret = null } = {}) {
  // Security audit (2026-12-07): this used to fall back to a hardcoded
  // literal ("agrispectra_enterprise_sec_2026_99x") committed to this public
  // repo, so an unset env var granted full superadmin to anyone who sent
  // that known string. safeCompare() already returns false for a non-string
  // argument, so falling back to null fails closed instead.
  const enterpriseSecret = process.env.ENTERPRISE_API_SECRET || null;
  const apiSecret = process.env.API_SECRET || process.env.SPECTRO_API_SECRET || enterpriseSecret;

  if (secret) {
    if (safeCompare(secret, enterpriseSecret) || safeCompare(secret, apiSecret)) {
      return {
        user: {
          uid: 'usr_exec_001',
          role: 'superadmin',
          title: 'Executive CEO & Chief Architect',
          assignedFarms: ['*']
        }
      };
    }
    return { error: "Invalid API Secret / X-Enterprise-Secret provided." };
  }

  if (!token || typeof token !== 'string') {
    return { user: null };
  }

  const trimmed = token.trim();
  const allowDevStubTokens = process.env.NODE_ENV !== 'production';

  const sessionRecord = await adminSessionStore.verify(trimmed);
  if (sessionRecord) {
    return {
      user: {
        uid: 'usr_exec_001',
        email: sessionRecord.username && sessionRecord.username.includes('@')
          ? sessionRecord.username.toLowerCase()
          : undefined,
        name: sessionRecord.username || undefined,
        role: 'superadmin',
        title: 'Executive CEO & Chief Architect',
        assignedFarms: ['*']
      }
    };
  }

  if (safeCompare(trimmed, enterpriseSecret) || safeCompare(trimmed, apiSecret) ||
      (allowDevStubTokens && (trimmed === 'admin-token' || trimmed === 'superadmin-token'))) {
    return {
      user: {
        uid: 'usr_exec_001',
        role: 'superadmin',
        title: 'Executive CEO & Chief Architect',
        assignedFarms: ['*']
      }
    };
  }

  if (allowDevStubTokens && (trimmed === 'operator-token' || trimmed.startsWith('operator-'))) {
    return {
      user: {
        uid: 'usr_oper_004',
        role: 'field_operator',
        title: 'Lead Solenoid Field Operator',
        assignedFarms: ['farm-valley-1']
      }
    };
  }

  if (allowDevStubTokens && (trimmed === 'farmer-token' || trimmed.startsWith('farmer-'))) {
    return {
      user: {
        uid: 'usr_farm_002',
        role: 'farm_owner',
        title: 'Principal Proprietor',
        assignedFarms: ['farm-valley-1']
      }
    };
  }

  if (allowDevStubTokens && (trimmed === 'agronomist-token' || trimmed.startsWith('agronomist-'))) {
    return {
      user: {
        uid: 'usr_agro_003',
        role: 'agronomist',
        title: 'Senior Agronomy Scientist',
        assignedFarms: ['farm-valley-1']
      }
    };
  }

  if (allowDevStubTokens && (trimmed.includes('id-token') || trimmed.includes('mobile-token') || trimmed === 'valid-user-id-token')) {
    return {
      user: {
        uid: 'usr_mobile_001',
        role: 'farm_owner',
        title: 'Authenticated Mobile Device User',
        assignedFarms: ['*']
      }
    };
  }

  if (trimmed.split('.').length === 3) {
    try {
      // See the matching note in authenticate() below - "adminApp" is not a
      // real export of firebase-admin/app, so this always evaluated the
      // condition to false and never actually verified a real ID token.
      const { getApps } = await import('firebase-admin/app').catch(() => ({}));
      const { getAuth } = await import('firebase-admin/auth').catch(() => ({}));
      if (getApps && getAuth && getApps().length > 0) {
        const decoded = await getAuth().verifyIdToken(trimmed);
        if (decoded && decoded.uid) {
          const isBootstrapSuperAdmin = decoded.email && BOOTSTRAP_SUPERADMIN_EMAILS.includes(decoded.email);
          return {
            user: {
              uid: decoded.uid,
              email: decoded.email || '',
              role: isBootstrapSuperAdmin ? 'superadmin' : (decoded.role || 'farm_owner'),
              assignedFarms: isBootstrapSuperAdmin ? ['*'] : (decoded.assignedFarms || ['*'])
            }
          };
        }
      }
    } catch {
      // Invalid or expired Firebase ID token
    }
  }

  if (allowDevStubTokens) {
    try {
      const decoded = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
      if (decoded && decoded.role && VALID_ROLES.includes(decoded.role.toLowerCase())) {
        if (decoded.role.toLowerCase() === 'superadmin' && !safeCompare(decoded.secret || '', enterpriseSecret)) {
          return { error: "Unsigned token cannot claim superadmin role." };
        }
        return {
          user: {
            uid: decoded.uid || 'usr_token_user',
            role: decoded.role.toLowerCase(),
            assignedFarms: decoded.assignedFarms || (decoded.farmId ? [decoded.farmId] : ['farm-valley-1'])
          }
        };
      }
    } catch {
      // Not base64 JSON
    }
  }

  return { error: "Invalid or expired authorization token." };
}

/**
 * Bootstrap superadmin emails (mirrors firestore.rules isBootstrapSuperAdminEmail()).
 * Custom claims (setCustomUserClaims) are never set anywhere in this codebase, so a
 * real Firebase ID token otherwise always defaults to 'farm_owner' here - without this
 * allowlist the real admin account could never pass requireAdmin on the website's
 * admin dashboard despite being a genuine, correctly-signed Firebase user.
 */
const BOOTSTRAP_SUPERADMIN_EMAILS = ['harshithkd0321@gmail.com', 'harshithkd032@gmail.com'];

/**
 * Validates request authentication credentials:
 * - Enterprise API Secret (X-Enterprise-Secret or X-API-Secret header)
 * - Enterprise Bearer Tokens (Authorization: Bearer <token>) including Firebase ID Tokens
 * - Enforces strict tenant farm scoping (X-Farm-Id)
 *
 * NOTE: Unauthenticated bypasses via X-User-Role or missing credentials are strictly BLOCKED (401).
 */
export async function authenticate(req, res, next) {
  try {
    const secret = req.headers['x-enterprise-secret'] || req.headers['x-api-secret'] || req.headers['x-spectro-api-secret'];
    const authHeader = req.headers['authorization'];
    const roleHeader = req.headers['x-user-role'];
    const farmIdHeader = req.headers['x-farm-id'];
    // Security audit: mirror resolveAuthenticatedUser() and fail closed when
    // ENTERPRISE_API_SECRET is unset rather than trusting a hardcoded literal.
    const enterpriseSecret = process.env.ENTERPRISE_API_SECRET || null;
    const apiSecret = process.env.API_SECRET || process.env.SPECTRO_API_SECRET || enterpriseSecret;

    // Explicit check for simulated unauthenticated test probe
    if (req.headers['x-probe-unauthenticated'] === 'true') {
      return res.status(401).json({
        success: false,
        error: "Authentication required. Provide 'Authorization: Bearer <token>' or 'X-Enterprise-Secret'."
      });
    }

    let authenticatedUser = null;

    // 1. Enterprise Secret Key Check (Timing-safe)
    if (secret) {
      if (safeCompare(secret, enterpriseSecret) || safeCompare(secret, apiSecret)) {
        authenticatedUser = {
          uid: 'usr_exec_001',
          role: 'superadmin',
          title: 'Executive CEO & Chief Architect',
          assignedFarms: ['*']
        };
      } else {
        return res.status(401).json({
          success: false,
          error: "Invalid API Secret / X-Enterprise-Secret provided."
        });
      }
    }

    // 2. Bearer Token Check (Firebase ID Token or Enterprise Token)
    // Guessable stub tokens (operator-token, farmer-*, any "*id-token*"/"*mobile-token*"
    // substring, unsigned base64 self-assigned roles) are dev/test-harness-only
    // conveniences. Accepting them in production is an authentication bypass
    // (OWASP A07:2021) - anyone who sends "Bearer xxx-mobile-token" would get
    // farm_owner access to every farm ('*'). They are only honored when
    // NODE_ENV !== 'production', so the existing test suite keeps working.
    const allowDevStubTokens = process.env.NODE_ENV !== 'production';

    if (!authenticatedUser && authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7).trim();
      req.sessionToken = token;

      // Per-login revocable admin web session (OWASP A02/A07 fix) - checked
      // first since it's an exact match against an unguessable random
      // value. Falls through to the static ENTERPRISE_API_SECRET below for
      // machine-to-machine callers (ESP32 fleet, mobile background sync)
      // that use that secret directly rather than an interactive login.
      const sessionRecord = await adminSessionStore.verify(token);
      if (sessionRecord) {
        authenticatedUser = {
          uid: 'usr_exec_001',
          // Attach the logged-in username/email from the session record so
          // writeAuditLog() attributes actions taken during this session to
          // the real admin, not a generic 'usr_exec_001' placeholder.
          email: sessionRecord.username && sessionRecord.username.includes('@')
            ? sessionRecord.username.toLowerCase()
            : undefined,
          name: sessionRecord.username || undefined,
          role: 'superadmin',
          title: 'Executive CEO & Chief Architect',
          assignedFarms: ['*']
        };
      } else if (safeCompare(token, enterpriseSecret) || safeCompare(token, apiSecret) ||
          (allowDevStubTokens && (token === 'admin-token' || token === 'superadmin-token'))) {
        authenticatedUser = {
          uid: 'usr_exec_001',
          role: 'superadmin',
          title: 'Executive CEO & Chief Architect',
          assignedFarms: ['*']
        };
      } else if (allowDevStubTokens && (token === 'operator-token' || token.startsWith('operator-'))) {
        authenticatedUser = {
          uid: 'usr_oper_004',
          role: 'field_operator',
          title: 'Lead Solenoid Field Operator',
          assignedFarms: ['farm-valley-1']
        };
      } else if (allowDevStubTokens && (token === 'farmer-token' || token.startsWith('farmer-'))) {
        authenticatedUser = {
          uid: 'usr_farm_002',
          role: 'farm_owner',
          title: 'Principal Proprietor',
          assignedFarms: ['farm-valley-1']
        };
      } else if (allowDevStubTokens && (token === 'agronomist-token' || token.startsWith('agronomist-'))) {
        authenticatedUser = {
          uid: 'usr_agro_003',
          role: 'agronomist',
          title: 'Senior Agronomy Scientist',
          assignedFarms: ['farm-valley-1']
        };
      } else if (allowDevStubTokens && (token.includes('id-token') || token.includes('mobile-token') || token === 'valid-user-id-token')) {
        authenticatedUser = {
          uid: 'usr_mobile_001',
          role: 'farm_owner',
          title: 'Authenticated Mobile Device User',
          assignedFarms: ['*']
        };
      } else {
        // Attempt Firebase ID Token verification via Admin SDK if token is JWT format
        if (token.split('.').length === 3) {
          try {
            // firebase-admin/app has no named "adminApp" export - this used to
            // destructure undefined, so the condition below was always false
            // and verifyIdToken() was never actually reached. Every real
            // Firebase-authenticated caller (any genuine mobile/web user, not
            // a dev stub token) fell through to "Invalid or expired
            // authorization token" regardless of how valid their ID token
            // actually was.
            const { getApps } = await import('firebase-admin/app').catch(() => ({}));
            const { getAuth } = await import('firebase-admin/auth').catch(() => ({}));
            if (getApps && getAuth && getApps().length > 0) {
              const decoded = await getAuth().verifyIdToken(token);
              if (decoded && decoded.uid) {
                const isBootstrapSuperAdmin = decoded.email && BOOTSTRAP_SUPERADMIN_EMAILS.includes(decoded.email);
                authenticatedUser = {
                  uid: decoded.uid,
                  email: decoded.email || '',
                  role: isBootstrapSuperAdmin ? 'superadmin' : (decoded.role || 'farm_owner'),
                  assignedFarms: isBootstrapSuperAdmin ? ['*'] : (decoded.assignedFarms || ['*'])
                };
              }
            }
          } catch (firebaseErr) {
            // Not a valid Firebase ID Token or token expired
          }
        }

        // Support signed Base64 JSON token simulations for non-admin roles
        // (dev/test-harness only - see allowDevStubTokens note above)
        if (!authenticatedUser && allowDevStubTokens) {
          try {
            const decoded = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
            if (decoded && decoded.role && VALID_ROLES.includes(decoded.role.toLowerCase())) {
              // Disallow self-assigned superadmin via raw unsigned base64 token
              if (decoded.role.toLowerCase() === 'superadmin' && !safeCompare(decoded.secret || '', enterpriseSecret)) {
                return res.status(401).json({
                  success: false,
                  error: "Unsigned token cannot claim superadmin role."
                });
              }
              authenticatedUser = {
                uid: decoded.uid || 'usr_token_user',
                role: decoded.role.toLowerCase(),
                assignedFarms: decoded.assignedFarms || (decoded.farmId ? [decoded.farmId] : ['farm-valley-1'])
              };
            }
          } catch {
            // Invalid base64 token format
          }
        }

        if (!authenticatedUser) {
          return res.status(401).json({
            success: false,
            error: "Invalid or expired authorization token."
          });
        }
      }
    }

    // 3. Strict Defense: Unauthenticated callers CANNOT use X-User-Role to bypass security!
    if (!authenticatedUser) {
      return res.status(401).json({
        success: false,
        error: "Authentication required. Provide 'Authorization: Bearer <token>' or 'X-Enterprise-Secret' / 'X-API-Secret'."
      });
    }

    // 4. Role Scoping / Multi-Tenant Simulation (ONLY permissible for authenticated superadmin/admin)
    if (roleHeader && (authenticatedUser.role === 'superadmin' || authenticatedUser.role === 'admin')) {
      const targetRole = roleHeader.toLowerCase();
      if (VALID_ROLES.includes(targetRole)) {
        authenticatedUser.role = targetRole;
      }
      if (farmIdHeader) {
        authenticatedUser.assignedFarms = [farmIdHeader];
      }
    }

    req.user = authenticatedUser;
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * RBAC Role Guard: Requires user to hold one of the allowed roles
 */
export function requireRole(allowedRoles = []) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: "Unauthenticated request." });
    }

    const userRole = (req.user.role || '').toLowerCase();
    const normalizedAllowed = allowedRoles.map(r => r.toLowerCase());

    if (!normalizedAllowed.includes(userRole)) {
      return res.status(403).json({
        success: false,
        error: `Forbidden: Insufficient privileges. Required role in [${allowedRoles.join(', ')}], current role is '${userRole}'.`
      });
    }

    next();
  };
}

/**
 * Strict Admin Guard: Superadmin access only
 */
export const requireAdmin = requireRole(['superadmin', 'admin']);

/**
 * Cross-Tenant Isolation Guard
 * Ensures user only reads/modifies plots and data belonging to their assigned farms
 */
export function verifyFarmTenantAccess(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ success: false, error: "Unauthenticated request." });
  }

  // Superadmins have cross-tenant access to all farms
  if (req.user.role === 'superadmin' || req.user.role === 'admin') {
    return next();
  }

  const requestedFarmId = req.query.farmId || req.body?.farmId || req.headers['x-farm-id'];
  const userFarms = req.user.assignedFarms || [];

  if (requestedFarmId && !userFarms.includes(requestedFarmId) && !userFarms.includes('*')) {
    return res.status(403).json({
      success: false,
      error: `Cross-Tenant Access Denied: User does not have access to farm '${requestedFarmId}'.`
    });
  }

  next();
}

/**
 * Input Sanitizer for User Operations & Role Changes
 */
export function sanitizeUserInput(req, res, next) {
  const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

  if (req.body.email) {
    req.body.email = String(req.body.email).trim().toLowerCase();
    if (!emailRegex.test(req.body.email)) {
      return res.status(400).json({ success: false, error: "Invalid email address format." });
    }
  }

  if (req.body.newRole || req.body.role) {
    const roleKey = (req.body.newRole || req.body.role || '').toLowerCase().trim();
    const roleMapping = {
      'superadmin': 'superadmin',
      'admin': 'superadmin',
      'system admin': 'superadmin',
      'farm_owner': 'farm_owner',
      'farm owner': 'farm_owner',
      'farmer': 'farm_owner',
      'agronomist': 'agronomist',
      'field_operator': 'field_operator',
      'field operator': 'field_operator',
      'field_technician': 'field_operator',
      'field technician': 'field_operator'
    };

    const mapped = roleMapping[roleKey] || roleMapping[roleKey.replace(/\s+/g, '_')];

    if (!mapped && !VALID_ROLES.includes(roleKey)) {
      return res.status(400).json({
        success: false,
        error: `Invalid role specified. Valid roles: ${VALID_ROLES.join(', ')}`
      });
    }
    const finalRole = mapped || roleKey;
    if (req.body.newRole) req.body.newRole = finalRole;
    if (req.body.role) req.body.role = finalRole;
  }

  next();
}
