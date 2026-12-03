import module from 'node:module';
import { resolve } from './resolve-companion.mjs';

// registerHooks (in-thread, synchronous) where available; module.register is deprecated.
if (module.registerHooks) module.registerHooks({ resolve });
else module.register('./resolve-companion.mjs', import.meta.url);
