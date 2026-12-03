import { join, relative } from 'node:path';
import { gitRoot } from './inspect.ts';
import { existingText } from './values.ts';

export function reportLegacyInstructions(root: string) {
  const agents = join(gitRoot(root), 'AGENTS.md');
  const shown = relative(root, agents);
  const lines = existingText(agents)?.split('\n') ?? [];
  lines.forEach((line, index) => {
    if (line.includes('作業を終える前に') && line.includes('check:feedback')) {
      console.log(
        `reinはAGENTS.mdへ指示を書かなくなりました。以前の指示は変更しません。要らなければ消してください: ${shown}:${index + 1}`,
      );
    }
  });
}
