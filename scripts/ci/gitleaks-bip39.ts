/**
 * The gitleaks rule `bip39-recovery-phrase` of .gitleaks.toml: twelve or more words in a row, each
 * one of the 2,048 words of the BIP39 English list (@scure/bip39), separated by spaces, tabs, line
 * breaks or commas. A Concordium wallet's recovery phrase is 24 such words; any 12-to-24-word phrase
 * contains twelve in a row. Ordinary text almost never does: short words such as "the", "and" and
 * "for" are not on the list (the repository's history and working tree had no match on 29 Nov 2026).
 *
 * The word pattern is the list as a trie (a shared prefix written once), so the rule is about 22 KB
 * and RE2, gitleaks' regex engine, scans the history in about a second. infra/test/gitleaks.test.ts
 * checks that the rule in .gitleaks.toml is exactly this one.
 *
 *   pnpm exec tsx scripts/ci/gitleaks-bip39.ts     prints the rule's regex line
 */
import path from 'node:path';
import { wordlist } from '@scure/bip39/wordlists/english';

interface Node {
  [ch: string]: Node;
}

/** One word of the list as an RE2 alternation, from a trie of `words`. */
export function wordPattern(words: readonly string[] = wordlist): string {
  const root: Node = {};
  for (const w of words) {
    let n = root;
    for (const ch of w) n = n[ch] ??= {};
    n[''] = {};
  }
  const emit = (node: Node): string => {
    const keys = Object.keys(node).sort();
    const branches = keys.filter((k) => k !== '').map((k) => k + emit(node[k] as Node));
    if (branches.length === 0) return '';
    const group = branches.length === 1 ? branches[0]! : `(?:${branches.join('|')})`;
    if (!keys.includes('')) return group;
    // A word ends here, or goes on.
    return branches.length === 1 && branches[0]!.length === 1 ? `${group}?` : `(?:${branches.join('|')})?`;
  };
  return emit(root);
}

/** The rule's regex: twelve listed words in a row, case-insensitive. */
export function recoveryPhraseRegex(words: readonly string[] = wordlist): string {
  const w = wordPattern(words);
  return `(?i)\\b(?:${w})(?:[ \\t\\r\\n,]+(?:${w})){11}\\b`;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.stdout.write(`regex = '''${recoveryPhraseRegex()}'''\n`);
}
