// Options known to run no program and to load no library, configuration or
// command file, for ordinary programs that also have options which do. An
// option that is not listed here may be one of those, so it needs approval.

/**
 * @typedef {object} SafeOptions
 * @property {string} [short] letters of the options without a value
 * @property {string} [valued] letters of the options with a value, which ends a cluster
 * @property {string} [long] long options separated by blanks, with `=` after one that takes a value;
 *   `--no-<name>` is known as well
 * @property {boolean} [digits] `-<number>` is an option
 * @property {boolean} [words] options are whole words after one or two dashes, without clusters
 * @property {string} [last] word after which the arguments belong to another program
 * @property {boolean} [first] options end at the first operand
 */

/** @type {WeakMap<SafeOptions, Map<string, boolean>>} */
const NAMES = new WeakMap();

/**
 * Long option names and whether each takes a value.
 * @param {SafeOptions} spec
 * @returns {Map<string, boolean>}
 */
function longNames(spec) {
  let names = NAMES.get(spec);
  if (!names) {
    names = new Map((spec.long ?? '').split(/\s+/).filter(Boolean).map((n) => [n.replace('=', ''), n.endsWith('=')]));
    NAMES.set(spec, names);
  }
  return names;
}

/**
 * Whether an option is known and takes the next argument as its value; null
 * when it is not known.
 * @param {string} arg
 * @param {SafeOptions} spec
 * @returns {boolean|null}
 */
function takesNext(arg, spec) {
  if (spec.digits && /^-\d+$/.test(arg)) return false;
  if (spec.words || arg.startsWith('--')) {
    const [name] = arg.replace(/^--?/, '').split('=');
    const names = longNames(spec);
    if (names.has(name)) return names.get(name) === true && !arg.includes('=');
    const negated = /^no-(.+)$/.exec(name)?.[1] ?? '';
    return names.has(negated) || (negated.length === 1 && (spec.short ?? '').includes(negated)) ? false : null;
  }
  for (let k = 1; k < arg.length; k += 1) {
    if (spec.valued?.includes(arg[k])) return k + 1 === arg.length;
    if (!spec.short?.includes(arg[k])) return null;
  }
  return false;
}

/**
 * The first option that is not known to be safe, or null. The value of an
 * option is checked like any other argument, so a value that looks like an
 * unknown option counts as one.
 * @param {string[]} args
 * @param {SafeOptions} spec
 * @returns {string|null}
 */
export function unknownOption(args, spec) {
  let isValue = false;
  for (const arg of args) {
    const wasValue = isValue;
    isValue = false;
    if (!wasValue && (arg === '--' || (spec.last && arg.replace(/^--?/, '') === spec.last && arg !== spec.last))) return null;
    if (!wasValue && spec.first && (arg === '-' || !arg.startsWith('-'))) return null;
    if (arg === '-' || arg === '--' || !arg.startsWith('-')) continue;
    const next = takesNext(arg, spec);
    if (next === null) return arg;
    isValue = next;
  }
  return null;
}

/**
 * @param {SafeOptions} spec
 * @returns {(args: string[]) => (string|null)}
 */
export function safeOptionsOnly(spec) {
  return (args) => {
    const option = unknownOption(args, spec);
    return option === null ? null : `option ${option} is not known to run nothing`;
  };
}

