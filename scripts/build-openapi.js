'use strict';

// Writes dist/openapi.json from the @swagger comments in the TypeScript sources.
// It is part of the backend build, so a start does not have to parse them.

const fs = require('node:fs');
const path = require('node:path');
const swaggerJSDoc = require('swagger-jsdoc');

const root = path.resolve(__dirname, '..');

const swaggerDefinition = {
  openapi: '3.0.0',
  info: {
    title: 'Tagvico AI API Documentation',
    version: '1.0.0',
    description: 'API documentation for Tagvico AI',
    license: {
      name: 'MIT',
      url: 'https://opensource.org/licenses/MIT',
    },
    contact: {
      name: 'arturict',
      url: 'https://github.com/arturict',
    },
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Development server',
    },
    // Add production server details if applicable
  ],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT authentication token obtained from the /login endpoint. The token should be included in the Authorization header as "Bearer {token}".'
      },
      ApiKeyAuth: {
        type: 'apiKey',
        in: 'header',
        name: 'x-api-key',
        description: 'API key for programmatic access. This key can be generated or regenerated using the /api/key-regenerate endpoint. Include the key in the x-api-key header for authentication. A change that names a record or carries document text also needs the X-Tagvico-Connection header with the value from the answer that contained the record; without it the answer is 409.'
      },
    },
  },
  security: [
    { BearerAuth: [] },
    { ApiKeyAuth: [] }
  ]
};

const options = {
  swaggerDefinition,
  apis: ['server.ts', 'routes/*.ts', 'schemas.ts'].map((source) => path.join(root, source)),
  failOnErrors: true
};

const specification = swaggerJSDoc(options);
if (!Object.keys(specification.paths || {}).length) throw new Error('No API documentation found');
fs.writeFileSync(path.join(root, 'dist/openapi.json'), JSON.stringify(specification));
