#!/usr/bin/env node

// node_modules/citty/dist/_chunks/libs/scule.mjs
var NUMBER_CHAR_RE = /\d/;
var STR_SPLITTERS = [
  "-",
  "_",
  "/",
  "."
];
function isUppercase(char = "") {
  if (NUMBER_CHAR_RE.test(char)) return;
  return char !== char.toLowerCase();
}
function splitByCase(str, separators) {
  const splitters = separators ?? STR_SPLITTERS;
  const parts = [];
  if (!str || typeof str !== "string") return parts;
  let buff = "";
  let previousUpper;
  let previousSplitter;
  for (const char of str) {
    const isSplitter = splitters.includes(char);
    if (isSplitter === true) {
      parts.push(buff);
      buff = "";
      previousUpper = void 0;
      continue;
    }
    const isUpper = isUppercase(char);
    if (previousSplitter === false) {
      if (previousUpper === false && isUpper === true) {
        parts.push(buff);
        buff = char;
        previousUpper = isUpper;
        continue;
      }
      if (previousUpper === true && isUpper === false && buff.length > 1) {
        const lastChar = buff.at(-1);
        parts.push(buff.slice(0, Math.max(0, buff.length - 1)));
        buff = lastChar + char;
        previousUpper = isUpper;
        continue;
      }
    }
    buff += char;
    previousUpper = isUpper;
    previousSplitter = isSplitter;
  }
  parts.push(buff);
  return parts;
}
function upperFirst(str) {
  return str ? str[0].toUpperCase() + str.slice(1) : "";
}
function lowerFirst(str) {
  return str ? str[0].toLowerCase() + str.slice(1) : "";
}
function pascalCase(str, opts) {
  return str ? (Array.isArray(str) ? str : splitByCase(str)).map((p) => upperFirst(opts?.normalize ? p.toLowerCase() : p)).join("") : "";
}
function camelCase(str, opts) {
  return lowerFirst(pascalCase(str || "", opts));
}
function kebabCase(str, joiner) {
  return str ? (Array.isArray(str) ? str : splitByCase(str)).map((p) => p.toLowerCase()).join(joiner ?? "-") : "";
}

