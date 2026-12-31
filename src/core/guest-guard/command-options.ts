import type { ShellWord } from './shell-parse.js';

/**
 * The options of the programs a guest may run without asking.
 *
 * Reading a command line the way the program does is only possible for options
 * whose shape is known: an unlisted one may take a value, write a file, start
 * another program or be an abbreviation of an option that does. So a program
 * runs unasked only when every option it is given is listed here.
 */
export interface OptionGrammar {
  /** As for getopt: `n` is a flag, `k:` takes a value, `w::` may have one glued on. */
  short?: string;
  /** Names without `--`: `all` is a flag, `lines=` takes a value, `color=?` may have one. */
  long?: string;
  /** `-20` is a count. */
  digits?: boolean;
  /** Operands are words, not files. */
  text?: boolean;
  maxOperands?: number;
}

export interface ParsedOptions {
  options: Array<{ name: string; value?: ShellWord }>;
  operands: ShellWord[];
  /** How many operands stood before `--`; undefined without a `--`. */
  separatorAt?: number;
}

/** Undefined = an option this grammar does not know. */
export function parseOptions(args: readonly ShellWord[], grammar: OptionGrammar): ParsedOptions | undefined {
  const short = new Map([...(grammar.short ?? '').matchAll(/([^:])(:{0,2})/g)].map(match => [match[1]!, match[2]!.length]));
  const long = new Map((grammar.long ?? '').split(' ').filter(Boolean).map(entry => {
    const [, name, value] = /^(.*?)(=\??)?$/.exec(entry)!;
    return [name!, value === '=' ? 1 : value ? 2 : 0] as const;
  }));
  const parsed: ParsedOptions = { options: [], operands: [] };
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    const arg = word.text;
    if (arg === '--') {
      parsed.separatorAt = parsed.operands.length;
      parsed.operands.push(...args.slice(index + 1));
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) { parsed.operands.push(word); continue; }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      const kind = long.get(name.slice(2));
      if (kind === undefined || (kind === 0 && equals >= 0)) return undefined;
      if (equals >= 0) parsed.options.push({ name, value: { ...word, text: arg.slice(equals + 1) } });
      else if (kind === 1) {
        const value = args[++index];
        if (!value) return undefined;
        parsed.options.push({ name, value });
      } else parsed.options.push({ name });
      continue;
    }
    for (let at = 1; at < arg.length; at++) {
      const letter = arg[at]!;
      const kind = short.get(letter);
      if (kind === undefined) {
        if (grammar.digits && /\d/.test(letter)) continue;
        return undefined;
      }
      if (kind === 0) { parsed.options.push({ name: `-${letter}` }); continue; }
      const glued = arg.slice(at + 1);
      if (glued) parsed.options.push({ name: `-${letter}`, value: { ...word, text: glued } });
      else if (kind === 1) {
        const value = args[++index];
        if (!value) return undefined;
        parsed.options.push({ name: `-${letter}`, value });
      } else parsed.options.push({ name: `-${letter}` });
      break;
    }
  }
  return grammar.maxOperands !== undefined && parsed.operands.length > grammar.maxOperands ? undefined : parsed;
}

const CHECKSUM: OptionGrammar = { short: 'btza:l:', long: 'tag zero binary text algorithm= length=' };

