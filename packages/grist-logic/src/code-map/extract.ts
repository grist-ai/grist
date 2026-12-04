import fs from "node:fs"
import path from "node:path"
import type { GraphifyDocument } from "./graphify.js"

/**
 * Native code-map extraction: Grist builds its own code graph, in
 * process, with no external tool to install. The pass is line-based
 * (regexes over source text), not a full AST parse — it recovers
 * the structure the map displays: files, their top-level functions,
 * classes and methods, `contains` edges, import edges between
 * files, and call edges where a name resolves to a known symbol
 * (same file, or through an import binding). It emits the same
 * NetworkX node-link document the Graphify provider reads, so the
 * read side of the code map is unchanged.
 *
 * Languages with symbol extraction: JavaScript / TypeScript and
 * Python. Other code files appear as file nodes, so a Rust or Go
 * repo still maps its file structure. Deterministic: files,
 * symbols, edges and communities are all derived in sorted order,
 * so the same tree always produces the same graph.
 */

const MAX_FILES = 20_000
const MAX_FILE_BYTES = 512_000
const MAX_SYMBOLS_PER_FILE = 400

const SKIP_DIRS = new Set([
  ".git",
  ".grist",
  ".next",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "graphify-out",
  "node_modules",
  "out",
  "target",
  "venv",
])

const JS_EXTS = new Set(["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"])
const FILE_EXTS = new Set([
  ...JS_EXTS,
  "py",
  "rs",
  "go",
  "java",
  "rb",
  "php",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "swift",
  "kt",
  "kts",
  "scala",
  "sh",
  "sql",
  "lua",
  "ex",
  "exs",
  "erl",
  "hs",
  "ml",
  "vue",
  "svelte",
])

type Lang = "js" | "py" | "other"

type FileRec = {
  rel: string
  id: string
  lang: Lang
}

type SymbolRec = {
  id: string
  name: string
  label: string
  file: FileRec
  line: number
  endLine: number
  callable: boolean
  /** The class a method belongs to, when it has one — `this.` /
   * `self.` member calls resolve through it. */
  owner?: string
}

/** One import statement. `bindings` maps a local name to the symbol
 * name it refers to in the target file; "" marks a module binding
 * (the local name refers to the module itself). For Python,
 * `spec` is the dotted module without leading dots and `dots` is
 * the relative-import level (0 = absolute). */
type ImportRec = {
  spec: string
  dots: number
  bindings: Map<string, string>
}

type ParsedFile = {
  file: FileRec
  symbols: SymbolRec[]
  imports: ImportRec[]
  /** Identifiers called in each symbol's span. */
  calls: Map<string, Set<string>>
  /** Member calls in each symbol's span: binding → member names. */
  memberCalls: Map<string, Map<string, Set<string>>>
}

type RawEdge = { source: string; target: string; relation: string }

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

function walk(directory: string): string[] {
  const out: string[] = []
  const stack: string[] = [directory]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) stack.push(full)
      } else if (entry.isFile()) {
        const ext = entry.name.split(".").pop()?.toLowerCase() ?? ""
        if (FILE_EXTS.has(ext)) out.push(path.relative(directory, full))
        if (out.length >= MAX_FILES) return out.sort()
      }
    }
  }
  return out.sort()
}

const JS_FUNCTION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/
const JS_ARROW =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/
const JS_CLASS = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/
const JS_METHOD =
  /^\s+(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/
const JS_FIELD_FN =
  /^\s+(?:public\s+|private\s+|protected\s+|readonly\s+|static\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/
const JS_IMPORT = /^\s*import\s+(?:(.+?)\s+from\s+)?["']([^"']+)["']/
const JS_EXPORT_FROM = /^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/
const JS_REQUIRE =
  /(?:const|let|var)\s+(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))\s*=\s*require\(\s*["']([^"']+)["']\s*\)/
const JS_NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "return", "function"])

const PY_DEF = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/
const PY_CLASS = /^(\s*)class\s+([A-Za-z_]\w*)/
const PY_IMPORT = /^\s*import\s+(.+)$/
const PY_FROM = /^\s*from\s+(\.*)([\w.]*)\s+import\s+(.+)$/