/** @type {Record<string, SafeOptions>} */
export const SAFE_OPTIONS = {
  // -W, -s, -H and -L are left out: GNU tar and bsdtar disagree on whether
  // they take a value, and -W carries a long option in bsdtar.
  tar: {
    short: 'cxtrudAvzjJZakpPhlmoOwUBGinRS',
    valued: 'bCfgKNVX',
    long: `create extract get list append update diff compare delete concatenate catenate verbose gzip gunzip ungzip
      bzip2 xz lzip lzma lzop zstd compress uncompress auto-compress file= directory= exclude= exclude-from= exclude-vcs
      exclude-vcs-ignores exclude-backups exclude-caches exclude-caches-all exclude-caches-under exclude-ignore=
      exclude-ignore-recursive= exclude-tag= exclude-tag-all= exclude-tag-under= strip-components= transform= xform=
      wildcards anchored ignore-case wildcards-match-slash to-stdout keep-old-files skip-old-files keep-newer-files
      overwrite overwrite-dir keep-directory-symlink unlink-first recursive-unlink remove-files preserve-permissions
      same-permissions same-owner numeric-owner owner= group= mode= mtime= clamp-mtime sort= format= old-archive
      portability posix pax-option= label= blocking-factor= record-size= sparse sparse-version= hole-detection=
      dereference hard-dereference one-file-system absolute-names recursion touch newer= newer-mtime= after-date=
      atime-preserve totals checkpoint show-transformed-names show-stored-names show-omitted-dirs utc full-time
      block-number verify check-links check-device warning= quoting-style= quote-chars= null ignore-zeros
      ignore-failed-read ignore-command-error read-full-records seek occurrence starting-file= suffix= backup
      one-top-level interactive confirmation delay-directory-restore acls selinux xattrs xattrs-include=
      xattrs-exclude= force-local listed-incremental= incremental level= restrict preserve-order same-order add-file=
      index-file= unquote version help usage show-defaults`,
  },
  rsync: {
    short: 'vqcarRbudlLkKHpEAXogDtUNJOSnWxyzhiIFPmsCV0468',
    valued: 'fBT',
    long: `archive verbose info= debug= quiet motd checksum recursive relative implied-dirs backup backup-dir= suffix=
      update inplace append append-verify dirs mkpath links copy-links copy-unsafe-links safe-links munge-links
      copy-dirlinks keep-dirlinks hard-links perms executability chmod= acls xattrs owner group devices specials times
      atimes open-noatime crtimes omit-dir-times omit-link-times super fake-super sparse preallocate dry-run whole-file
      checksum-choice= one-file-system block-size= existing ignore-existing remove-source-files delete delete-before
      delete-during delete-delay delete-after delete-excluded ignore-missing-args delete-missing-args ignore-errors force
      max-delete= max-size= min-size= partial partial-dir= delay-updates prune-empty-dirs numeric-ids usermap= groupmap=
      chown= timeout= contimeout= ignore-times size-only modify-window= temp-dir= fuzzy compare-dest= copy-dest=
      link-dest= compress compress-choice= compress-level= skip-compress= cvs-exclude filter= exclude= exclude-from=
      include= include-from= files-from= from0 old-args secluded-args protect-args address= port= sockopts= blocking-io
      stats 8-bit-output human-readable progress itemize-changes out-format= log-file= log-file-format= password-file=
      list-only bwlimit= stop-after= stop-at= iconv= protocol= ipv4 ipv6 version help`,
  },
  ssh: { short: '46AaCfGgKkMNnqsTtVvXxYy', valued: 'BbcDEeiJLlmOopQRWwP' },
  scp: { short: '346ABCOpqrRsTv', valued: 'ciJloPX' },
  sftp: { short: '46AaCfNpqrv', valued: 'BciJloPRX' },
  zip: {
    short: '0123456789rqvufmjlDeyXogAJSFTzd@',
    valued: 'xiPbtnOs',
    long: `recurse-paths exclude= include= quiet verbose update freshen delete move junk-paths encrypt password= symlinks
      extra test output-file= split-size= compression-method= filesync copy-entries grow dir-entries temp-path= suffixes=
      from-crlf to-crlf latest-time show-files help version license`,
  },
  vim: {
    short: 'RMmZnblCNydDAHFvgfhLr',
    valued: 'oOpTtq',
    long: 'help version noplugin clean literal nofork not-a-term ttyfail startuptime= headless',
  },
  gdb: {
    words: true,
    last: 'args',
    long: `nx nh n quiet silent q core= c= pid= p= exec= e= symbols= s= se= directory= d= cd= tui nw nowindows w windows tty=
      t= b= l= r readnow readnever return-child-result interpreter= i= help h version v configuration write statistics
      annotate= fullname f`,
  },
  rg: {
    short: 'abcFHhIiLlNnopPqSsUuVvwxz.0',
    valued: 'ABCdEefgjMmrtT',
    long: `regexp= file= after-context= before-context= context= auto-hybrid-regex binary block-buffered byte-offset
      case-sensitive color= colors= column context-separator= count count-matches crlf debug dfa-size-limit= encoding=
      engine= field-context-separator= field-match-separator= files files-with-matches files-without-match fixed-strings
      follow generate= glob= glob-case-insensitive heading help hidden hyperlink-format= iglob= ignore ignore-case
      ignore-dot ignore-exclude ignore-file= ignore-file-case-insensitive ignore-files ignore-global ignore-messages
      ignore-parent ignore-vcs include-zero invert-match json line-buffered line-number line-regexp max-columns=
      max-columns-preview max-count= max-depth= max-filesize= messages mmap multiline multiline-dotall no-config
      no-filename no-pre null null-data one-file-system only-matching passthru path-separator= pcre2 pre-glob= pretty
      quiet regex-size-limit= replace= require-git search-zip smart-case sort= sortr= stats stop-on-nonmatch text
      threads= trace trim type= type-add= type-clear= type-list type-not= unicode unrestricted version vimgrep
      with-filename word-regexp`,
  },
  sort: {
    short: 'bdfgiMhnRrVcCmuzs',
    valued: 'kStTo',
    long: `ignore-leading-blanks dictionary-order ignore-case general-numeric-sort ignore-nonprinting month-sort
      human-numeric-sort numeric-sort random-sort random-source= reverse sort= version-sort batch-size= check debug
      files0-from= key= merge output= stable buffer-size= field-separator= temporary-directory= parallel= unique
      zero-terminated help version`,
  },
  split: {
    short: 'dxeu',
    valued: 'abClnt',
    digits: true,
    long: `suffix-length= additional-suffix= bytes= line-bytes= numeric-suffixes hex-suffixes elide-empty-files lines=
      number= separator= unbuffered verbose help version`,
  },
  fd: {
    short: 'HIusigFalLp0q1hV',
    valued: 'dEetScjCo',
    long: `hidden ignore ignore-vcs ignore-parent unrestricted case-sensitive ignore-case glob regex fixed-strings and=
      absolute-path relative-path list-details follow full-path print0 max-depth= min-depth= exact-depth= exclude= prune
      type= extension= size= changed-within= changed-before= newer= older= change-newer-than= change-older-than= owner=
      format= ignore-file= color= hyperlink threads= max-results= quiet show-errors base-directory= path-separator=
      search-path= strip-cwd-prefix one-file-system help version`,
  },
  make: {
    short: 'BbdeikLmnpqrRsSitvw',
    valued: 'CjlOoW',
    long: `always-make directory= debug environment-overrides help ignore-errors jobs keep-going load-average max-load stop
      just-print dry-run recon print-data-base question builtin-rules builtin-variables silent quiet print-directory touch
      trace version what-if= new-file= assume-new= old-file= assume-old= output-sync warn-undefined-variables
      check-symlink-times shuffle`,
  },
  sqlite3: {
    words: true,
    long: `ascii bail batch box column csv echo header noheader help html interactive json line list markdown memtrace mmap=
      newline= nofollow nullvalue= quote readonly safe separator= stats table tabs version`,
  },
};

