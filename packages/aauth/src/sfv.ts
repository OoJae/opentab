/**
 * The part of RFC 8941 (Structured Field Values) the AAuth signature headers use: a Dictionary
 * whose members are Items or Inner Lists, with Parameters. `Signature-Input`, `Signature` and
 * `Signature-Key` are Dictionaries keyed by the signature label.
 */
import { base64Decode } from '@opentab/codec';
import { AAuthError } from './errors.js';

/** A Token is kept apart from a String: `sig=jwt` names the scheme, `jwt="…"` carries the token. */
export interface SfToken {
  readonly token: string;
}
export type BareItem = string | number | boolean | Uint8Array | SfToken;
export type Params = ReadonlyMap<string, BareItem>;
export interface SfItem {
  readonly kind: 'item';
  readonly value: BareItem;
  readonly params: Params;
}
export interface SfInnerList {
  readonly kind: 'list';
  readonly items: readonly SfItem[];
  readonly params: Params;
}
export type SfMember = SfItem | SfInnerList;

export function isToken(v: BareItem | undefined): v is SfToken {
  return typeof v === 'object' && v !== null && !(v instanceof Uint8Array) && typeof (v as SfToken).token === 'string';
}

const fail = (why: string): never => {
  throw new AAuthError('malformed_signature', `structured field: ${why}`);
};

class Parser {
  i = 0;
  readonly s: string;

  constructor(s: string) {
    this.s = s;
  }

  peek(): string {
    return this.s[this.i] ?? '';
  }

  sp(): void {
    while (this.peek() === ' ') this.i++;
  }

  ows(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.i++;
  }

  key(): string {
    const m = /^[a-z*][a-z0-9_\-.*]*/.exec(this.s.slice(this.i));
    if (m === null) return fail(`a key is expected at ${this.i}`);
    this.i += m[0].length;
    return m[0];
  }

  bareItem(): BareItem {
    const c = this.peek();
    if (c === '"') return this.string();
    if (c === ':') return this.bytes();
    if (c === '?') return this.boolean();
    if (c === '-' || /[0-9]/.test(c)) return this.integer();
    if (/[A-Za-z*]/.test(c)) return this.token();
    return fail(`an item is expected at ${this.i}`);
  }

  string(): string {
    this.i++;
    let out = '';
    for (;;) {
      const c = this.s[this.i++];
      if (c === undefined) return fail('an unterminated string');
      if (c === '\\') {
        const n = this.s[this.i++];
        if (n !== '"' && n !== '\\') return fail('a bad escape in a string');
        out += n;
      } else if (c === '"') {
        return out;
      } else {
        if (c < ' ' || c > '~') return fail('a string holds a character outside visible ASCII');
        out += c;
      }
    }
  }

  bytes(): Uint8Array {
    this.i++;
    const end = this.s.indexOf(':', this.i);
    if (end < 0) return fail('an unterminated byte sequence');
    const b64 = this.s.slice(this.i, end);
    this.i = end + 1;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return fail('a byte sequence is not base64');
    const padded = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
    try {
      return base64Decode(padded);
    } catch {
      return fail('a byte sequence is not base64');
    }
  }

  boolean(): boolean {
    const v = this.s.slice(this.i, this.i + 2);
    if (v !== '?1' && v !== '?0') return fail('a bad boolean');
    this.i += 2;
    return v === '?1';
  }

  integer(): number {
    const m = /^-?[0-9]{1,15}/.exec(this.s.slice(this.i));
    if (m === null) return fail('a bad integer');
    this.i += m[0].length;
    if (this.peek() === '.') return fail('decimals are not used here');
    return Number(m[0]);
  }

  token(): SfToken {
    const m = /^[A-Za-z*][!#$%&'*+\-.^_`|~0-9A-Za-z:/]*/.exec(this.s.slice(this.i));
    if (m === null) return fail('a bad token');
    this.i += m[0].length;
    return { token: m[0] };
  }

  params(): Map<string, BareItem> {
    const out = new Map<string, BareItem>();
    while (this.peek() === ';') {
      this.i++;
      this.sp();
      const k = this.key();
      let v: BareItem = true;
      if (this.peek() === '=') {
        this.i++;
        v = this.bareItem();
      }
      out.set(k, v);
    }
    return out;
  }

  item(): SfItem {
    const value = this.bareItem();
    return { kind: 'item', value, params: this.params() };
  }

  innerList(): SfInnerList {
    this.i++;
    const items: SfItem[] = [];
    for (;;) {
      this.sp();
      if (this.peek() === ')') {
        this.i++;
        return { kind: 'list', items, params: this.params() };
      }
      items.push(this.item());
      const c = this.peek();
      if (c !== ' ' && c !== ')') return fail('items of an inner list are separated by spaces');
    }
  }

  dictionary(): Map<string, SfMember> {
    const out = new Map<string, SfMember>();
    this.sp();
    if (this.i >= this.s.length) return out;
    for (;;) {
      const k = this.key();
      let member: SfMember;
      if (this.peek() === '=') {
        this.i++;
        member = this.peek() === '(' ? this.innerList() : this.item();
      } else {
        member = { kind: 'item', value: true, params: this.params() };
      }
      out.set(k, member);
      this.ows();
      if (this.i >= this.s.length) return out;
      if (this.peek() !== ',') return fail(`a comma is expected at ${this.i}`);
      this.i++;
      this.ows();
      if (this.i >= this.s.length) return fail('a trailing comma');
    }
  }
}

/** Parses a Dictionary field value. Throws an AAuthError `malformed_signature`. */
export function parseDictionary(value: string): Map<string, SfMember> {
  if (value.length > 16_384) fail('the field is too long');
  return new Parser(value.trim()).dictionary();
}

function serializeBare(v: BareItem): string {
  if (typeof v === 'string') return `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '?1' : '?0';
  if (v instanceof Uint8Array) return fail('byte sequences are not serialized here');
  return v.token;
}

function serializeParams(params: Params): string {
  let out = '';
  for (const [k, v] of params) out += v === true ? `;${k}` : `;${k}=${serializeBare(v)}`;
  return out;
}

/** The RFC 8941 serialization of an inner list: the `@signature-params` value of RFC 9421. */
export function serializeInnerList(list: SfInnerList): string {
  return `(${list.items.map((i) => serializeBare(i.value) + serializeParams(i.params)).join(' ')})${serializeParams(list.params)}`;
}
