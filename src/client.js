// Bundler entry: `import 'copyiest/client'` (safe during SSR, it does nothing without `window`).
// Without a bundler, use <script src="/copyiest/client.js"> served by the copyiest handler.
import { main } from './client-main.js';

main();
