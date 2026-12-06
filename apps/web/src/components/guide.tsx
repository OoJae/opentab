/** Parts the long-form pages share (/build, /guides/*): a command with its labels, a repository link. */
import { COMMANDS, type CommandName } from '../guides/commands.js';
import { REPO_URL, repoFile } from '../guides/links.js';
import { CodeBlock, Label } from './ui.js';

/** One command of guides/commands.ts, labelled when it is not on npm yet or runs from a checkout. */
export function CommandBlock({ name }: { name: CommandName }) {
  const c = COMMANDS[name];
  return (
    <>
      {'unreleased' in c && c.unreleased ? (
        <p className="small">
          <Label kind="unreleased" /> needs the next release of the CLI; npm has 0.1.6. From a checkout, run{' '}
          <code>pnpm --dir packages/cli opentab …</code> instead of <code>npx @useopentab/cli …</code>.
        </p>
      ) : null}
      {'checkout' in c && c.checkout ? (
        <p className="small">
          <Label kind="checkout" /> runs in a clone of the public repository (<code>git clone {REPO_URL}</code>)
          after <code>pnpm install</code>.
        </p>
      ) : null}
      <CodeBlock label={`Command: ${name}`}>{c.text}</CodeBlock>
    </>
  );
}

/** A file of the repository on GitHub, shown as its path. */
export function RepoLink({ path, children }: { path: string; children?: string }) {
  return (
    <a href={repoFile(path)} target="_blank" rel="noopener noreferrer">
      <code>{children ?? path}</code>
    </a>
  );
}
