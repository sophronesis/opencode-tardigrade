/**
 * Takes credentials out of shell commands before they are indexed: what is in
 * the index an agent can read, i.e. send to a model provider. Rather loses a
 * harmless value than keeps a secret one. Rules, in order:
 *
 *   token       formats that identify themselves (ghp_..., AKIA..., JWT, PEM)
 *   named       a value whose name says secret: FOO_TOKEN=x, --password x, "apiKey": "x", X-Auth-Token: x
 *   positional  a secret by its place in a command: user:x@host, sshpass -p x, echo x | sudo -S
 *   random      long random-looking strings that are not a hash (git, nix, sha256)
 *   repeat      redactAll() only: a value found by one of the first three, in any other command
 *
 * strayInput() covers what no pattern can: a password typed where no prompt was.
 */

export const MARK = "[redacted]"
export type Rule = "token" | "named" | "positional" | "random" | "repeat"
type Hit = (rule: Rule, value: string) => string

const r = String.raw
/** one shell word: quoted, or bare up to whitespace or an operator */
const WORD = r`(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^\s"'\\&;|<>()])+`

const TOKENS = new RegExp(
  [
    r`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`,
    r`\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}`,
    r`\bgl(?:pat|dt|rt|cbt|ptt|ft|imt|agent|oas|soat)-[\w-]{16,}`,
    r`\bsk-[\w-]{16,}`, // openai, anthropic, openrouter, deepseek
    r`\b[rsp]k_(?:live|test)_\w{10,}|\bwhsec_\w{16,}`,
    r`\bhf_[A-Za-z0-9]{20,}|\b(?:gsk_|xai-|pplx-|nvapi-|tgp_v1_)[\w-]{20,}`,
    r`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`,
    r`\bAIza[\w-]{30,}|\bya29\.[\w-]{10,}|\bGOCSPX-[\w-]{10,}`,
    r`\bxox[a-z]-[\w-]{10,}|\bxapp-[\w-]{10,}|hooks\.slack\.com/services/[\w/]+|discord(?:app)?\.com/api/webhooks/[\w/-]+`,
    r`\b\d{8,10}:[\w-]{35}(?![\w-])`, // telegram bot
    r`\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?`, // jwt
    r`\b(?:tskey|hskey)-[\w-]{10,}`,
    r`\b(?:npm_|pypi-|do[opr]_v1_|glsa_|shpat_|lin_api_|ntn_|dckr_pat_)[\w-]{20,}`,
    r`\bperm[:-][A-Za-z0-9+/=]{8,}\.[A-Za-z0-9+/=.]{8,}`, // youtrack
    r`\bSG\.[\w-]{16,}\.[\w-]{16,}`,
    r`\bAGE-SECRET-KEY-1[A-Z0-9]+`,
    r`[\w.-]{1,64}:[A-Za-z0-9+/]{86}==`, // nix signing key
    r`\b[xyz]prv[1-9A-HJ-NP-Za-km-z]{50,}`,
    r`otpauth://[^\s"']+`,
  ].join("|"),
  "g",
)

// --- named ---------------------------------------------------------------

const SECRET_PART = /(?:token|secret|password|passwd|passphrase|passcode|apikey|authkey|accesskey|secretkey|privatekey|mnemonic)$|^(?:pass|pwd|pw|psk|creds?|credentials?|cookie|jwt|totp|authorization)$/
const KEY_OF = /^(?:api|auth|access|secret|private|priv|encryption|signing|master|account|license|preauth|recovery|unlock)$/
/** --password-file, --ask-sudo-password, PasswordAuthentication: about a secret, not one */
const NOT_VALUE = /^(?:file|path|dir|stdin|store|env|cmd|command|name|id|url|type|manager|length|authentication|prompt|ttl|expiry|limit|count)$/

function secretName(name: string): boolean {
  if (/^(?:OLD)?PWD$/.test(name)) return false
  const parts = name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((p) => p.toLowerCase())
  if (NOT_VALUE.test(parts.at(-1) ?? "") || /^(?:ask|no|use|with|show)$/.test(parts[0] ?? "")) return false
  return parts.some((p, i) => SECRET_PART.test(p) || (p === "key" && i > 0 && KEY_OF.test(parts[i - 1]!)))
}