// node_modules/citty/dist/index.mjs
import { parseArgs as parseArgs$1 } from "node:util";
function toArray(val) {
  if (Array.isArray(val)) return val;
  return val === void 0 ? [] : [val];
}
function resolveValue(input) {
  return typeof input === "function" ? input() : input;
}
var CLIError = class extends Error {
  code;
  constructor(message, code) {
    super(message);
    this.name = "CLIError";
    this.code = code;
  }
};
function parseRawArgs(args5 = [], opts = {}) {
  const booleans = new Set(opts.boolean || []);
  const strings = new Set(opts.string || []);
  const aliasMap = opts.alias || {};
  const defaults = opts.default || {};
  const aliasToMain = /* @__PURE__ */ new Map();
  const mainToAliases = /* @__PURE__ */ new Map();
  for (const [key, value] of Object.entries(aliasMap)) {
    const targets = value;
    for (const target of targets) {
      aliasToMain.set(key, target);
      if (!mainToAliases.has(target)) mainToAliases.set(target, []);
      mainToAliases.get(target).push(key);
      aliasToMain.set(target, key);
      if (!mainToAliases.has(key)) mainToAliases.set(key, []);
      mainToAliases.get(key).push(target);
    }
  }
  const options = {};
  function getType(name) {
    if (booleans.has(name)) return "boolean";
    const aliases = mainToAliases.get(name) || [];
    for (const alias of aliases) if (booleans.has(alias)) return "boolean";
    return "string";
  }
  function isStringType(name) {
    if (strings.has(name)) return true;
    const aliases = mainToAliases.get(name) || [];
    for (const alias of aliases) if (strings.has(alias)) return true;
    return false;
  }
  const allOptions = /* @__PURE__ */ new Set([
    ...booleans,
    ...strings,
    ...Object.keys(aliasMap),
    ...Object.values(aliasMap).flat(),
    ...Object.keys(defaults)
  ]);
  for (const name of allOptions) if (!options[name]) options[name] = {
    type: getType(name),
    default: defaults[name]
  };
  for (const [alias, main2] of aliasToMain.entries()) if (alias.length === 1 && options[main2] && !options[main2].short) options[main2].short = alias;
  const processedArgs = [];
  const negatedFlags = {};
  for (let i = 0; i < args5.length; i++) {
    const arg = args5[i];
    if (arg === "--") {
      processedArgs.push(...args5.slice(i));
      break;
    }
    if (arg.startsWith("--no-")) {
      const flagName = arg.slice(5);
      negatedFlags[flagName] = true;
      continue;
    }
    processedArgs.push(arg);
  }
  let parsed;
  try {
    parsed = parseArgs$1({
      args: processedArgs,
      options: Object.keys(options).length > 0 ? options : void 0,
      allowPositionals: true,
      strict: false
    });
  } catch {
    parsed = {
      values: {},
      positionals: processedArgs
    };
  }
  const out = { _: [] };
  out._ = parsed.positionals;
  for (const [key, value] of Object.entries(parsed.values)) {
    let coerced = value;
    if (getType(key) === "boolean" && typeof value === "string") coerced = value !== "false";
    else if (isStringType(key) && typeof value === "boolean") coerced = "";
    out[key] = coerced;
  }
  for (const [name] of Object.entries(negatedFlags)) {
    out[name] = false;
    const mainName = aliasToMain.get(name);
    if (mainName) out[mainName] = false;
    const aliases = mainToAliases.get(name);
    if (aliases) for (const alias of aliases) out[alias] = false;
  }
  for (const [alias, main2] of aliasToMain.entries()) {
    if (out[alias] !== void 0 && out[main2] === void 0) out[main2] = out[alias];
    if (out[main2] !== void 0 && out[alias] === void 0) out[alias] = out[main2];
    if (out[alias] !== out[main2] && defaults[main2] === out[main2]) out[main2] = out[alias];
  }
  return out;
}
var noColor = /* @__PURE__ */ (() => {
  const env = globalThis.process?.env ?? {};
  return env.NO_COLOR === "1" || env.TERM === "dumb" || env.TEST || env.CI;
})();
var _c = (c, r = 39) => (t) => noColor ? t : `\x1B[${c}m${t}\x1B[${r}m`;
var cyan = /* @__PURE__ */ _c(36);
function parseArgs(rawArgs, argsDef) {
  const parseOptions = {
    boolean: [],
    string: [],
    alias: {},
    default: {}
  };
  const args5 = resolveArgs(argsDef);
  for (const arg of args5) {
    if (arg.type === "positional") continue;
    if (arg.type === "string" || arg.type === "enum") parseOptions.string.push(arg.name);
    else if (arg.type === "boolean") parseOptions.boolean.push(arg.name);
    if (arg.default !== void 0) parseOptions.default[arg.name] = arg.default;
    if (arg.alias) parseOptions.alias[arg.name] = arg.alias;
    const camelName = camelCase(arg.name);
    const kebabName = kebabCase(arg.name);
    if (camelName !== arg.name || kebabName !== arg.name) {
      const existingAliases = toArray(parseOptions.alias[arg.name] || []);
      if (camelName !== arg.name && !existingAliases.includes(camelName)) existingAliases.push(camelName);
      if (kebabName !== arg.name && !existingAliases.includes(kebabName)) existingAliases.push(kebabName);
      if (existingAliases.length > 0) parseOptions.alias[arg.name] = existingAliases;
    }
  }
  const parsed = parseRawArgs(rawArgs, parseOptions);
  const [...positionalArguments] = parsed._;
  const parsedArgsProxy = new Proxy(parsed, { get(target, prop) {
    return target[prop] ?? target[camelCase(prop)] ?? target[kebabCase(prop)];
  } });
  for (const [, arg] of args5.entries()) if (arg.type === "positional") {
    const nextPositionalArgument = positionalArguments.shift();
    if (nextPositionalArgument !== void 0) parsedArgsProxy[arg.name] = nextPositionalArgument;
    else if (arg.default === void 0 && arg.required !== false) throw new CLIError(`Missing required positional argument: ${arg.name.toUpperCase()}`, "EARG");
    else parsedArgsProxy[arg.name] = arg.default;
  } else if (arg.type === "enum") {
    const argument = parsedArgsProxy[arg.name];
    const options = arg.options || [];
    if (argument !== void 0 && options.length > 0 && !options.includes(argument)) throw new CLIError(`Invalid value for argument: ${cyan(`--${arg.name}`)} (${cyan(argument)}). Expected one of: ${options.map((o) => cyan(o)).join(", ")}.`, "EARG");
  } else if (arg.required && parsedArgsProxy[arg.name] === void 0) throw new CLIError(`Missing required argument: --${arg.name}`, "EARG");
  return parsedArgsProxy;
}
function resolveArgs(argsDef) {
  const args5 = [];
  for (const [name, argDef] of Object.entries(argsDef || {})) args5.push({
    ...argDef,
    name,
    alias: toArray(argDef.alias)
  });
  return args5;
}
async function resolvePlugins(plugins) {
  return Promise.all(plugins.map((p) => resolveValue(p)));
}
function defineCommand(def) {
  return def;
}
async function runCommand(cmd, opts) {
  const cmdArgs = await resolveValue(cmd.args || {});
  const parsedArgs = parseArgs(opts.rawArgs, cmdArgs);
  const context = {
    rawArgs: opts.rawArgs,
    args: parsedArgs,
    data: opts.data,
    cmd
  };
  const plugins = await resolvePlugins(cmd.plugins ?? []);
  let result;
  let runError;
  try {
    for (const plugin of plugins) await plugin.setup?.(context);
    if (typeof cmd.setup === "function") await cmd.setup(context);
    const subCommands = await resolveValue(cmd.subCommands);
    if (subCommands && Object.keys(subCommands).length > 0) {
      const subCommandArgIndex = findSubCommandIndex(opts.rawArgs, cmdArgs);
      const explicitName = opts.rawArgs[subCommandArgIndex];
      if (explicitName) {
        const subCommand = await _findSubCommand(subCommands, explicitName);
        if (!subCommand) throw new CLIError(`Unknown command ${cyan(explicitName)}`, "E_UNKNOWN_COMMAND");
        await runCommand(subCommand, { rawArgs: opts.rawArgs.slice(subCommandArgIndex + 1) });
      } else {
        const defaultSubCommand = await resolveValue(cmd.default);
        if (defaultSubCommand) {
          if (cmd.run) throw new CLIError(`Cannot specify both 'run' and 'default' on the same command.`, "E_DEFAULT_CONFLICT");
          const subCommand = await _findSubCommand(subCommands, defaultSubCommand);
          if (!subCommand) throw new CLIError(`Default sub command ${cyan(defaultSubCommand)} not found in subCommands.`, "E_UNKNOWN_COMMAND");
          await runCommand(subCommand, { rawArgs: opts.rawArgs });
        } else if (!cmd.run) throw new CLIError(`No command specified.`, "E_NO_COMMAND");
      }
    }
    if (typeof cmd.run === "function") result = await cmd.run(context);
  } catch (error) {
    runError = error;
  }
  const cleanupErrors = [];
  if (typeof cmd.cleanup === "function") try {
    await cmd.cleanup(context);
  } catch (error) {
    cleanupErrors.push(error);
  }
  for (const plugin of [...plugins].reverse()) try {
    await plugin.cleanup?.(context);
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (runError) throw runError;
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) throw new Error("Multiple cleanup errors", { cause: cleanupErrors });
  return { result };
}
async function _findSubCommand(subCommands, name) {
  if (name in subCommands) return resolveValue(subCommands[name]);
  for (const sub of Object.values(subCommands)) {
    const resolved = await resolveValue(sub);
    const meta = await resolveValue(resolved?.meta);
    if (meta?.alias) {
      if (toArray(meta.alias).includes(name)) return resolved;
    }
  }
}
function findSubCommandIndex(rawArgs, argsDef) {
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--") return -1;
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && _isValueFlag(arg, argsDef)) i++;
      continue;
    }
    return i;
  }
  return -1;
}
function _isValueFlag(flag, argsDef) {
  const name = flag.replace(/^-{1,2}/, "");
  const normalized = camelCase(name);
  for (const [key, def] of Object.entries(argsDef)) {
    if (def.type !== "string" && def.type !== "enum") continue;
    if (normalized === camelCase(key)) return true;
    if ((Array.isArray(def.alias) ? def.alias : def.alias ? [def.alias] : []).includes(name)) return true;
  }
  return false;
}

