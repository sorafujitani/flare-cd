import { parseManifestFile, type Manifest, type ManifestError } from "@flare-cd/core";
import { normalizeDir, type SourceSnapshot } from "./types.ts";

export interface LoadOptions {
  path: string;
  recurse?: boolean;
  exclude?: readonly string[];
}

const manifestExtensions = /\.(ya?ml|json)$/i;

/** Converts a path glob (`**`, `*`, `?`) to an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] as string;
    if (char === "*" && glob[i + 1] === "*") {
      pattern += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

/**
 * Reads every YAML/JSON manifest under `path`. Files or directories whose name
 * starts with `.` or `_` are skipped so helper files can live next to manifests.
 */
export async function loadManifests(
  snapshot: SourceSnapshot,
  options: LoadOptions,
): Promise<{ manifests: Manifest[]; errors: ManifestError[] }> {
  const root = normalizeDir(options.path);
  const excludes = (options.exclude ?? []).map(globToRegExp);
  const decoder = new TextDecoder();
  const files = (await snapshot.listFiles(root)).filter((file) => {
    const relative = root === "" ? file : file.slice(root.length + 1);
    if (!manifestExtensions.test(relative)) return false;
    if (options.recurse === false && relative.includes("/")) return false;
    if (relative.split("/").some((segment) => segment.startsWith(".") || segment.startsWith("_")))
      return false;
    return !excludes.some((re) => re.test(relative));
  });
  if (files.length === 0) {
    return {
      manifests: [],
      errors: [{ file: root || ".", message: "no manifests found under source path" }],
    };
  }
  const manifests: Manifest[] = [];
  const errors: ManifestError[] = [];
  for (const file of files) {
    const parsed = parseManifestFile(decoder.decode(await snapshot.readFile(file)), file);
    manifests.push(...parsed.manifests);
    errors.push(...parsed.errors);
  }
  return { manifests, errors };
}
