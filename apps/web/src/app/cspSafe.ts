// Must be the first import of main.tsx. Ensures zod 4 runs in jitless mode if any dependency
// loads it, avoiding `Function("")` probes under the strict `script-src 'self'` page CSP.

const g = globalThis as { __zod_globalConfig?: { jitless?: boolean } };
g.__zod_globalConfig ??= {};
g.__zod_globalConfig.jitless = true;

export {};