// tools/release/src/lib/errors.ts
var EXIT = Object.freeze({
  OK: 0,
  FAIL: 1,
  // build・署名・確かめの失敗
  USAGE: 2,
  // 使い方の誤り
  BUSY: 3,
  // 別の build が lock を持っている
  ENV: 4
  // host の設定の誤り・道具の不足
});
var UsageError = class extends Error {
  get exitCode() {
    return EXIT.USAGE;
  }
};

// tools/release/src/lib/argv.ts
var isNegated = (def) => def.type === "boolean" && def.default === true;
var kebab = (key) => key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
var manifestKey = (key, def) => isNegated(def) ? "no" + key[0].toUpperCase() + key.slice(1) : key;
function normalizeArgv(args5, rest) {
  const flags = /* @__PURE__ */ new Map();
  const positionals = [];
  for (const [key, def] of Object.entries(args5 ?? {})) {
    if (def.type === "positional") {
      positionals.push({ name: key, required: def.required === true });
    } else {
      const flag = isNegated(def) ? `--no-${kebab(key)}` : `--${kebab(key)}`;
      flags.set(flag, { key, boolean: def.type === "boolean" });
    }
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  let i = 0;
  for (; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === "--") {
      i++;
      break;
    }
    if (!tok.startsWith("-") || tok === "-") break;
    const opt = flags.get(tok);
    if (!opt) throw new UsageError(`\u672A\u77E5\u306E option: ${tok}`);
    if (seen.has(opt.key)) throw new UsageError(`option \u304C 2 \u5EA6\u3042\u308B: ${tok}`);
    seen.add(opt.key);
    if (opt.boolean) {
      out.push(tok);
    } else {
      if (i + 1 >= rest.length) throw new UsageError(`${tok} \u306B\u5024\u304C\u7121\u3044`);
      out.push(`${tok}=${rest[++i]}`);
    }
  }
  const pos = rest.slice(i);
  if (pos.length > positionals.length) {
    throw new UsageError(`\u5F15\u6570\u304C\u591A\u3044: ${pos.slice(positionals.length).join(" ")}`);
  }
  positionals.forEach((p, idx) => {
    if (idx >= pos.length && p.required) throw new UsageError(`\u5FC5\u9808\u306E\u5F15\u6570\u304C\u7121\u3044: <${p.name}>`);
  });
  return [...out, "--", ...pos];
}
function findLeaf(main2, argv, helpHint) {
  let node = main2;
  let i = 0;
  while (node.subCommands) {
    const word = argv[i];
    const next = word === void 0 || word === "help" ? void 0 : node.subCommands[word];
    if (!next || !Object.prototype.hasOwnProperty.call(node.subCommands, word)) {
      throw new UsageError(`\u672A\u77E5\u306E\u526F command: ${argv.slice(0, 3).join(" ")}\uFF08${helpHint}\uFF09`);
    }
    node = next;
    i++;
  }
  return { names: argv.slice(0, i), cmd: node, rest: argv.slice(i) };
}
function valuesOf(defs, args5) {
  const values = {};
  for (const [key, def] of Object.entries(defs ?? {})) {
    const k = manifestKey(key, def);
    if (def.type === "boolean") {
      values[k] = isNegated(def) ? args5[key] === false : Boolean(args5[key]);
    } else if (args5[key] !== void 0) {
      values[k] = args5[key];
    }
  }
  return values;
}

