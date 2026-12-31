/**
 * Return the top-level frontmatter entries (including their continuation lines)
 * whose keys are not in `managedKeys`, so a rewrite can keep the user's own properties.
 */
export function extraFrontmatterLines(doc: string, managedKeys: string[]): string[] {
  const lines = doc.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return [];
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) return [];

  const kept: string[] = [];
  let keeping = false;
  for (const line of lines.slice(1, end)) {
    // A new entry starts at column 0; indented and "- " lines continue the previous one.
    const key = line.match(/^(?![\s#]|-\s)([^:]+):/)?.[1].trim().replace(/^["']|["']$/g, "");
    if (key !== undefined) keeping = !managedKeys.includes(key);
    if (keeping && line.trim()) kept.push(line);
  }
  return kept;
}