/** Programs that print and do nothing else when used with these options. */
export const READERS: Readonly<Record<string, OptionGrammar>> = {
  cat: { short: 'AbeEnstTuv', long: 'number number-nonblank show-all show-ends show-tabs show-nonprinting squeeze-blank' },
  tac: { short: 'brs:' },
  nl: { short: 'b:d:f:h:i:l:n:ps:v:w:' },
  head: { short: 'n:c:qvz', long: 'lines= bytes= quiet silent verbose', digits: true },
  tail: { short: 'n:c:qvzfFr', long: 'lines= bytes= quiet silent verbose follow=? retry', digits: true },
  wc: { short: 'clmwL', long: 'bytes chars lines words max-line-length' },
  cut: { short: 'b:c:d:f:nsz', long: 'bytes= characters= delimiter= fields= complement only-delimited output-delimiter=' },
  tr: { short: 'cCdst', long: 'complement delete squeeze-repeats truncate-set1', text: true },
  rev: {},
  fold: { short: 'bsw:', long: 'bytes spaces width=' },
  fmt: { short: 'cstuw:', digits: true },
  expand: { short: 'it:' },
  unexpand: { short: 'at:' },
  paste: { short: 'd:sz', long: 'delimiters= serial' },
  column: { short: 'c:N:o:s:tx' },
  cmp: { short: 'bi:ln:s', long: 'print-bytes verbose quiet silent' },
  comm: { short: '123iz' },
  join: { short: 'a:e:i1:2:j:o:t:v:z' },
  // Used for listings only, so an option read as a flag here at worst turns its
  // value into one more name to check.
  ls: {
    short: 'aAbBcCdDfFgGhHiIklLmnNopqQrRsStTuUvwWxXZ1@%,eOy',
    long: 'all almost-all author block-size= classify=? color=? context dereference directory file-type format= full-time group-directories-first hide= human-readable ignore= inode literal no-group numeric-uid-gid quote-name recursive reverse si size sort= time= time-style= width=',
  },
  stat: { short: 'c:fFLnqrstx', long: 'dereference file-system format= printf= terse' },
  du: { short: 'acd:hHklmPsSt:xb0', long: 'all apparent-size bytes total exclude= human-readable max-depth= one-file-system separate-dirs si summarize threshold= time=?' },
  df: { short: 'ahHiklmPTt:x:', long: 'all exclude-type= human-readable inodes local output=? portability print-type si total type=' },
  basename: { short: 'as:z', long: 'multiple suffix= zero', text: true },
  dirname: { short: 'z', long: 'zero', text: true },
  realpath: { short: 'eLmPqsz', long: 'canonicalize-existing canonicalize-missing logical no-symlinks physical quiet relative-base= relative-to= strip zero' },
  readlink: { short: 'efmnqsvz', long: 'canonicalize canonicalize-existing canonicalize-missing no-newline quiet silent verbose zero' },
  md5: { short: 'qr' }, md5sum: CHECKSUM, sha1sum: CHECKSUM, sha256sum: CHECKSUM, sha512sum: CHECKSUM, shasum: CHECKSUM, cksum: CHECKSUM, b2sum: CHECKSUM,
  hexdump: { short: 'bcCdn:os:vx' },
  od: { short: 'aA:bcdDfFhHiIj:lLN:oOsS:t:vw::x', long: 'address-radix= format= output-duplicates read-bytes= skip-bytes= width=?' },
  strings: { short: 'ae:n:ot:', long: 'all bytes= encoding= radix=', digits: true },
  true: { text: true }, false: { text: true },
  seq: { short: 'f:s:w', long: 'equal-width format= separator=', digits: true, text: true },
  sleep: { text: true },
  pwd: { short: 'LP', maxOperands: 0 },
  which: { short: 'a', long: 'all', text: true }, whereis: { short: 'bmsu', text: true }, type: { short: 'afpPtwS', text: true },
  whoami: { maxOperands: 0 }, groups: { text: true }, arch: { maxOperands: 0 }, tty: { short: 's', maxOperands: 0 },
  id: { short: 'aGgnruZz', long: 'group groups name real user', text: true },
  uname: { short: 'aimnoprsv', long: 'all kernel-name kernel-release kernel-version machine nodename operating-system processor', maxOperands: 0 },
  nproc: { long: 'all ignore=', maxOperands: 0 },
  hostname: { short: 'dfiIs', long: 'all-ip-addresses domain fqdn ip-address long short', maxOperands: 0 },
  uptime: { short: 'ps', long: 'pretty since', maxOperands: 0 },
  free: { short: 'bc:ghklmsv:tw', long: 'giga human mega si total wide', digits: true, text: true },
  locale: { short: 'ackm', text: true }, getconf: { short: 'a', text: true },
  lscpu: { short: 'abcJp::e::xy', long: 'all extended=? json parse=?', maxOperands: 0 },
  lsblk: { short: 'abde:fI:iJlmno:OpPrstTx:z', long: 'all bytes fs json list noheadings nodeps output= paths tree=?' },
  cal: { short: '13hjm:Ny', text: true },
  pgrep: { short: 'acd:fg:G:ilnoP:s:t:u:U:vx', long: 'count exact full ignore-case list-full list-name newest oldest parent= uid= euid=', text: true },
  ss: { short: '046aeHilmnOoprstuwx', long: 'all extended info ipv4 ipv6 listening no-header numeric options processes summary tcp udp unix', text: true },
  netstat: { short: '46abefgilmnoprstuvW', text: true },
  vmstat: { short: 'antw', text: true }, iostat: { short: 'cdhkmtxz', text: true },
  file: { short: 'bF:hiIkLNs', long: 'brief dereference mime mime-encoding mime-type no-dereference' },
  sort: {
    short: 'bcCdfghik:mMnRrst:uVz',
    long: 'check=? dictionary-order field-separator= general-numeric-sort human-numeric-sort ignore-case ignore-leading-blanks key= merge month-sort numeric-sort random-sort reverse stable unique version-sort zero-terminated',
  },
  // The second operand of uniq is an output file.
  uniq: { short: 'cdDf:is:uw:z', long: 'all-repeated=? check-chars= count ignore-case repeated skip-chars= skip-fields= unique zero-terminated', maxOperands: 1 },
  tree: { short: 'aACdDfFghiI:JL:npP:QrsStuUvx', long: 'charset= dirsfirst du filelimit= gitignore ignore-case matchdirs noreport prune si sort=' },
  date: { short: 'd:I::r:Ru', long: 'date= iso-8601=? reference= rfc-3339= rfc-email universal utc' },
};

export const DIFF: OptionGrammar = {
  short: 'abBcC:deEF:iI:L:NpqrstTuU:wW:x:y',
  long: 'brief color=? context=? exclude= ignore-all-space ignore-blank-lines ignore-case ignore-space-change label= minimal new-file no-color recursive report-identical-files side-by-side suppress-common-lines text unified=? width=',
};