const GIT_TRANSFER = `all append atomic depth= deepen= shallow-since= shallow-exclude= unshallow update-shallow negotiation-tip=
  negotiate-only dry-run force keep multiple auto-maintenance auto-gc write-fetch-head write-commit-graph prefetch prune
  prune-tags refetch refmap= tags recurse-submodules jobs= set-upstream update-head-ok quiet verbose progress
  server-option= show-forced-updates ipv4 ipv6 porcelain filter= stdin`;

/** Subcommands of git with an option that runs a command. @type {Record<string, SafeOptions>} */
export const GIT_SAFE_OPTIONS = {
  rebase: {
    short: 'ifmqvnkrS',
    valued: 'CX',
    long: `onto= keep-base apply merge interactive root autosquash autostash update-refs continue skip abort quit edit-todo
      show-current-patch keep-empty empty= reapply-cherry-picks allow-empty-message rerere-autoupdate gpg-sign
      strategy-option= quiet verbose stat verify ff force-rebase fork-point ignore-whitespace whitespace=
      committer-date-is-author-date ignore-date reset-author-date signoff rebase-merges reschedule-failed-exec trailer=`,
  },
  difftool: {
    short: 'dgy',
    valued: 't',
    long: 'dir-diff prompt gui symlinks cached staged tool= tool-help trust-exit-code',
  },
  grep: {
    short: 'acEFGHhiILlnopPqvwWzr',
    valued: 'ABCefm',
    digits: true,
    long: `cached untracked index exclude-standard recurse-submodules text ignore-case word-regexp invert-match full-name
      extended-regexp basic-regexp perl-regexp fixed-strings line-number column files-with-matches name-only
      files-without-match null only-matching count color break heading show-function function-context context=
      after-context= before-context= max-count= max-depth= recursive no-textconv threads= and or not all-match quiet`,
  },
  clone: {
    short: 'lsnqv46',
    valued: 'bjo',
    long: `local hardlinks shared reference= reference-if-able= dissociate quiet verbose progress checkout reject-shallow bare
      sparse filter= also-filter-submodules mirror origin= branch= revision= depth= shallow-since= shallow-exclude=
      single-branch tags recurse-submodules recursive shallow-submodules remote-submodules separate-git-dir= ref-format=
      jobs= ipv4 ipv6 server-option= bundle-uri=`,
  },
  fetch: { short: 'avqpPtnfkum46', valued: 'jo', long: GIT_TRANSFER },
  pull: {
    short: 'avqpPtnfkum46erS',
    valued: 'joX',
    long: `${GIT_TRANSFER} commit edit cleanup= ff-only ff log signoff stat compact-summary squash verify verify-signatures
      summary autostash allow-unrelated-histories rebase strategy-option= gpg-sign`,
  },
  'ls-remote': {
    short: 'hbtTq',
    valued: 'o',
    long: 'heads branches tags refs quiet exit-code get-url sort= symref server-option=',
  },
  push: {
    short: 'nfuqvd46',
    valued: 'o',
    long: `all branches mirror tags follow-tags dry-run porcelain delete prune force force-with-lease force-if-includes
      set-upstream thin quiet verbose progress recurse-submodules verify signed atomic push-option= ipv4 ipv6 repo=`,
  },
  archive: {
    short: 'lv',
    valued: 'o',
    digits: true,
    long: 'format= list verbose prefix= output= add-file= add-virtual-file= worktree-attributes mtime=',
  },
  'send-email': {
    valued: 'v',
    digits: true,
    long: `to= cc= bcc= from= subject= in-reply-to= reply-to= annotate compose dry-run confirm= quiet suppress-cc=
      suppress-from signed-off-by-cc thread chain-reply-to validate force smtp-server-port= smtp-user= smtp-encryption=
      smtp-domain= smtp-debug= envelope-sender= 8bit-encoding= compose-encoding= transfer-encoding= identity= batch-size=
      relogin-delay= format-patch xmailer`,
  },
  'filter-branch': {
    short: 'f',
    valued: 'd',
    long: 'subdirectory-filter= prune-empty original= force state-branch= remap-to-ancestor all branches tags',
  },
};

/** @type {SafeOptions} */
export const GO_SAFE_OPTIONS = {
  words: true,
  last: 'args',
  long: `C= a n p= v x json work trimpath race msan asan cover covermode= coverpkg= coverprofile= tags= mod= modcacherw o=
    buildmode= buildvcs= compiler= gcflags= asmflags= ldflags= installsuffix= pkgdir= pgo= linkshared i c run= bench=
    benchmem benchtime= blockprofile= blockprofilerate= count= cpu= cpuprofile= failfast fullpath fuzz= fuzztime=
    fuzzminimizetime= list= memprofile= memprofilerate= mutexprofile= mutexprofilefraction= outputdir= parallel= short
    shuffle= skip= timeout= trace= vet= u t f= m e deps test export find compiled versions retracted reuse= d fix diff
    all cmd h help changed html= func= go= compat= print r s require= droprequire= replace= dropreplace= exclude=
    module= toolchain= why graph cache testcache modcache fuzzcache`,
};
