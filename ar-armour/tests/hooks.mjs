import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const SRC = new URL("../src/", import.meta.url);

export async function resolve(specifier, context, next) {
  let target = null;
  if (specifier.startsWith("@/")) target = path.join(decodeURIComponent(SRC.pathname), specifier.slice(2));
  else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:") && /\.tsx?$/.test(context.parentURL)) {
    target = path.resolve(path.dirname(new URL(context.parentURL).pathname), specifier);
  }
  if (target) for (const ext of ["", ".ts", ".tsx", "/index.ts"]) if (isFile(target + ext)) return { url: pathToFileURL(target + ext).href, shortCircuit: true };
  return next(specifier, context);
}
