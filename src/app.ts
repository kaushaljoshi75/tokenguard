export {
  buildFastifyApp as buildApp,
  buildFastifyApp,
  type FastifyGatewayContext as GatewayAppContext,
} from './services/fastify/fastify.app.js';
export { buildExpressApp, type ExpressGatewayContext } from './services/express/express.app.js';
