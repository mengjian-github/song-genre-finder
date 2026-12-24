import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    // Node 18 does not resolve ESM specifiers that omit the extension.
    if (
      error &&
      (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "ERR_UNSUPPORTED_DIR_IMPORT") &&
      (specifier.startsWith("./") || specifier.startsWith("../") ||
        (context.parentURL && (specifier.startsWith("/") || specifier.startsWith("file:"))))
    ) {
      let base = specifier;
      if (specifier.startsWith("/")) base = pathToFileURL(specifier).href;
      else if (context.parentURL) base = new URL(specifier, context.parentURL).href;
      if (base.startsWith("file:")) {
        const path = fileURLToPath(base);
        if (existsSync(path) && !path.endsWith(".mjs")) {
          return { url: base + ".mjs", format: "module", shortCircuit: true };
        }
      }
    }
    throw error;
  }
}