// tools/release/src/lib/output.ts
function writeJson(value, stream = process.stdout) {
  stream.write(JSON.stringify(value, null, 2) + "\n");
}

// tools/release/src/lib/manifest.ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var TOOL = "release";
function findManifest() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (; ; ) {
    const candidate = path.join(dir, ".manifest", "toolconfig.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(".manifest/toolconfig.json \u304C\u898B\u3064\u304B\u3089\u306A\u3044");
    dir = parent;
  }
}
function loadManifest(file = findManifest()) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function toolCommands(manifest = loadManifest()) {
  return (manifest.commands || []).filter((c) => c.tool === TOOL);
}
function findElement(commands, words) {
  const ws = words.flatMap((w) => String(w).split(/\s+/)).filter((w) => w !== "");
  if (ws.length === 0) return null;
  const descend = (node, rest) => {
    for (const w of rest) {
      node = (node.subcommands || []).find((c) => c.name === w);
      if (!node) return null;
    }
    return node;
  };
  for (const top of commands) {
    if (top.name === ws[0] || top.spec && top.spec.subcommand === ws[0]) {
      const hit = descend(top, ws.slice(1));
      if (hit) return hit;
    }
  }
  for (const top of commands) {
    if (top.spec && top.spec.subcommand) continue;
    const hit = descend(top, ws);
    if (hit) return hit;
  }
  return null;
}

// tools/release/src/lib/help.ts
function runHelp(words) {
  const commands = toolCommands();
  if (words.length === 0) {
    writeJson({ tool: TOOL, usage: "release <subcommand> ... | release help [<\u4E26\u3073>]", commands });
    return EXIT.OK;
  }
  const c = findElement(commands, words);
  if (!c) {
    process.stderr.write(`release: \u672A\u77E5\u306E command: ${words.join(" ")}
`);
    return EXIT.USAGE;
  }
  writeJson(c);
  return EXIT.OK;
}

// tools/release/src/command/help.ts
var help = defineCommand({
  meta: { name: "help", description: "\u5B9A\u7FA9\uFF08.manifest/toolconfig.json\uFF09\u306E\u5185\u5BB9\u3092\u51FA\u3059\u3002\u5F15\u6570\u306F\u4E26\u3073\u306E\u540D\u524D\uFF08\u7701\u7565\u3059\u308B\u3068\u5168\u4F53\uFF09" },
  args: {
    words: { type: "positional", required: false, description: "\u4E26\u3073\u306E\u540D\u524D" }
  },
  run({ rawArgs }) {
    process.exitCode = runHelp(rawArgs);
  }
});

// tools/release/src/lib/client.ts
import fs2 from "node:fs";
import net from "node:net";
import path2 from "node:path";
var SOCKET_ENV = "RELEASE_SERVICE_SOCKET";
var WAIT_ENV = "RELEASE_SERVICE_WAIT_MS";
var PROTOCOL = 1;
var TOTAL_MS = 3e4;
var MIN_TOTAL_MS = 100;
var MAX_TOTAL_MS = 12e4;
var MAX_REPLY = 1024 * 1024;
var BACKOFF_MS = [50, 100, 200, 400, 800, 1e3];
var SHORT_BUDGET_MS = 1e3;
var RETRY_CODES = /* @__PURE__ */ new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"]);
function notSocket(socketPath) {
  try {
    return !fs2.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}
function unavailable(reason) {
  return { ok: false, error_code: "service-unavailable", error: reason };
}
function failure(message, retryable, timedOut = false) {
  return Object.assign(new Error(message), { retryable, timedOut });
}
function totalMs(env) {
  const raw = env[WAIT_ENV];
  if (typeof raw !== "string" || !/^[0-9]{1,6}$/.test(raw)) return TOTAL_MS;
  const n = Number(raw);
  return n >= MIN_TOTAL_MS && n <= MAX_TOTAL_MS ? n : TOTAL_MS;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function exchange(socketPath, request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, failure("\u5FDC\u7B54\u304C\u6642\u9593\u5185\u306B\u7121\u3044", false, true)), timeoutMs);
    socket.on("error", (e) => finish(reject, failure(`\u5E38\u99D0\u30B5\u30FC\u30D3\u30B9\u306B\u63A5\u7D9A\u3067\u304D\u306A\u3044\uFF08${e?.code || "error"}\uFF09`, RETRY_CODES.has(e?.code) && !(e?.code === "ECONNREFUSED" && notSocket(socketPath)))));
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (c) => {
      size += c.length;
      if (size > MAX_REPLY) return finish(reject, failure("\u5FDC\u7B54\u304C\u5927\u304D\u3059\u304E\u308B", false));
      chunks.push(c);
      const all = Buffer.concat(chunks);
      const nl = all.indexOf(10);
      if (nl < 0) return;
      try {
        finish(resolve, JSON.parse(all.subarray(0, nl).toString("utf8")));
      } catch {
        finish(reject, failure("\u5FDC\u7B54\u304C JSON \u3067\u306A\u3044", false));
      }
    });
    const cut = () => finish(reject, failure("\u5FDC\u7B54\u306E\u524D\u306B\u63A5\u7D9A\u304C\u5207\u308C\u305F", true));
    socket.on("end", cut);
    socket.on("close", cut);
  });
}
async function ask(socketPath, request, limitMs) {
  const deadline = Date.now() + limitMs;
  let last = null;
  for (let i = 0; ; i++) {
    const budget = Math.max(1, deadline - Date.now());
    try {
      return await exchange(socketPath, request, budget);
    } catch (e) {
      if (e?.timedOut && last && budget <= SHORT_BUDGET_MS) throw last;
      const wait = BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)];
      if (!e?.retryable || deadline - Date.now() <= wait) throw e;
      last = e;
      await sleep(wait);
    }
  }
}
async function call(op, args5, { env = process.env } = {}) {
  const socketPath = env[SOCKET_ENV];
  let reply;
  if (!socketPath || !path2.isAbsolute(socketPath)) {
    reply = unavailable(`\u5165\u53E3\u306E\u8A2D\u5B9A\u306B ${SOCKET_ENV}\uFF08\u7D76\u5BFE path\uFF09\u304C\u7121\u3044`);
  } else {
    try {
      reply = await ask(socketPath, { v: PROTOCOL, op, args: args5 }, totalMs(env));
    } catch (e) {
      reply = unavailable(String(e?.message ?? e));
    }
  }
  if (reply === null || typeof reply !== "object" || Array.isArray(reply) || typeof reply.ok !== "boolean") {
    reply = unavailable("\u5FDC\u7B54\u306E\u5F62\u304C\u4E0D\u6B63");
  }
  if (!reply.ok && typeof reply.error_code !== "string") reply = { ...reply, error_code: "service-unavailable" };
  if (!reply.ok) process.stderr.write(`release: ${reply.error_code}
`);
  writeJson(reply);
  if (reply.ok) return EXIT.OK;
  return reply.error_code === "service-unavailable" ? EXIT.ENV : EXIT.FAIL;
}

