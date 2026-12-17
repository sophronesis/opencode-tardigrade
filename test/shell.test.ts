import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sync } from "../src/indexer"
import { isRandom, MARK, redact, redactAll, strayInput } from "../src/redact"
import { enableShell, readShellHistory } from "../src/sources/shell"
import { openIndex, Writer } from "../src/store"
import { DEFAULT_POLICY, sessionsRead, sessionsSearch } from "../src/tools"

// deterministic fake credentials, made up at runtime so that no scanner takes this file for a leak
let seed = 7
const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
const B62 = ABC + ABC.toLowerCase() + "0123456789"
const HEX = "0123456789abcdef"
function fake(n: number, chars = B62) {
  let s = ""
  while (s.length < n) s += chars[Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * chars.length)]
  return s
}
const pw = "Tr0ub4dor" // not random-looking: only its place gives it away

test("redact: credentials go, the command stays", () => {
  const cases: [command: (s: string) => string, secret: string][] = [
    // formats
    [(s) => `gh auth login --with-token ${s}`, "gh" + "p_" + fake(36)],
    [(s) => `git clone https://${s}@github.com/o/r`, "github" + "_pat_" + fake(60)],
    [(s) => `curl -H "Authorization: Bearer ${s}" https://x.y`, "sk-" + "ant-" + fake(40)],
    [(s) => `HF=${s} python train.py`, "hf" + "_" + fake(34)],
    [(s) => `aws s3 ls --profile ${s}`, "AK" + "IA" + fake(16, ABC)],
    [(s) => `curl https://api.telegram.org/bot${s}/getUpdates`, "123456789" + ":" + fake(35)],
    [(s) => `sudo tailscale up --ssh ${s}`, "ts" + "key-auth-" + fake(24)],
    [(s) => `nix copy --to 's3://x?secret=${s}'`, "cache-1:" + fake(86) + "=="],
    [(s) => `echo '${s}' > id`, "-----BEGIN OPENSSH " + "PRIVATE KEY-----\n" + fake(70) + "\n-----END OPENSSH " + "PRIVATE KEY-----"],
    [(s) => `qrencode '${s}'`, "otp" + "auth://totp/x?secret=" + fake(16, ABC)],
    // names
    [(s) => `export WANDB_API_KEY=${s}`, pw],
    [(s) => `DB_PASSWORD='${s}' ./run.sh --fast`, "two words"],
    [(s) => `docker run -e MYSQL_ROOT_PASSWORD=${s} mysql`, pw],
    [(s) => `bitcoind -rpcpassword=${s} -daemon`, pw],
    [(s) => `foo --api-key ${s} --verbose`, pw],
    [(s) => `foo --password="${s}" bar`, pw],
    [(s) => `curl -H 'X-Auth-Token: ${s}' https://x.y/z`, pw],
    [(s) => `curl -H "Cookie: session=${s}; a=b" https://x.y/z`, pw],
    [(s) => `curl -d '{"user":"me","password":"${s}"}' https://x.y/login`, pw],
    [(s) => `curl -d "{\\"password\\":\\"${s}\\"}" https://x.y/login`, pw],
    [(s) => `curl 'https://x.y/z?a=1&access_token=${s}&b=2'`, pw],
    [(s) => `sudo mount -t cifs //nas/x /mnt -o "username=me,password=${s}"`, pw],
    [(s) => `nix build --option access-tokens "github.com=${s}"`, fake(40)],
    // places
    [(s) => `git remote add o https://me:${s}@git.x.y/o/r.git`, pw],
    [(s) => `psql postgres://me:${s}@db:5432/x`, pw + "@1"],
    [(s) => `curl -sS -u me:${s} https://x.y`, pw],
    [(s) => `sshpass -p '${s}' ssh me@host`, pw],
    [(s) => `sshpass -p${s} ssh me@host`, pw],
    [(s) => `docker login -u me -p ${s} ghcr.io`, pw],
    [(s) => `nmcli dev wifi connect MyNet password ${s}`, pw],
    [(s) => `nmcli con modify x wifi-sec.psk "${s}"`, pw],
    [(s) => `echo ${s} | sudo -S reboot`, pw],
    [(s) => `echo  '${s}'|sudo -S reboot`, "pipe|in it"],
    [(s) => `ssh me@host "echo '${s}' | sudo -S reboot"`, pw],
    [(s) => `echo -n "${s}" | cryptsetup open /dev/sda2 x -`, pw],
    [(s) => `sudo -S ls <<< ${s}`, pw],
    [(s) => `openssl enc -aes-256-cbc -k ${s} -in a`, pw],
    [(s) => `openssl pkcs12 -passout pass:${s} -in a`, pw],
    [(s) => `ssh-keygen -t ed25519 -N "${s}" -f k`, pw],
    [(s) => `atuin login -u me -p x -k "${s}"`, "apple tree moon river"],
    [(s) => `mullvad account login ${s}`, fake(16, "0123456789")],
    [(s) => `adb pair 10.0.0.2:37000 ${s}`, "483920"],
    [(s) => `fastboot flashing unlock ${s}`, "4B1D2C"],
    [(s) => `curl -d hi ntfy.sh/${s}`, "my_topic"],
    [(s) => `zip -P ${s} a.zip a`, pw],
    // nothing but looks
    [(s) => `./deploy ${s}`, fake(24)],
    [(s) => `./deploy ${s} now`, fake(32, HEX)],
    [(s) => `wg set wg0 private-key ${s}`, fake(43) + "="],
    [(s) => `grep -r ${s} /etc`, fake(40, HEX)],
  ]
  for (const [command, secret] of cases) {
    const cmd = command(secret)
    const text = redact(cmd)
    expect([cmd, text.includes(secret), text.includes(MARK)]).toEqual([cmd, false, true])
    expect(text.split(" ")[0]!.split("=")[0]).toBe(cmd.split(" ")[0]!.split("=")[0]!)
  }
})

