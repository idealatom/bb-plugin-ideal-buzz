// Bundles the server with the page inside it. Codex installs the plugin straight from git, so the result is in there too.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { build, type BuildOptions } from "esbuild";

export const OUTPUT = "codex/server.cjs";

async function bundle(options: BuildOptions): Promise<string> {
  const { outputFiles } = await build({ bundle: true, legalComments: "none", ...options, write: false });
  return outputFiles[0]!.text;
}

export async function bundled(): Promise<string> {
  const script = await bundle({ entryPoints: ["codex/page.tsx"], format: "esm", minify: true });
  const html = readFileSync("codex/page.html", "utf8").replace("</script>", () => `${script}</script>`);
  return bundle({
    entryPoints: ["codex/main.ts"], platform: "node", target: "node22", outfile: OUTPUT,
    define: { PAGE_HTML: JSON.stringify(html), ICON_SVG: JSON.stringify(readFileSync("icon.svg", "utf8")) },
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) writeFileSync(OUTPUT, await bundled());
