// Type declarations for the virtual modules injected by vitest.config.mts.
declare module 'virtual:test-ai-config' {
  import type { AiConfig } from '../src/types/ai-config';

  /** The AI vault used by the tests (live vault or ai.sample.json). */
  const config: AiConfig;
  export default config;
  /** Where the vault came from. */
  export const source: 'live' | 'sample';
}