test("redact: leaves ordinary commands alone", () => {
  const sha = fake(40, HEX)
  const nix32 = fake(32, "0123456789abcdfghijklmnpqrsvwxyz")
  for (const cmd of [
    `git cherry-pick ${sha}`,
    `nix flake update nixpkgs --override-input nixpkgs github:NixOS/nixpkgs/${sha}`,
    `nix-store -q --tree /nix/store/${nix32}-hello-2.12.1/bin/hello`,
    `nix build .#x --hash sha256-${fake(43)}=`,
    `docker run --rm -it -u 1000:1000 -v /a:/b img@sha256:${fake(64, HEX)}`,
    "docker run -p 8080:80 -e A=b nginx",
    "ssh -p 2222 -o PasswordAuthentication=no me@10.0.0.1",
    'curl -H "Authorization: Bearer $TOKEN" https://x.y',
    "export TOKEN=$(cat /run/secrets/token)",
    "foo --password-file ~/.secret --token-type jwt --max-tokens 4096",
    "chromium --password-store=basic",
    "sudo nixos-rebuild switch --flake ~/.config/nixos#fw16",
    "rsync -avP ~/projects/robot-arm-sim/testing/sim/dev-host/ pi@10.0.0.7:/home/pi/simulator/",
    "llama-server -hf unsloth/gemma-4-26B-A4B-it-GGUF:UD-Q4_K_XL --port 8080",
    "ffmpeg -i 20261217_163552-robot-arm-run3.mp4 -pass 1 out.mkv",
    "git commit -m 'add password reset, rotate tokens'",
    "grep -rn 'password' ~/projects/site",
    "PWD=/tmp make",
    "magnet-open 'magnet:?xt=urn:btih:" + sha + "&dn=x'",
  ])
    expect(redact(cmd)).toBe(cmd)
})

test("redact: a pasted blob neither blows the stack nor takes forever", () => {
  for (const blob of ["a", "a-", "x=", "a:", "'\\\\", "b |", "/a", "a://", "1", " ", "\t|"]) {
    const t = performance.now()
    redact(`echo ${blob.repeat(20_000 / blob.length)}\nE`)
    expect([blob, performance.now() - t < 500]).toEqual([blob, true])
  }
})

test("isRandom: catches nearly every generated key", () => {
  for (const [n, chars] of [[20, B62], [32, B62], [43, B62 + "+/"], [32, HEX], [64, HEX], [32, ABC.toLowerCase() + "0123456789"]] as const) {
    let hits = 0
    for (let i = 0; i < 1000; i++) if (isRandom(fake(n, chars))) hits++
    expect([n, chars.length, hits > (n < 32 ? 950 : 985)]).toEqual([n, chars.length, true])
  }
})

