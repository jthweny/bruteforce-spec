export const MIMIC_GUIDE_MAX_BYTES = 32 * 1024;

export function mimicGuidePathProblem(value: string): string | undefined {
  const path = value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = path.split("/");
  if (!path || path.length > 512 || /[\x00-\x1f\x7f]/.test(value) || !/\.(?:md|txt)$/i.test(path)
    || parts.some(part => !part || part.startsWith(".") || !/^[\p{L}\p{M}\p{N} _().-]+$/u.test(part))) {
    return "Choose a .md or .txt walkthrough inside this project, using a relative path such as notes/signed-in.md.";
  }
  return undefined;
}