const unquote = (v: string) => v.replace(/^\\?["']|\\?["']$/g, "")

/** false for $VAR, $(cmd), <placeholder>, paths, on/off words and small numbers */
function secretValue(quoted: string): boolean {
  const v = unquote(quoted)
  if (!v || v.includes(MARK) || /^(?:\$|`|<|\{\{|@)/.test(v)) return false
  if (/^(?:true|false|yes|no|none|null|on|off|auto|default|basic|ask|-|\d{1,3})$/i.test(v)) return false
  return !/^(?:~|\.{1,2})?\/[\w.@+-]+(?:\/|$)/.test(v) || isRandom(v)
}

// names start at a word border and end somewhere, or a pasted blob takes quadratic time
const ASSIGN = new RegExp(r`(?<![\w.])([A-Za-z_][\w.-]{0,100})(\s?=\s?)(${WORD})`, "g")
const FLAG = new RegExp(r`((?<![\w-])--?)([A-Za-z][\w-]*)(\s+)(?!-)(${WORD})`, "g")
/** json, yaml and http headers; an unquoted value runs to the closing quote or the end of the line */
const COLON = /(?<![\w.])([A-Za-z_][\w.-]{0,100})(\\?["']?\s*:\s*)(\\?"(?:[^"\\]|\\[^"])*\\?"|'[^']*'|[^\s"'][^"'\n]*)/g

function named(cmd: string, hit: Hit, depth = 0): string {
  const value = (v: string) => {
    const scheme = /^(?:bearer|basic|token|digest)\s+(?=\S)/i.exec(v)?.[0] ?? ""
    const rest = v.slice(scheme.length)
    return secretValue(rest) ? scheme + hit("named", rest) : v
  }
  return cmd
    .replace(COLON, (m, name, sep, v) => (secretName(name) ? name + sep + value(v) : m))
    .replace(ASSIGN, (m, name, sep, v) => {
      if (secretName(name) || (/^key$/i.test(name) && isRandom(unquote(v)))) return name + sep + value(v)
      // the value can be an assignment itself: --data=token=x, -o "username=x,password=y"
      if (!v.includes("=")) return m
      return name + sep + (depth < 4 ? named(v, hit, depth + 1) : hit("named", v))
    })
    .replace(FLAG, (m, dash, name, sep, v) => (secretName(name) ? dash + name + sep + value(v) : m))
}

// --- positional ----------------------------------------------------------

/** `tools` called with short option `flag` carrying the secret; `glued`: only as -pSECRET, where -p alone prompts */
const short = (tools: string, flag: string, glued = false) =>
  new RegExp(r`(\b(?:${tools})\b[^|;\n]*?\s-${flag}${glued ? "" : r`\s*`})(${WORD})`, "g")

const READS_SECRET = r`sudo\s[^|\n]*?-\w*S\b|chpasswd|passwd|smbpasswd|cryptsetup|gpg2?\b|openssl|base64|age\b|agenix|sops|mkpasswd|(?:docker|podman|gh|wandb|cachix|vault)\s[^|\n]*?(?:login|auth)`

const POSITIONAL: readonly RegExp[] = [
  /([a-z][\w+.-]{0,20}:\/\/[^\s/:@"']*:)([^\s/"']+)(?=@)/gi, // scheme://user:SECRET@host
  /([a-z][\w+.-]{0,20}:\/\/)([\w-]{16,})(?=@)/gi, // scheme://SECRET@host
  /(\bntfy\.sh\/)([\w-]+)/g, // the topic is the password
  /(\bWIFI:[^"'\n]*?P:)((?:\\.|[^;\\])+)/g, // wifi qr code
  /(\b(?:curl|wget|xh|http|aria2c|yt-dlp)\s[^|\n]*?(?<!\S)(?:-[uUa]|--user|--proxy-user|--auth)[=\s]*["']?[^\s:"'/]+:)([^\s"']+)/g,
  short("sshpass|yt-dlp|mongo|mongosh|(?:docker|podman|helm\\s+registry)\\s+login", "p"),
  short("mysql\\w*|mariadb[\\w-]*|7z[az]?|rar|unrar", "p", true),
  short("zip|unzip", "P"),
  short("redis-cli", "a"),
  short("ldap\\w+", "w"),
  short("ssh-keygen", "[NP]"),
  short("openssl", "[kK]"),
  new RegExp(r`(\bopenssl\s[^|\n]*?\bpass:)(${WORD})`, "g"),
  new RegExp(r`(\b(?:smbclient|rpcclient|net)\s[^|\n]*?-U\s*["']?[^\s%"']+%)([^\s"']+)`, "g"),
  new RegExp(r`(\b(?:nmcli|iwctl|wpa_cli|aws|npm|pnpm)\s[^|;\n]*?(?:password|passphrase|psk|wep-key\d?|secret_access_key|session_token|_authToken)["']?\s+)(?!-)(${WORD})`, "gi"),
  /(\badb\s+pair\s+\S+\s+)(\w+)/g,
  new RegExp(r`(\bfastboot\s[^|;\n]*?\bunlock\s+)(${WORD})`, "g"),
  new RegExp(r`(\b(?:${READS_SECRET})[^|;\n]*?<<<\s*)(${WORD})`, "g"),
  new RegExp(r`(\b(?:echo|printf|print)\s)((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^|\n"'\\])+)(?=\|[^|\n]{0,200}?\b(?:${READS_SECRET}))`, "g"),
  // everything after these is, or may hold, a credential
  /(\b(?:atuin\s+(?:login|register)|(?:wandb|vault|cargo|attic|huggingface-cli|hf\s+auth|bw)\s+login|bw\s+unlock|cachix\s+authtoken|ngrok\s+(?:config\s+add-)?authtoken|mullvad\s+account\s+(?:login|set)|mkpasswd|openssl\s+passwd|htpasswd|wpa_passphrase|rclone\s+obscure|oathtool|xdotool\s+type|ydotool\s+type|wtype)\s+)([^|;&\n]+)/g,
]

function positional(cmd: string, hit: Hit): string {
  for (const re of POSITIONAL) {
    cmd = cmd.replace(re, (m, pre: string, v: string) => {
      const tail = /\s*$/.exec(v)![0]
      const onlyFlags = /^(?:--?[\w-]+\s*)+$/.test(v)
      return onlyFlags || !secretValue(v.trim()) ? m : pre + hit("positional", v.trim()) + tail
    })
  }
  return cmd
}

// --- random --------------------------------------------------------------

/** share of neighbours in different classes: lower case, upper case, digit */
function hopRate(a: string): number {
  const cls = (c: string) => (c >= "a" ? 0 : c >= "A" ? 1 : 2)
  let hops = 0
  for (let i = 1; i < a.length; i++) if (cls(a[i]!) !== cls(a[i - 1]!)) hops++
  return hops / (a.length - 1)
}

/**
 * Random strings switch between lower case, upper case and digits every other
 * character, names and paths only at word borders, and have separators there.
 */
export function isRandom(s: string): boolean {
  const all = s.replace(/[^A-Za-z0-9]/g, "")
  if (all.length < 16) return false
  const [lower, upper, digit] = [/[a-z]/.test(all), /[A-Z]/.test(all), /\d/.test(all)]
  if (/^(?:[0-9a-f]+|[0-9A-F]+)$/.test(all)) return all.length >= 32 && digit && (lower || upper)
  const run = s.match(/[A-Za-z0-9]+/g)!.reduce((a, b) => (b.length > a.length ? b : a))
  if (lower && upper && digit) return hopRate(all) >= (all.length < 20 ? 0.5 : 0.42) || (run.length >= 20 && hopRate(run) >= 0.3)
  if (lower && upper) return hopRate(all) >= 0.42 && !/^[a-z]*(?:[A-Z][a-z]+)+$/.test(all) // CamelCase
  return run.length >= 20 && hopRate(run) >= 0.18
}

const NIX32 = "[0-9a-df-np-sv-z]"
const HASH = new RegExp(
  [
    r`^${NIX32}{32}-`, // nix store name
    r`^${NIX32}{52}$`, // nix sha256
    r`^sha(?:1|256|384|512)-`, // SRI
    r`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`, // uuid
    r`^AAAA[A-Z]3NzaC1`, // ssh public key
    r`^age1`,
  ].join("|"),
)

function random(cmd: string, hit: Hit): string {
  // 40 hex digits are a commit next to git, nix or a magnet link, and can be an api key elsewhere
  const commits = /\b(?:git|gh|nix|rev|commit|btih)/.test(cmd)
  const isSecret = (s: string) => isRandom(s) && !HASH.test(s) && !(commits && /^[0-9a-f]{40}(?![0-9a-f])/.test(s))
  return cmd.replace(/[A-Za-z0-9+/_-]{16,}={0,2}/g, (m, at: number) => {
    // "sha256:<hex>", and "<name>-1:<base64>" = nix public key
    if (/(?:sha\d*|md5|digest|btih|-\d)["']?\s*[:=]\s*["']?$/i.test(cmd.slice(Math.max(0, at - 24), at))) return m
    if (!m.includes("/")) return isSecret(m) ? hit("random", m) : m
    // a path is judged by its parts, base64 as a whole
    if (hopRate(m.replace(/[^A-Za-z0-9]/g, "")) >= 0.42 && !m.includes("/nix/store/")) return isSecret(m) ? hit("random", m) : m
    return m.split("/").map((s, i, all) => (all[i - 1] !== "store" && isSecret(s) ? hit("random", s) : s)).join("/")
  })
}

// -------------------------------------------------------------------------

export function redact(cmd: string, onHit?: (rule: Rule, value: string) => void): string {
  const hit: Hit = (rule, value) => {
    onHit?.(rule, unquote(value))
    return MARK
  }
  return random(positional(named(cmd.replace(TOKENS, (m) => hit("token", m)), hit), hit), hit)
}

/** worth looking for elsewhere: not "root" or "postgres", which are passwords and ordinary words */
const distinctive = (v: string) => v.length >= 12 || (v.length >= 8 && /[^a-z]/.test(v))

/** every command (verbatim) with its redacted text and the rules that fired */
export function redactAll(commands: Iterable<string>): Map<string, { text: string; rules: Set<Rule> }> {
  const out = new Map<string, { text: string; rules: Set<Rule> }>()
  const values = new Set<string>()
  for (const cmd of commands) {
    if (out.has(cmd)) continue
    const rules = new Set<Rule>()
    const text = redact(cmd, (rule, value) => {
      rules.add(rule)
      if (rule !== "random" && !/\s/.test(value) && distinctive(value)) values.add(value)
    })
    out.set(cmd, { text, rules })
  }
  if (values.size) {
    const any = new RegExp([...values].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")).join("|"), "g")
    for (const e of out.values()) {
      e.text = e.text.replace(any, () => {
        e.rules.add("repeat")
        return MARK
      })
    }
  }
  return out
}

const GRAMMAR = new Set(". [ [[ (( { ! if for while until case select repeat function time source export sudo".split(" "))

/** first word of the first command in the line, without sudo */
export function commandWord(cmd: string): string {
  return /^(?:sudo\s+(?!-))?([^\s;|&<>()]*)/.exec(cmd.trim())![1]!
}

/** has options, paths or redirections: a passphrase does not */
export function hasSyntax(cmd: string): boolean {
  return /\s(?:--?[A-Za-z]|[|<>]|\S*[\w~.]\/)/.test(cmd.trim())
}

/**
 * A password typed at a prompt that was not there is a command line like any
 * other, except that its first word never worked. `known` holds the words that
 * did; a line starting with an unknown one is kept only if it has syntax.
 * Costs the typos and some one-off program names.
 */
export function strayInput(cmd: string, known: ReadonlySet<string>): boolean {
  const word = commandWord(cmd)
  if (known.has(word) || GRAMMAR.has(word)) return false
  if (/^(?:~|\.{1,2})?\/[\w.@+-]+(?:\/|$)/.test(word) || /^[A-Za-z_]\w*=/.test(word)) return false
  return !hasSyntax(cmd)
}
