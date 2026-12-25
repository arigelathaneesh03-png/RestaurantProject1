import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { env, getExternalIntegrationsStatus, validateProductionSecrets } from './config/env.js';
import { seedDatabase } from './db/seed.js';
import { initSocketServer } from './realtime/socket.js';
import { authRouter } from './routes/auth.js';
import { customerRouter } from './routes/customer.js';
import { chefRouter } from './routes/chef.js';
import { waiterRouter } from './routes/waiter.js';
import { managerRouter } from './routes/manager.js';
import { paymentsRouter } from './routes/payments.js';

export function createApp() {
  validateProductionSecrets(process.env);
  seedDatabase();

  const app = express();
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(
    cors({
      origin: env.clientOrigin,
      credentials: true,
    })
  );
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());
  app.use('/uploads', express.static(env.uploadsDir));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      integrations: getExternalIntegrationsStatus(),
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/customer', customerRouter);
  app.use('/api/chef', chefRouter);
  app.use('/api/waiter', waiterRouter);
  app.use('/api/manager', managerRouter);
  app.use('/api/payments', paymentsRouter);

  // Global error handler (including multer upload errors)
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[RES API Error]', err.message);
    res.status(400).json({ error: err.message || 'Unexpected server error' });
  });

  return app;
}

const isEntrypoint =
  process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js');

if (isEntrypoint) {
  const app = createApp();
  const server = http.createServer(app);
  initSocketServer(server, env.clientOrigin);

  server.listen(env.port, () => {
    console.log(`RES Server listening on http://localhost:${env.port}`);
  });
}
