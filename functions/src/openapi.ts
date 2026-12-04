export function buildOpenApiSpec(issuer: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'HSK Words Checker Study Progress API',
      version: '1.0.0',
      description:
        'OAuth 2.0 protected read-only REST API for accessing a learner’s HSK 1-6 vocabulary progress, due/learning/weak/bookmarked words, and daily study statistics for AI-assisted Chinese study.',
    },
    servers: [{ url: issuer }],
    security: [{ oauth2: ['progress:read'] }],
    components: {
      securitySchemes: {
        oauth2: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: `${issuer}/oauth/authorize`,
              tokenUrl: `${issuer}/oauth/token`,
              scopes: {
                'progress:read':
                  'Read HSK study progress, learning/bookmarked word lists, and daily stats',
              },
            },
          },
        },
      },
    },
    paths: {
      '/api/v1/me': {
        get: {
          operationId: 'getCurrentUser',
          summary: 'Get authenticated learner profile',
          responses: {
            '200': {
              description: 'Authenticated user info',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      uid: { type: 'string' },
                      displayName: { type: ['string', 'null'] },
                      scopes: { type: 'array', items: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/v1/summary': {
        get: {
          operationId: 'getStudySummary',
          summary: 'Get HSK 1-6 progress summary',
          parameters: [
            {
              name: 'mode',
              in: 'query',
              description: 'Study mode: tone (① 声調特訓) or audio (② 音→概念)',
              schema: { type: 'string', enum: ['tone', 'audio'], default: 'tone' },
            },
          ],
          responses: {
            '200': {
              description: 'Summary per HSK level',
            },
          },
        },
      },
      '/api/v1/words': {
        get: {
          operationId: 'listStudyWords',
          summary:
            'List HSK words with learner progress, SRS status, bookmarks, and tone hints',
          parameters: [
            {
              name: 'mode',
              in: 'query',
              schema: { type: 'string', enum: ['tone', 'audio'], default: 'tone' },
            },
            {
              name: 'level',
              in: 'query',
              description: 'Optional HSK level filter (1 to 6). Omit for all levels.',
              schema: { type: 'integer', minimum: 1, maximum: 6 },
            },
            {
              name: 'status',
              in: 'query',
              description:
                'Filter by study status: learning, due, archived, bookmarked, unseen, or all',
              schema: {
                type: 'string',
                enum: ['learning', 'due', 'archived', 'bookmarked', 'unseen', 'all'],
                default: 'learning',
              },
            },
            {
              name: 'result',
              in: 'query',
              description:
                'Filter by last self-evaluation score: madamada, nantonaku, oboeta, or daijobu',
              schema: {
                type: 'string',
                enum: ['madamada', 'nantonaku', 'oboeta', 'daijobu'],
              },
            },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            },
            {
              name: 'offset',
              in: 'query',
              schema: { type: 'integer', minimum: 0, maximum: 5000, default: 0 },
            },
          ],
          responses: {
            '200': {
              description: 'Filtered list of HSK words with progress',
            },
          },
        },
      },
      '/api/v1/stats/daily': {
        get: {
          operationId: 'getDailyStats',
          summary: 'Get daily cumulative study statistics for a mode and HSK level',
          parameters: [
            {
              name: 'mode',
              in: 'query',
              schema: { type: 'string', enum: ['tone', 'audio'], default: 'tone' },
            },
            {
              name: 'level',
              in: 'query',
              required: true,
              schema: { type: 'integer', minimum: 1, maximum: 6 },
            },
            {
              name: 'days',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 365, default: 30 },
            },
          ],
          responses: {
            '200': {
              description: 'Daily cumulative snapshots sorted by date ascending',
            },
          },
        },
      },
    },
  };
}