// tools/release/src/lib/validate.ts
var KINDS = Object.freeze(["app-archive", "cli-archive", "source-archive"]);
var MODES = Object.freeze(["verify", "publish"]);
var PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
var VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
var SHA256_RE = /^[0-9a-f]{64}$/;
var COMMIT_RE = /^[0-9a-f]{40}$/;
var UPLOAD_RE = /^upl_[0-9A-Za-z]{6,40}$/;
var JOB_RE = /^job_[0-9A-Za-z]{6,40}$/;
var BYTES_RE = /^[1-9][0-9]{0,14}$/;
var ARTIFACT_RE = /^[^\/\\\0]{1,200}$/;
function need(values, key, flag, re, what) {
  const v = values[key];
  if (typeof v !== "string" || v === "") throw new UsageError(`${flag} \u304C\u7121\u3044`);
  if (!re.test(v)) throw new UsageError(`${flag} \u306E\u5F62\u304C\u4E0D\u6B63\uFF08${what}\uFF09`);
  return v;
}
function oneOf(values, key, flag, list) {
  const v = values[key];
  if (typeof v !== "string" || v === "") throw new UsageError(`${flag} \u304C\u7121\u3044`);
  if (!list.includes(v)) throw new UsageError(`${flag} \u306F ${list.join("\u30FB")} \u306E\u3069\u308C\u304B`);
  return v;
}
var project = (values) => need(values, "project", "--project", PROJECT_RE, "\u82F1\u5C0F\u6587\u5B57\u30FB\u6570\u5B57\u30FB-");
var version = (values) => need(values, "version", "--version", VERSION_RE, "\u82F1\u6570\u5B57\u3068 . + -\u3001\u5148\u982D\u306F\u82F1\u6570\u5B57");
function checkPrepareUpload(values) {
  return {
    project: project(values),
    version: version(values),
    kind: oneOf(values, "kind", "--kind", KINDS),
    bytes: Number(need(values, "bytes", "--bytes", BYTES_RE, "\u6B63\u306E\u6574\u6570")),
    sha256: need(values, "sha256", "--sha256", SHA256_RE, "hex 64 \u6587\u5B57\u3001\u5C0F\u6587\u5B57")
  };
}
function checkSubmit(values) {
  const out = {
    project: project(values),
    version: version(values),
    mode: oneOf(values, "mode", "--mode", MODES)
  };
  const hasUpload = values.uploadId !== void 0;
  const hasCommit = values.commit !== void 0;
  if (hasUpload === hasCommit) throw new UsageError("--upload-id \u304B --commit \u306E\u3069\u3061\u3089\u304B 1 \u3064\u3092\u6E21\u3059");
  if (hasUpload) out.upload_id = need(values, "uploadId", "--upload-id", UPLOAD_RE, "prepare-upload \u304C\u8FD4\u3057\u305F ID");
  else out.commit = need(values, "commit", "--commit", COMMIT_RE, "hex 40 \u6587\u5B57\u3001\u5C0F\u6587\u5B57");
  return out;
}
function checkPrepareDownload(values) {
  const out = { job_id: need(values, "jobId", "--job-id", JOB_RE, "submit \u304C\u8FD4\u3057\u305F ID") };
  if (values.name !== void 0) out.name = need(values, "name", "--name", ARTIFACT_RE, "status \u306E artifacts \u306B\u3042\u308B\u540D\u524D\u3002/ \u3068 \\ \u306F\u4F7F\u3048\u306A\u3044");
  return out;
}
function checkStatus(values) {
  return { job_id: need(values, "jobId", "--job-id", JOB_RE, "submit \u304C\u8FD4\u3057\u305F ID") };
}

