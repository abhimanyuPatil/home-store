import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import serverless from 'serverless-http';

import { createApp } from './app.js';
import { validateProductionConfig } from './shared/config.js';

validateProductionConfig();
const app = createApp();

const serverlessHandler = serverless(app, {
  request: { source: 'AWS_API_GATEWAY_V2' },
});

export const handler = (event: APIGatewayProxyEventV2, context: Context) =>
  serverlessHandler(event, context);
