export function describeCodeBlock(text: string) {
  const lines = text.split(/\r\n?|\n/);
  return {
    lineCount: lines.length,
    preview: lines.find((line) => line.trim())?.trim() ?? '',
  };
}

export function initiallyCollapsed(lineCount: number, fromSavedNote: boolean) {
  return fromSavedNote && lineCount > 10;
}

export function markdownFence(text: string, language: string) {
  // A closing fence may be indented by up to three spaces.
  let size = 3;
  for (const match of text.matchAll(/^ {0,3}(`{3,})/gm)) {
    size = Math.max(size, match[1].length + 1);
  }
  const fence = '`'.repeat(size);
  return fence + language + '\n' + text + '\n' + fence;
}