test("redactAll: a value that was secret once is redacted everywhere", () => {
  const out = redactAll([`sshpass -p ${pw} ssh h`, pw, `./connect ${pw}`, "mysql://root:root@db", "cd root"])
  expect(out.get(pw)!.text).toBe(MARK)
  expect(out.get(`./connect ${pw}`)).toEqual({ text: `./connect ${MARK}`, rules: new Set(["repeat"]) })
  expect(out.get("cd root")!.text).toBe("cd root")
})

test("strayInput: a mistyped password is not a command", () => {
  const known = new Set(["ls", "git"])
  for (const s of [pw, MARK, "hunter2", "correct horse battery staple", "pa$$;word", "it's a secret", "gti status"]) expect([s, strayInput(s, known)]).toEqual([s, true])
  for (const s of ["ls", "git status", "ls;pwd", "./run.sh", "~/bin/x y", "A=b", "waybar -c x", "sudo -i", "for i in 1 2; do ls; done"]) expect([s, strayInput(s, known)]).toEqual([s, false])
})

const day = Date.parse("2026-12-10T12:00:00")
const stamp = (ts: number) => {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, "0")
  const off = -d.getTimezoneOffset()
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off < 0 ? "-" : "+"}${p(Math.floor(Math.abs(off) / 60))}${p(Math.abs(off) % 60)}`
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-shell-"))
  const shell = { atuinDb: join(dir, "history.db"), fullHistory: join(dir, ".fullhistory"), zshHistory: join(dir, ".zsh_history") }
  const atuin = new Database(shell.atuinDb, { create: true })
  atuin.exec(`CREATE TABLE history (id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, duration INTEGER NOT NULL, exit INTEGER NOT NULL,
    command TEXT NOT NULL, cwd TEXT NOT NULL, session TEXT NOT NULL, hostname TEXT NOT NULL, deleted_at INTEGER)`)
  let n = 0
  const run = (sec: number, command: string, cwd: string, exit: number, host = "fw16") => {
    atuin.query("INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, 's', ?, NULL)").run(`id${n}`, BigInt(day + sec * 1000) * 1_000_000n, exit < 0 ? -1 : 3_200_000_000, exit, command, cwd, `${host}:sph`)
    return `id${n++}`
  }
  run(0, "old import", "unknown", -1)
  const opts = { sourceDb: join(dir, "src.db"), indexDb: join(dir, "index.sqlite"), excludeAgentPrefixes: [], shell }
  const src = new Database(opts.sourceDb, { create: true })
  src.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, agent TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);`)
  const enable = (on: boolean) => {
    const idx = openIndex(opts.indexDb)
    idx.transaction(() => enableShell(idx, new Writer(idx), on)).immediate()
    idx.close()
  }
  return { opts, shell, atuin, run, enable }
}

