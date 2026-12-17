import compression from 'compression';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import apiRoutes from './routes/api.js';
import { createSecurityMiddleware, getAllowedOrigins } from './middleware/securityMiddleware.js';
import { callListCacheMiddleware } from './utils/callListCache.js';
import { performanceDirtyMiddleware } from './utils/performanceDirty.js';
import { getWorkshopTimezone } from './utils/workshopTime.js';
import { isLoopbackAddress, opsMetricsMiddleware, renderPrometheusMetrics } from './utils/opsMetrics.js';

const app = express();
const securityMiddleware = createSecurityMiddleware(getAllowedOrigins());

app.use(compression());
app.use(opsMetricsMiddleware);
app.use(callListCacheMiddleware);
app.use(performanceDirtyMiddleware);

app.use((req, res, next) => {
  const rawCookieHeader = req.headers.cookie || '';
  const cookies = {};

  for (const chunk of rawCookieHeader.split(';')) {
    const [key, ...rest] = chunk.trim().split('=');
    if (key) {
      cookies[key] = decodeURIComponent(rest.join('='));
    }
  }

  req.cookies = cookies;
  next();
});

app.use(securityMiddleware);
app.use((req, res, next) => {
  if (req.path === '/api/v1/call-list' || req.path === '/api/v1/follow-ups') {
    res.set('X-Workshop-Timezone', getWorkshopTimezone());
    res.set('Access-Control-Expose-Headers', 'X-Workshop-Timezone');
  }
  next();
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/metrics', (req, res) => {
  const token = String(process.env.METRICS_SCRAPE_TOKEN || '').trim();
  const authHeader = String(req.headers.authorization || '');
  const expectedHeader = token ? `Bearer ${token}` : '';
  const hasToken = Boolean(
    token
    && authHeader.length === expectedHeader.length
    && timingSafeEqual(Buffer.from(authHeader), Buffer.from(expectedHeader)),
  );
  if (!isLoopbackAddress(req.socket?.remoteAddress) && !hasToken) {
    return res.status(403).json({ message: 'Metrics endpoint is restricted to localhost.' });
  }
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  return res.send(renderPrometheusMetrics());
});

app.use('/api/v1', apiRoutes);

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({
    message: 'An unexpected error occurred.',
  });
});

export default app;
