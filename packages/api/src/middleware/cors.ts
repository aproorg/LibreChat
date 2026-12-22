import type { RequestHandler } from 'express';

/** Paths that may receive credentialed cross-origin calls; prefixes match on segment boundaries. */
const EXACT_PATHS = ['/api/auth/refresh', '/api/permissions/search-principals'];
const PREFIXES = ['/api/skills', '/api/permissions/skill'];

const inScope = (path: string) =>
  EXACT_PATHS.includes(path) ||
  PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

/**
 * Credentialed CORS for an exact allow-list of origins on the scoped paths only.
 * Every other request goes to `fallback` (the global `cors()`) unchanged. Headers are written
 * by hand rather than adding the `cors` package as a dependency of this workspace.
 */
export function createScopedCors({
  origins,
  fallback,
}: {
  origins?: string[];
  fallback: RequestHandler;
}): RequestHandler {
  if (!origins?.length) {
    return fallback;
  }
  const allowed = new Set(origins);
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin || !allowed.has(origin) || !inScope(req.path)) {
      return fallback(req, res, next);
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.vary('Origin');
    if (req.method !== 'OPTIONS') {
      return next();
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
  };
}