// tools/release/src/command/prepare-download.ts
var args = {
  jobId: { type: "string", description: "release submit \u304C\u8FD4\u3057\u305F job_id\u3002\u5FC5\u9808" },
  name: { type: "string", description: "release status \u306E artifacts \u306B\u3042\u308B\u6210\u679C\u7269\u306E\u540D\u524D\u3002\u6210\u679C\u7269\u304C 1 \u3064\u306E\u6642\u306F\u7701\u3051\u308B" }
};
var prepareDownload = defineCommand({
  meta: { name: "prepare-download", description: "\u7F72\u540D\u6E08\u307F\u6210\u679C\u7269\u306E\u53D6\u5F97\u53E3\u3092 1 \u3064\u767A\u884C\u3059\u308B\u3002\u5B8C\u4E86\uFF08succeeded\uFF09\u3057\u305F\u81EA\u5206\u306E\u30B8\u30E7\u30D6\u306E\u3001release status \u306E artifacts \u306B\u3042\u308B\u7269\u3060\u3051\u3002\u8FD4\u308B download \u306E method\u30FBurl \u306E\u3068\u304A\u308A\u306B\u3001\u547C\u3076\u5074\u304C HTTP \u3067 1 \u56DE\u3060\u3051\u53D6\u5F97\u3057\u3001\u53D6\u5F97\u3057\u305F file \u306E\u5927\u304D\u3055\u3068 SHA-256 \u3092\u3001\u8FD4\u3063\u305F artifact \u306E bytes\u30FBsha256 \u3068\u7167\u5408\u3059\u308B\uFF08\u5408\u308F\u306A\u3044\u7269\u306F\u4F7F\u308F\u306A\u3044\uFF09\u3002url \u306F\u671F\u9650\u3064\u304D\u30FB1 \u56DE\u9650\u308A\u306E\u79D8\u5BC6\u3067\u3001\u4F1A\u8A71\u30FB\u5831\u544A\u30FBIssue \u306B\u8EE2\u8F09\u3057\u306A\u3044\u3002\u8EE2\u9001\u304C\u9014\u4E2D\u3067\u5207\u308C\u305F\u6642\u30FB\u671F\u9650\u304C\u5207\u308C\u305F\u6642\u306F\u3001\u3053\u306E command \u3092\u547C\u3073\u76F4\u3057\u3066\u65B0\u3057\u3044 url \u3092\u5F97\u308B\uFF08\u53E4\u3044 url \u306F\u4F7F\u3048\u306A\u304F\u306A\u308B\uFF09\u3002MCP \u306E\u5F15\u6570\u3084\u51FA\u529B\u306B file \u306E\u4E2D\u8EAB\u306F\u8F09\u305B\u306A\u3044\u3002\u307B\u304B\u306E\u4E3B\u4F53\u306E\u30B8\u30E7\u30D6\u306E\u6210\u679C\u7269\u306F\u53D6\u5F97\u3067\u304D\u306A\u3044\u3002" },
  args,
  async run({ args: parsed }) {
    process.exitCode = await call("prepare-download", checkPrepareDownload(valuesOf(args, parsed)));
  }
});

// tools/release/src/command/prepare-upload.ts
var args2 = {
  project: { type: "string", description: "\u88FD\u54C1\u306E ID\uFF08\u82F1\u5C0F\u6587\u5B57\u30FB\u6570\u5B57\u30FB-\uFF09\u3002\u672A\u767B\u9332\u306E\u88FD\u54C1\u306F\u3001\u5165\u53E3\u306E\u4E3B\u4F53\u306E\u56FA\u5B9A\u306E\u7F72\u540D\u30DD\u30EA\u30B7\u30FC\u304C\u3042\u308B\u6642\u3060\u3051\u53D7\u3051\u308B\uFF08verify \u3060\u3051\uFF09\u3002\u5FC5\u9808" },
  version: { type: "string", description: "\u88FD\u54C1\u306E\u7248\uFF08\u82F1\u6570\u5B57\u3068 . + -\u3001\u5148\u982D\u306F\u82F1\u6570\u5B57\uFF09\u3002\u5FC5\u9808" },
  kind: { type: "string", description: "app-archive\u30FBcli-archive\u30FBsource-archive \u306E\u3069\u308C\u304B\u3002\u5FC5\u9808" },
  bytes: { type: "string", description: "\u9001\u308B file \u306E\u5927\u304D\u3055\uFF08byte\u3002\u6B63\u306E\u6574\u6570\uFF09\u3002\u5FC5\u9808" },
  sha256: { type: "string", description: "\u9001\u308B file \u306E SHA-256\uFF08hex 64 \u6587\u5B57\u3001\u5C0F\u6587\u5B57\uFF09\u3002\u5FC5\u9808" }
};
var prepareUpload = defineCommand({
  meta: { name: "prepare-upload", description: "Git \u306A\u3057\u306E\u5165\u529B\uFF08\u6210\u679C\u7269\u30FBsource \u306E archive\uFF09\u306E\u53D7\u3051\u6E21\u3057\u53E3\u3092 1 \u3064\u767A\u884C\u3059\u308B\u3002\u8FD4\u308B upload \u306E method\u30FBurl\u30FBheaders \u306E\u3068\u304A\u308A\u306B\u3001\u547C\u3076\u5074\u304C file \u3092 HTTP \u3067 1 \u56DE\u3060\u3051\u9001\u308B\uFF08MCP \u306E\u5F15\u6570\u3084\u51FA\u529B\u306B file \u306E\u4E2D\u8EAB\u3092\u8F09\u305B\u306A\u3044\uFF09\u3002url \u306F\u671F\u9650\u3064\u304D\u30FB\u66F8\u304D\u8FBC\u307F\u5C02\u7528\u306E\u79D8\u5BC6\u3067\u3001\u4F1A\u8A71\u30FB\u5831\u544A\u30FBIssue \u306B\u8EE2\u8F09\u3057\u306A\u3044\u3002\u30B5\u30FC\u30D3\u30B9\u306F\u53D7\u3051\u305F\u7269\u306E\u5927\u304D\u3055\u3068 SHA-256 \u3092\u8A08\u7B97\u3057\u76F4\u3057\u3001\u5BA3\u8A00\u3068\u5408\u3063\u305F\u6642\u3060\u3051 upload_id \u3092\u78BA\u5B9A\u3059\u308B\u3002\u305D\u306E\u5F8C release submit \u306E uploadId \u306B upload_id \u3092\u6E21\u3059\u3002" },
  args: args2,
  async run({ args: parsed }) {
    process.exitCode = await call("prepare-upload", checkPrepareUpload(valuesOf(args2, parsed)));
  }
});