function makeSymbols(file: FileRec, totalLines: number) {
  const symbols: SymbolRec[] = []
  const usedIds = new Set<string>()
  const addSymbol = (
    name: string,
    line: number,
    callable: boolean,
    idPart: string,
    owner?: string,
  ): SymbolRec => {
    let id = `${file.id}_${slug(idPart)}`
    let n = 2
    while (usedIds.has(id)) id = `${file.id}_${slug(idPart)}_${n++}`
    usedIds.add(id)
    const symbol: SymbolRec = {
      id,
      name,
      label: callable ? `${name}()` : name,
      file,
      line,
      endLine: totalLines,
      callable,
      ...(owner ? { owner } : {}),
    }
    symbols.push(symbol)
    return symbol
  }
  return { symbols, addSymbol }
}

/** ES import bindings: default, namespace, and named (with `as`). */
function parseJsBindings(clause: string, bindings: Map<string, string>) {
  const named = /\{([^}]*)\}/.exec(clause)
  if (named) {
    for (const part of named[1]!.split(",")) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const asMatch = /^(\S+)\s+as\s+(\S+)$/.exec(trimmed)
      if (asMatch) bindings.set(asMatch[2]!, asMatch[1]!)
      else bindings.set(trimmed, trimmed)
    }
  }
  const rest = clause.replace(/\{[^}]*\}/, "").replace(/,$/, "").trim()
  if (rest) {
    const def = /^([A-Za-z_$][\w$]*)$/.exec(rest.replace(/^\*\s+as\s+/, ""))
    if (def) bindings.set(def[1]!, "")
  }
}

function parseJs(file: FileRec, lines: string[]): ParsedFile {
  const { symbols, addSymbol } = makeSymbols(file, lines.length)
  const imports: ImportRec[] = []
  const calls = new Map<string, Set<string>>()
  const memberCalls = new Map<string, Map<string, Set<string>>>()

  // Class ranges by brace depth, so methods land on their class.
  let className: string | undefined
  let classDepth = -1
  let depth = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineNo = i + 1
    let m: RegExpExecArray | null

    if ((m = JS_IMPORT.exec(line))) {
      const bindings = new Map<string, string>()
      if (m[1]) parseJsBindings(m[1], bindings)
      imports.push({ spec: m[2]!, dots: 0, bindings })
    } else if ((m = JS_EXPORT_FROM.exec(line))) {
      imports.push({ spec: m[1]!, dots: 0, bindings: new Map() })
    } else if ((m = JS_REQUIRE.exec(line))) {
      const bindings = new Map<string, string>()
      if (m[1]) {
        for (const part of m[1].split(",")) {
          const name = part.trim().split(":")[0]?.trim()
          if (name) bindings.set(name, name)
        }
      } else if (m[2]) {
        bindings.set(m[2], "")
      }
      imports.push({ spec: m[3]!, dots: 0, bindings })
    }

    if (symbols.length < MAX_SYMBOLS_PER_FILE) {
      if ((m = JS_CLASS.exec(line))) {
        addSymbol(m[1]!, lineNo, false, m[1]!)
        className = m[1]
        classDepth = -1
      } else if ((m = JS_FUNCTION.exec(line)) || (m = JS_ARROW.exec(line))) {
        addSymbol(m[1]!, lineNo, true, m[1]!)
      } else if (className && classDepth >= 0) {
        if ((m = JS_METHOD.exec(line)) && !JS_NOT_METHODS.has(m[1]!)) {
          addSymbol(m[1]!, lineNo, true, `${className}_${m[1]}`, className)
        } else if ((m = JS_FIELD_FN.exec(line))) {
          addSymbol(m[1]!, lineNo, true, `${className}_${m[1]}`, className)
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") depth++
      else if (ch === "}") depth--
    }
    if (className) {
      if (classDepth < 0 && depth > 0) classDepth = depth
      else if (classDepth >= 0 && depth < classDepth) {
        className = undefined
        classDepth = -1
      }
    }
  }

  finishSpans(symbols, lines.length)
  collectCalls(symbols, lines, calls, memberCalls)
  return { file, symbols, imports, calls, memberCalls }
}

function parsePy(file: FileRec, lines: string[]): ParsedFile {
  const { symbols, addSymbol } = makeSymbols(file, lines.length)
  const imports: ImportRec[] = []
  const calls = new Map<string, Set<string>>()
  const memberCalls = new Map<string, Map<string, Set<string>>>()
  const stack: Array<{ indent: number; kind: "class" | "def"; name: string }> = []
  const defs: Array<{ symbol: SymbolRec; indent: number }> = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineNo = i + 1
    let m: RegExpExecArray | null

    if ((m = PY_FROM.exec(line))) {
      const bindings = new Map<string, string>()
      for (const part of m[3]!.replace(/[()]/g, "").split(",")) {
        const trimmed = part.trim()
        if (!trimmed || trimmed === "*") continue
        const asMatch = /^(\S+)\s+as\s+(\S+)$/.exec(trimmed)
        if (asMatch) bindings.set(asMatch[2]!, asMatch[1]!)
        else bindings.set(trimmed, trimmed)
      }
      imports.push({ spec: m[2] ?? "", dots: (m[1] ?? "").length, bindings })
    } else if ((m = PY_IMPORT.exec(line))) {
      for (const part of m[1]!.split(",")) {
        const trimmed = part.trim()
        if (!trimmed) continue
        const asMatch = /^([\w.]+)\s+as\s+(\S+)$/.exec(trimmed)
        const mod = asMatch ? asMatch[1]! : trimmed
        const local = asMatch ? asMatch[2]! : mod.split(".")[0]!
        imports.push({ spec: mod, dots: 0, bindings: new Map([[local, ""]]) })
      }
    }

    if (symbols.length >= MAX_SYMBOLS_PER_FILE) continue
    if ((m = PY_CLASS.exec(line))) {
      const indent = m[1]!.length
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
      const symbol = addSymbol(m[2]!, lineNo, false, m[2]!)
      stack.push({ indent, kind: "class", name: m[2]! })
      defs.push({ symbol, indent })
    } else if ((m = PY_DEF.exec(line))) {
      const indent = m[1]!.length
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
      const parent = stack[stack.length - 1]
      const idPart = parent?.kind === "class" ? `${parent.name}_${m[2]}` : m[2]!
      const symbol = addSymbol(m[2]!, lineNo, true, idPart, parent?.kind === "class" ? parent.name : undefined)
      stack.push({ indent, kind: "def", name: m[2]! })
      defs.push({ symbol, indent })
    }
  }

  // Python spans end at the next def/class of the same or lower indent.
  for (let i = 0; i < defs.length; i++) {
    const current = defs[i]!
    let end = lines.length
    for (let j = i + 1; j < defs.length; j++) {
      if (defs[j]!.indent <= current.indent) {
        end = defs[j]!.symbol.line - 1
        break
      }
    }
    current.symbol.endLine = end
  }

  collectCalls(symbols, lines, calls, memberCalls)
  return { file, symbols, imports, calls, memberCalls }
}