test("merges the three stores: no run twice, exact text, borrowed dates", () => {
  const { shell, run } = fixture()
  run(10, "git status", "/home/sph/x", 0)
  run(12, "printf x", "/home/sph/x", 0)
  run(20, "nix build ./x", "/home/sph/x", 1)
  run(30, "ls", "/root", 0, "server")
  writeFileSync(
    shell.fullHistory,
    [
      `11 ${stamp(day - 86400_000)} git log -1`, // before atuin
      `11 ${stamp(day + 9_000)} git status`, // twin of atuin's
      `11 ${stamp(day + 15_000)} printf 'a`, // the hook's echo expanded \n
      `b'`,
      `11 ${stamp(day + 16_000)}  echo kept out`, // leading space
      `12 ${stamp(day + 21_000)} nix build ./x`,
      `12 ${stamp(day + 40_000)} git status`, // a second run atuin missed
      "",
    ].join("\n"),
  )
  // "git log -1" runs once everywhere, so it dates the one after it; й is d0 b9 -> no metafied byte, ф is d1 84 -> 83 a4
  writeFileSync(shell.zshHistory, Buffer.concat([Buffer.from("git log -1\ngit show "), Buffer.from([0xd1, 0x83, 0xa4]), Buffer.from("\nprintf 'a\\nb'\ngit status\n")]))
  const { days, stats } = readShellHistory(shell)
  expect([...days.keys()]).toEqual(["2026-12-09", "2026-12-10"])
  expect(days.get("2026-12-09")!.map((r) => r.content)).toEqual(["$ git log -1", "$ git show ф\n[time approximate]"])
  expect(days.get("2026-12-10")!.map((r) => r.content)).toEqual([
    "$ git status\n[/home/sph/x] exit 0, 3.2s",
    "$ printf x\n[/home/sph/x] exit 0, 3.2s",
    "$ printf 'a\\nb'",
    "$ nix build ./x\n[/home/sph/x] exit 1, 3.2s",
    "$ ls\n[server:/root] exit 0, 3.2s",
    "$ git status",
  ])
  // a bare word that never worked is dropped, unless it is the name of a program
  appendFileSync(shell.fullHistory, `12 ${stamp(day + 50_000)} waybar\n12 ${stamp(day + 51_000)} ${pw}\n`)
  const named = readShellHistory(shell, new Set(["waybar", "vim"]))
  expect([named.days.get("2026-12-10")!.at(-1)!.content, named.programs, named.stats.leftOut.strayWords]).toEqual(["$ waybar", ["waybar"], 1])
  expect(stats).toEqual({ commands: { fullhistory: 3, zsh_history: 1, atuin: 4 }, leftOut: { leadingSpace: 1, strayWords: 0 }, redacted: {} })
})

test("shell/zsh in the index: opt-in, mirrors the history, never holds a secret", () => {
  const { opts, shell, atuin, run, enable } = fixture()
  run(10, "cd nixos", "/home/sph", 0)
  run(20, `sshpass -p ${pw} ssh h`, "/home/sph/nixos", 0)
  const running = run(30, "nix flake check --impure", "/home/sph/nixos", -1)
  const gone = run(86_400, "cd elsewhere", "/home/sph", 0)
  writeFileSync(shell.fullHistory, `1 ${stamp(day + 25_000)} ${pw}\n`)

  expect(sync(opts).sessions).toBe(0) // off until asked for
  enable(true)
  expect(sync(opts)).toMatchObject({ sessions: 2, turns: 4 })
  expect(sync(opts).turns).toBe(0)
  const read = () => (sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: "shell/zsh:2026-12-10" }) as any).turns.map((t: any) => t.content)
  expect(read()).toEqual([
    "$ cd nixos\n[fw16:/home/sph] exit 0, 3.2s",
    `$ sshpass -p ${MARK} ssh h\n[fw16:/home/sph/nixos] exit 0, 3.2s`,
    "$ nix flake check --impure\n[fw16:/home/sph/nixos] no exit code",
  ])

  // a command finishes, another is deleted: the days follow
  atuin.query("UPDATE history SET exit = 1, duration = 90000000000 WHERE id = ?").run(running)
  atuin.query("DELETE FROM history WHERE id = ?").run(gone)
  appendFileSync(shell.fullHistory, `1 ${stamp(day + 40_000)} cd back\n`)
  expect(sync(opts).sessions).toBe(1)
  expect(read().slice(2)).toEqual(["$ nix flake check --impure\n[fw16:/home/sph/nixos] exit 1, 2m", "$ cd back"])
  const search = (query: string) => (sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query, source: "shell/zsh", directory: "nixos" }) as any).hits.length
  expect([search("flake"), search("elsewhere"), search(pw)]).toEqual([1, 0, 0])

  const raw = new Database(opts.indexDb)
  expect(raw.query("SELECT COUNT(*) AS n FROM turns WHERE instr(content, ?)").get(pw)).toEqual({ n: 0 })
  raw.close()
  enable(false)
  expect(sync(opts).sessions).toBe(0)
  const idx = new Database(opts.indexDb)
  expect(idx.query("SELECT (SELECT COUNT(*) FROM sessions) AS s, (SELECT COUNT(*) FROM turns) AS t, (SELECT COUNT(*) FROM meta WHERE key GLOB 'shell*') AS m").get()).toEqual({ s: 0, t: 0, m: 0 })
})