// tools/release/src/command/submit.ts
var args3 = {
  project: { type: "string", description: "\u88FD\u54C1\u306E ID\uFF08\u82F1\u5C0F\u6587\u5B57\u30FB\u6570\u5B57\u30FB-\uFF09\u3002\u672A\u767B\u9332\u306E\u88FD\u54C1\u306F\u3001\u5165\u53E3\u306E\u4E3B\u4F53\u306E\u56FA\u5B9A\u306E\u7F72\u540D\u30DD\u30EA\u30B7\u30FC\u304C\u3042\u308B\u6642\u3060\u3051\u53D7\u3051\u308B\uFF08verify \u3060\u3051\uFF09\u3002\u5FC5\u9808" },
  version: { type: "string", description: "\u88FD\u54C1\u306E\u7248\uFF08\u82F1\u6570\u5B57\u3068 . + -\u3001\u5148\u982D\u306F\u82F1\u6570\u5B57\uFF09\u3002\u5FC5\u9808" },
  mode: { type: "string", description: "verify\uFF08\u7F72\u540D\u3068\u691C\u8A3C\u307E\u3067\uFF09\u304B publish\uFF08\u767B\u9332\u6E08\u307F\u306E\u914D\u5E03\u5148\u3078\u51FA\u3059\uFF09\u3002\u5FC5\u9808" },
  uploadId: { type: "string", description: "release prepare-upload \u304C\u8FD4\u3057\u3001\u9001\u4FE1\u3067\u78BA\u5B9A\u3057\u305F upload_id\u3002commit \u3068\u3069\u3061\u3089\u304B 1 \u3064" },
  commit: { type: "string", description: "\u767B\u9332\u6E08\u307F\u306E repo \u306E\u5B8C\u5168\u306A commit ID\uFF08hex 40 \u6587\u5B57\u3001\u5C0F\u6587\u5B57\uFF09\u3002uploadId \u3068\u3069\u3061\u3089\u304B 1 \u3064" }
};
var submit = defineCommand({
  meta: { name: "submit", description: "\u30EA\u30EA\u30FC\u30B9\u306E\u30B8\u30E7\u30D6\u3092\u53D7\u3051\u4ED8\u3051\u3066\u3001\u3059\u3050\u8FD4\u308B\uFF08\u7F72\u540D\u30FB\u516C\u958B\u306E\u5B8C\u4E86\u306F\u5F85\u305F\u306A\u3044\uFF09\u3002mode \u306F verify\uFF08\u7F72\u540D\u3068\u691C\u8A3C\u307E\u3067\u3002\u5916\u3078\u51FA\u3055\u306A\u3044\uFF09\u304B publish\uFF08\u767B\u9332\u6E08\u307F\u306E\u914D\u5E03\u5148\u3078\u51FA\u3059\u3002\u5B9F\u969B\u306B\u516C\u958B\u3055\u308C\u308B\uFF09\u3002\u5165\u529B\u306F uploadId\uFF08release prepare-upload \u3067\u78BA\u5B9A\u3057\u305F\u53D7\u4ED8\uFF09\u304B commit\uFF08\u767B\u9332\u6E08\u307F\u306E repo \u306E\u5B8C\u5168\u306A commit ID\uFF09\u306E\u3069\u3061\u3089\u304B 1 \u3064\u3002\u540C\u3058\u88FD\u54C1\u30FB\u7248\u30FBmode\u30FB\u5165\u529B\u306E\u518D\u547C\u3073\u51FA\u3057\u306F\u540C\u3058 job_id \u3092\u8FD4\u3057\u3001\u5931\u6557\u3057\u305F\u30B8\u30E7\u30D6\u306A\u3089\u6E08\u3093\u3067\u3044\u306A\u3044\u5DE5\u7A0B\u3060\u3051\u3092\u7D9A\u3051\u308B\uFF08\u4E8C\u91CD\u306B\u516C\u958B\u3057\u306A\u3044\uFF09\u3002publish \u306F\u540C\u3058\u5165\u529B\u306E verify \u306E\u5408\u683C\u3068\u516C\u958B\u306E\u6A29\u9650\u304C\u8981\u308B\u3002\u53D7\u4ED8\u306E\u6210\u529F\u306F\u7F72\u540D\u30FB\u516C\u958B\u306E\u6210\u529F\u3067\u306F\u306A\u3044\u3002\u7D50\u679C\u306F release status \u3067\u8AAD\u3080\u3002" },
  args: args3,
  async run({ args: parsed }) {
    process.exitCode = await call("submit", checkSubmit(valuesOf(args3, parsed)));
  }
});

