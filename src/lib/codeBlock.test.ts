import { describe, expect, it } from 'vitest';
import { describeCodeBlock, initiallyCollapsed, markdownFence } from './codeBlock';

describe('guide code block summaries', () => {
  it('counts editable lines and skips blank lines in the preview', () => {
    expect(describeCodeBlock('')).toEqual({ lineCount: 1, preview: '' });
    expect(describeCodeBlock(' \r\n\t\r\n  echo  hello\r\n')).toEqual({
      lineCount: 4,
      preview: 'echo  hello',
    });
  });

  it('only folds saved blocks over ten lines on load', () => {
    expect(initiallyCollapsed(10, true)).toBe(false);
    expect(initiallyCollapsed(11, true)).toBe(true);
    expect(initiallyCollapsed(100, false)).toBe(false);
  });

  it('chooses a fence longer than any potential closing delimiter', () => {
    expect(markdownFence('  ````\n  next', 'md')).toBe('`````md\n  ````\n  next\n`````');
  });
});
