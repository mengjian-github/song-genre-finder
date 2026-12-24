// Plain-ESM loader for Node < 22: lets offline tests import this repo's
// .mjs backend modules from one .mjs file with no build step.
// Usage: node -r ./scripts/run-mjs.mjs <entry.mjs>
const { register } = require("node:module");
const { pathToFileURL } = require("node:url");
register("./run-mjs-loader.mjs", pathToFileURL(__filename));
