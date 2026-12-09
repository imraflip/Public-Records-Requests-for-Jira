import Resolver from '@forge/resolver';

/**
 * Minimal resolver entry point exposing a health check.
 */
const resolver = new Resolver();

resolver.define('ping', () => ({
  ok: true,
  app: 'public-records-requests-for-jira'
}));

export const handler = resolver.getDefinitions();