/** Programs that change files. Anything else they are asked to do is confirmed
 * one call at a time. */
export const WRITERS: Readonly<Record<string, OptionGrammar>> = {
  mkdir: { short: 'm:pv', long: 'mode= parents verbose' },
  touch: { short: 'acd:hmr:t:', long: 'date= no-create no-dereference reference= time=' },
  mv: { short: 'finTuv', long: 'force no-clobber no-target-directory update=? verbose' },
  cp: { short: 'adfinpPrRTuv', long: 'archive force no-clobber no-dereference no-target-directory preserve=? recursive update=? verbose' },
  ln: { short: 'fnrsTv', long: 'force no-dereference no-target-directory relative symbolic verbose' },
  tee: { short: 'ai', long: 'append ignore-interrupts' },
};

/** `-y`, `-z` and `-Z` mean something else in ugrep, which may be installed as grep. */
export const GREP: OptionGrammar = {
  short: 'A:aB:bC:cEe:FGHhIilLm:noPqRrsTUvwx', digits: true,
  long: 'after-context= basic-regexp before-context= binary-files= byte-offset color=? colour=? context= count dereference-recursive exclude= exclude-dir= extended-regexp files-with-matches files-without-match fixed-strings ignore-case include= initial-tab invert-match line-buffered line-number line-regexp max-count= no-filename no-ignore-case no-messages null only-matching perl-regexp quiet recursive regexp= silent text with-filename word-regexp',
};
/** `--pre` runs a program and `--passthru` prints files without a match. */
export const RIPGREP: OptionGrammar = {
  short: '0A:aB:bC:cd:e:Fg:HIij:LlM:m:NnoPpqr:SsT:t:Uuvwx.',
  long: 'after-context= before-context= block-buffered byte-offset case-sensitive color= colors= column context= context-separator= count count-matches crlf files files-with-matches files-without-match fixed-strings follow glob= glob-case-insensitive heading hidden iglob= ignore-case invert-match json line-buffered line-number line-regexp max-columns= max-columns-preview max-count= max-depth= max-filesize= multiline multiline-dotall no-config no-filename no-heading no-ignore no-ignore-vcs no-line-number no-messages null one-file-system only-matching pcre2 pretty quiet regexp= replace= smart-case sort= sortr= stats text threads= trim type= type-list type-not= unrestricted vimgrep with-filename word-regexp',
};
export const GIT_GREP: OptionGrammar = {
  short: 'A:aB:C:cEe:FGHhIilLm:nopPqrvWwz', digits: true,
  long: 'after-context= all-match basic-regexp before-context= break cached color=? column context= count extended-regexp files-with-matches files-without-match fixed-strings full-name function-context heading ignore-case invert-match line-number max-count= max-depth= name-only no-color null only-matching perl-regexp quiet show-function text threads= word-regexp',
};
/** `-L` (follow links) and `--exec` are left out. */
export const FD: OptionGrammar = {
  short: '0ad:E:e:FgHIipS:st:u',
  long: 'absolute-path case-sensitive color= exclude= extension= fixed-strings full-path glob hidden ignore-case max-depth= max-results= min-depth= no-ignore no-ignore-vcs print0 regex size= type= unrestricted',
};

const GIT_DIFF_LONG = 'patch no-patch stat=? shortstat numstat summary compact-summary name-only name-status raw unified= function-context word-diff=? color=? no-color'
  + ' no-ext-diff no-textconv no-renames no-prefix ignore-space-change ignore-all-space ignore-blank-lines ignore-space-at-eol diff-algorithm= minimal patience'
  + ' histogram find-renames=? find-copies=? diff-filter= inter-hunk-context= abbrev=? full-index';
const GIT_LOG_LONG = 'max-count= skip= since= until= after= before= author= committer= grep= format= pretty=? date= oneline decorate=? no-decorate graph all'
  + ' branches=? tags=? remotes=? follow first-parent no-merges merges reverse topo-order date-order author-date-order all-match invert-grep regexp-ignore-case'
  + ' extended-regexp fixed-strings perl-regexp abbrev-commit parents no-notes pickaxe-regex pickaxe-all cherry-pick left-right no-walk';
/** The commands that print the contents of files the command line does not name.
 * `-L` (lines of a file), `-O` (reads a file) and the merge formats are left out. */
export const GIT_CONTENT: Readonly<Record<'log' | 'show' | 'diff', OptionGrammar>> = {
  log: { short: 'n:psuwbWM::C::U::S:G:iEFP', digits: true, long: `${GIT_LOG_LONG} ${GIT_DIFF_LONG}` },
  show: { short: 'n:psuwbWM::C::U::S:G:iEFP', digits: true, long: `${GIT_LOG_LONG} ${GIT_DIFF_LONG}` },
  diff: { short: 'psuwbWM::C::U::S:G:', long: `cached staged merge-base exit-code quiet relative=? ${GIT_DIFF_LONG}` },
};