// tools/release/src/command/status.ts
var args4 = {
  jobId: { type: "string", description: "release submit \u304C\u8FD4\u3057\u305F job_id\u3002\u5FC5\u9808" }
};
var status = defineCommand({
  meta: { name: "status", description: "\u30B8\u30E7\u30D6\u306E\u72B6\u614B\u3092\u8AAD\u3080\u3002state \u306F queued\u30FBvalidating\u30FBbuilding\u30FBsigning\u30FBverifying\u30FBpublishing\u30FBpublished\u30FBsucceeded\u30FBfailed\u3002succeeded \u3060\u3051\u304C\u5B8C\u4E86\uFF08publish \u3067\u306F Cask \u306E\u53CD\u6620\u3068\u516C\u958B\u7269\u306E\u53D6\u308A\u76F4\u3057\u306E\u7167\u5408\u307E\u3067\u6E08\u3093\u3060\u6642\uFF09\u3002failed \u306E\u6642\u306F stage\u30FBerror_code\u30FBblocker\uFF08\u6B62\u307E\u3063\u305F\u5DE5\u7A0B\u3068\u3001\u518D\u958B\u3067\u304D\u308B\u304B\uFF09\u3092\u898B\u3066\u3001\u76F4\u3057\u3066\u304B\u3089\u540C\u3058 release submit \u3092\u547C\u3073\u76F4\u3059\u3002\u6A5F\u68B0\u306F error_code \u3092\u8AAD\u3080\uFF08error \u306F\u4F0F\u305B\u5B57\u6E08\u307F\u306E 1 \u884C\uFF09\u3002\u307B\u304B\u306E\u4E3B\u4F53\u306E\u30B8\u30E7\u30D6\u306F\u898B\u3048\u306A\u3044\u3002" },
  args: args4,
  async run({ args: parsed }) {
    process.exitCode = await call("status", checkStatus(valuesOf(args4, parsed)));
  }
});

// tools/release/src/main.ts
var main = defineCommand({
  meta: {
    name: "release",
    version: "0.10.0-rc.1",
    description: "\u8A8D\u53EF\u6E08\u307F\u306E\u30EA\u30EA\u30FC\u30B9\u306E\u53D7\u4ED8\u3068\u7167\u4F1A\u306E\u7A93\u53E3\u3002\u5E38\u99D0\u30B5\u30FC\u30D3\u30B9\u3078\u983C\u3080\u3060\u3051\u3067\u3001\u3053\u306E command \u81EA\u8EAB\u306F build\u30FB\u7F72\u540D\u30FB\u516C\u958B\u3092\u3057\u306A\u3044\u3002\u7F72\u540D\u65B9\u5F0F\u30FBentitlements\u30FB\u914D\u5E03\u5148\u306F\u88FD\u54C1\u306E\u767B\u9332\u3067\u6C7A\u307E\u308A\u3001\u5F15\u6570\u3067\u306F\u53D7\u3051\u306A\u3044\u3002\u9375\u30FB\u516C\u958B\u306E\u8CC7\u683C\u30FB\u975E\u516C\u958B\u306E\u914D\u5E03\u5148\u306F\u51FA\u529B\u306B\u51FA\u3055\u306A\u3044\u3002"
  },
  subCommands: { help, "prepare-upload": prepareUpload, submit, status, "prepare-download": prepareDownload }
});

// tools/release/src/module.ts
function toRawArgs(argv) {
  const [first] = argv;
  if (first === void 0 || first === "-h" || first === "--help") return ["help"];
  if (first === "help") return argv;
  const { names, cmd, rest } = findLeaf(main, argv, "release help \u3067\u4E00\u89A7");
  return [...names, ...normalizeArgv(cmd.args, rest)];
}
async function run(rawArgs) {
  const before = process.exitCode;
  process.exitCode = void 0;
  try {
    await runCommand(main, { rawArgs: toRawArgs(rawArgs) });
    return Number(process.exitCode ?? EXIT.OK);
  } catch (e) {
    const code = typeof e?.exitCode === "number" ? e.exitCode : e?.name === "CLIError" ? EXIT.USAGE : EXIT.FAIL;
    const message = String(e?.message ?? e);
    process.stderr.write(`release: ${message}
`);
    if (code !== EXIT.USAGE) writeJson({ ok: false, error: message });
    return code;
  } finally {
    process.exitCode = before;
  }
}

// tools/release/src/cli.ts
process.exitCode = await run(process.argv.slice(2));