function finishSpans(symbols: SymbolRec[], totalLines: number) {
  const sorted = [...symbols].sort((a, b) => a.line - b.line)
  for (let i = 0; i < sorted.length; i++) {
    sorted[i]!.endLine = i + 1 < sorted.length ? sorted[i + 1]!.line - 1 : totalLines
  }
}

const CALL_RE = /([A-Za-z_$][\w$]*)\s*\(/g
const MEMBER_CALL_RE = /([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g

function collectCalls(
  symbols: SymbolRec[],
  lines: string[],
  calls: Map<string, Set<string>>,
  memberCalls: Map<string, Map<string, Set<string>>>,
) {
  for (const symbol of symbols) {
    if (!symbol.callable) continue
    const plain = new Set<string>()
    const member = new Map<string, Set<string>>()
    for (let i = symbol.line; i < Math.min(symbol.endLine, lines.length); i++) {
      const text = lines[i]!
      for (const match of text.matchAll(MEMBER_CALL_RE)) {
        const set = member.get(match[1]!) ?? new Set<string>()
        set.add(match[2]!)
        member.set(match[1]!, set)
      }
      for (const match of text.matchAll(CALL_RE)) plain.add(match[1]!)
    }
    calls.set(symbol.id, plain)
    memberCalls.set(symbol.id, member)
  }
}

export function extractCodeMap(directory: string): { document: GraphifyDocument; files: number } {
  const relPaths = walk(directory)
  const files: FileRec[] = relPaths.map((rel) => {
    const ext = rel.split(".").pop()?.toLowerCase() ?? ""
    const lang: Lang = JS_EXTS.has(ext) ? "js" : ext === "py" ? "py" : "other"
    return { rel, id: slug(rel), lang }
  })
  const fileByRel = new Map(files.map((f) => [f.rel, f]))
  // JS resolution index: path without extension (index files land
  // under their directory's key as well as their own).
  const jsIndex = new Map<string, FileRec>()
  for (const f of files) {
    const noExt = f.rel.replace(/\.[^.]+$/, "")
    if (!jsIndex.has(noExt)) jsIndex.set(noExt, f)
  }
  // Python resolution index: dotted module name → file.
  const pyIndex = new Map<string, FileRec>()
  for (const f of files) {
    if (f.lang !== "py") continue
    let dotted = f.rel.replace(/\.py$/, "").replace(/\//g, ".")
    if (dotted.endsWith(".__init__")) dotted = dotted.slice(0, -".__init__".length)
    if (!pyIndex.has(dotted)) pyIndex.set(dotted, f)
  }

  const parsed: ParsedFile[] = []
  for (const file of files) {
    if (file.lang === "other") {
      parsed.push({ file, symbols: [], imports: [], calls: new Map(), memberCalls: new Map() })
      continue
    }
    let text: string
    try {
      const stat = fs.statSync(path.join(directory, file.rel))
      if (stat.size > MAX_FILE_BYTES) continue
      text = fs.readFileSync(path.join(directory, file.rel), "utf8")
    } catch {
      continue
    }
    const lines = text.split("\n")
    parsed.push(file.lang === "js" ? parseJs(file, lines) : parsePy(file, lines))
  }

  const resolveJs = (from: FileRec, spec: string): FileRec | undefined => {
    if (!spec.startsWith(".")) return undefined
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from.rel), spec))
    return fileByRel.get(base) ?? jsIndex.get(base)
  }
  const resolvePy = (from: FileRec, rec: ImportRec): { file: FileRec; dotted: string } | undefined => {
    let dotted = rec.spec
    if (rec.dots > 0) {
      const parts = from.rel.split("/").slice(0, -1)
      const keep = Math.max(0, parts.length - (rec.dots - 1))
      dotted = [...parts.slice(0, keep), ...(rec.spec ? rec.spec.split(".") : [])].join(".")
    }
    const file = pyIndex.get(dotted)
    return file ? { file, dotted } : undefined
  }

  const symbolsByFile = new Map<string, Map<string, SymbolRec>>()
  const methodsByFile = new Map<string, Map<string, SymbolRec>>()
  for (const p of parsed) {
    const byName = new Map<string, SymbolRec>()
    const byOwner = new Map<string, SymbolRec>()
    for (const symbol of p.symbols) {
      if (!byName.has(symbol.name)) byName.set(symbol.name, symbol)
      if (symbol.owner) {
        const key = `${symbol.owner}:${symbol.name}`
        if (!byOwner.has(key)) byOwner.set(key, symbol)
      }
    }
    symbolsByFile.set(p.file.id, byName)
    methodsByFile.set(p.file.id, byOwner)
  }

  const edges: RawEdge[] = []
  const edgeKeys = new Set<string>()
  const addEdge = (source: string, target: string, relation: string) => {
    if (source === target) return
    const key = `${source} ${target} ${relation}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push({ source, target, relation })
  }

  for (const p of parsed) {
    for (const symbol of p.symbols) addEdge(p.file.id, symbol.id, "contains")

    // Resolve this file's imports now that every file is known.
    const localNames = new Map<string, string>()
    for (const [name, symbol] of symbolsByFile.get(p.file.id) ?? []) localNames.set(name, symbol.id)
    const moduleBindings = new Map<string, FileRec>()
    for (const rec of p.imports) {
      if (p.file.lang === "js") {
        const target = resolveJs(p.file, rec.spec)
        if (!target) continue
        addEdge(p.file.id, target.id, "imports")
        const targetSymbols = symbolsByFile.get(target.id)
        for (const [local, orig] of rec.bindings) {
          if (orig === "") moduleBindings.set(local, target)
          else {
            const symbol = targetSymbols?.get(orig)
            if (symbol) localNames.set(local, symbol.id)
          }
        }
      } else if (p.file.lang === "py") {
        const resolved = resolvePy(p.file, rec)
        if (!resolved) continue
        addEdge(p.file.id, resolved.file.id, "imports")
        const targetSymbols = symbolsByFile.get(resolved.file.id)
        for (const [local, orig] of rec.bindings) {
          if (orig === "") {
            moduleBindings.set(local, resolved.file)
            continue
          }
          const symbol = targetSymbols?.get(orig)
          if (symbol) {
            localNames.set(local, symbol.id)
            continue
          }
          // `from pkg import sub` where sub is a submodule file.
          const sub = pyIndex.get(`${resolved.dotted}.${orig}`)
          if (sub) moduleBindings.set(local, sub)
        }
      }
    }

    for (const symbol of p.symbols) {
      if (!symbol.callable) continue
      for (const name of p.calls.get(symbol.id) ?? []) {
        const target = localNames.get(name)
        if (target) addEdge(symbol.id, target, "calls")
      }
      for (const [binding, members] of p.memberCalls.get(symbol.id) ?? []) {
        if ((binding === "this" || binding === "self") && symbol.owner) {
          const own = methodsByFile.get(p.file.id)
          for (const member of members) {
            const target = own?.get(`${symbol.owner}:${member}`)
            if (target) addEdge(symbol.id, target.id, "calls")
          }
          continue
        }
        const moduleFile = moduleBindings.get(binding)
        if (!moduleFile) continue
        const targetSymbols = symbolsByFile.get(moduleFile.id)
        for (const member of members) {
          const target = targetSymbols?.get(member)
          if (target) addEdge(symbol.id, target.id, "calls")
        }
      }
    }
  }

  const labels = new Map<string, string>()
  const nodes: Array<Record<string, unknown>> = []
  for (const file of files) {
    const label = path.posix.basename(file.rel)
    labels.set(file.id, label)
    nodes.push({
      id: file.id,
      label,
      file_type: "code",
      norm_label: label,
      source_file: file.rel,
      source_location: "L1",
      _origin: "grist-native",
    })
  }
  for (const p of parsed) {
    for (const symbol of p.symbols) {
      labels.set(symbol.id, symbol.label)
      nodes.push({
        id: symbol.id,
        label: symbol.label,
        file_type: "code",
        norm_label: symbol.label,
        source_file: p.file.rel,
        source_location: `L${symbol.line}`,
        _origin: "grist-native",
        ...(symbol.callable ? { _callable: true } : {}),
      })
    }
  }

  const communities = labelCommunities(
    nodes.map((n) => n.id as string),
    edges,
    labels,
  )
  for (const node of nodes) {
    const info = communities.get(node.id as string)
    if (info) {
      node.community = info.index
      node.community_name = info.name
    }
  }

  const links = edges
    .sort(
      (a, b) =>
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target) ||
        a.relation.localeCompare(b.relation),
    )
    .map((edge) => ({
      source: edge.source,
      target: edge.target,
      relation: edge.relation,
      confidence: "EXTRACTED",
      _origin: "grist-native",
    }))

  return {
    document: {
      directed: false,
      multigraph: false,
      graph: { built_by: "grist-native" },
      nodes,
      links,
    },
    files: files.length,
  }
}

/** Deterministic label propagation over the undirected graph: each
 * node adopts its neighbours' most common label (ties go to the
 * smallest label), iterated to a fixed point. Groups are numbered
 * by size; a group's name is its highest-degree member's label. */
function labelCommunities(
  ids: string[],
  edges: RawEdge[],
  labels: Map<string, string>,
): Map<string, { index: number; name: string }> {
  const adj = new Map<string, Set<string>>()
  for (const id of ids) adj.set(id, new Set())
  for (const edge of edges) {
    adj.get(edge.source)?.add(edge.target)
    adj.get(edge.target)?.add(edge.source)
  }
  const sorted = [...ids].sort()
  const label = new Map<string, string>()
  for (const id of sorted) label.set(id, id)
  for (let round = 0; round < 25; round++) {
    let changed = false
    for (const id of sorted) {
      const neighbors = adj.get(id)
      if (!neighbors || neighbors.size === 0) continue
      const counts = new Map<string, number>()
      for (const nb of neighbors) {
        const l = label.get(nb)!
        counts.set(l, (counts.get(l) ?? 0) + 1)
      }
      let best = label.get(id)!
      let bestCount = counts.get(best) ?? 0
      for (const [candidate, count] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (count > bestCount) {
          best = candidate
          bestCount = count
        }
      }
      if (best !== label.get(id)) {
        label.set(id, best)
        changed = true
      }
    }
    if (!changed) break
  }
  const groups = new Map<string, string[]>()
  for (const id of sorted) {
    const group = groups.get(label.get(id)!)
    if (group) group.push(id)
    else groups.set(label.get(id)!, [id])
  }
  const ordered = [...groups.values()].sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!))
  const out = new Map<string, { index: number; name: string }>()
  ordered.forEach((members, index) => {
    let name = ""
    let bestDegree = -1
    for (const member of members) {
      const d = adj.get(member)?.size ?? 0
      if (d > bestDegree) {
        bestDegree = d
        name = (labels.get(member) ?? member).replace(/\(\)$/, "")
      }
    }
    for (const member of members) out.set(member, { index, name })
  })
  return out
}
